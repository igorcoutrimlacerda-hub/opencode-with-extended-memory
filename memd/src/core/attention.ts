import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { verifyStepAcceptance } from "./orchestration.ts";
import { recommendStrategies } from "./strategies.ts";
import { loadAttentionNeuralModel, predictNeuralAttention } from "./attention-neural.ts";
import { predictAttentionRL, updateAttentionRL } from "./attention-rl.ts";
import { gitInfo, normalizeWs, now, randomId, redact } from "../util.ts";

export type AttentionState = "OBSERVE" | "SELECT" | "FOCUS" | "REASSESS" | "SUSPEND" | "RESUME" | "EXPLORE";
const STATES = new Set<AttentionState>(["OBSERVE", "SELECT", "FOCUS", "REASSESS", "SUSPEND", "RESUME", "EXPLORE"]);

interface AttentionStateRow {
  project_id: string;
  session_id: string;
  agent: string;
  state: string;
  active_work_id: string | null;
  active_progress: number;
  exploration_count: number;
  reassess_without_progress: number;
  quick_tasks_streak: number;
  last_progress_at: number | null;
  last_decision_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AttentionStateView {
  projectID: string;
  sessionID: string;
  agent: string;
  state: AttentionState;
  activeWorkID: string | null;
  activeProgress: number;
  explorationCount: number;
  reassessWithoutProgress: number;
  quickTasksStreak: number;
  lastProgressAt: number | null;
  lastDecisionAt: number | null;
  updatedAt: number;
}

export interface WorkCandidate {
  workID: string;
  kind: "plan_step" | "task";
  title: string;
  planID?: string;
  stepID?: string;
  taskID?: string;
  status: string;
  score: number;
  reason: string;
  critical: boolean;
  quick: boolean;
  factors: {
    importance: number;
    urgency: number;
    impact: number;
    unblock: number;
    effort: number;
    progress: number;
    confidence: number;
    wait: number;
    switchCost: number;
    learning: number;
    neural: number;
  };
}

export interface TaskSnapshotView {
  id: string;
  projectID: string;
  planID: string;
  stepID: string;
  taskID: string;
  workID: string;
  title: string;
  status: string;
  progress: Record<string, unknown>;
  files: string[];
  discoveries: string[];
  hypotheses: string[];
  attempts: Array<Record<string, unknown>>;
  nextAction: string;
  pauseReason: string;
  resumeWhen: string[];
  sourceCommit: string;
  hash: string;
  createdAt: number;
  updatedAt: number;
}

function ensureAttentionState(store: Store, projectID: string, sessionID: string, agent: string): AttentionStateRow {
  const sid = sessionID ?? "";
  const role = agent || "software-engineer";
  const existing = store.get<AttentionStateRow>(
    "SELECT * FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?",
    [projectID, sid, role],
  );
  if (existing) return existing;
  const ts = now();
  store.run(
    `INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, active_progress, exploration_count,
       reassess_without_progress, quick_tasks_streak, last_progress_at, last_decision_at, created_at, updated_at)
     VALUES(?, ?, ?, 'OBSERVE', NULL, 0, 0, 0, 0, NULL, NULL, ?, ?)`,
    [projectID, sid, role, ts, ts],
  );
  return store.get<AttentionStateRow>(
    "SELECT * FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?",
    [projectID, sid, role],
  )!;
}

function stateView(row: AttentionStateRow): AttentionStateView {
  return {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    state: (STATES.has(row.state as AttentionState) ? row.state : "OBSERVE") as AttentionState,
    activeWorkID: row.active_work_id,
    activeProgress: row.active_progress,
    explorationCount: row.exploration_count,
    reassessWithoutProgress: row.reassess_without_progress,
    quickTasksStreak: row.quick_tasks_streak,
    lastProgressAt: row.last_progress_at,
    lastDecisionAt: row.last_decision_at,
    updatedAt: row.updated_at,
  };
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJson(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function normalizeWeight(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isCriticalText(text: string): boolean {
  return /\b(critico|crítico|critical|urgente|urgencia|urgência|blocker|bloqueia)\b/i.test(text) || /perda de (dados|arquivos)/i.test(text);
}

function candidateScore(
  store: Store,
  config: Config,
  projectID: string,
  fields: {
    workID: string;
    kind: "plan_step" | "task";
    title: string;
    description: string;
    status: string;
    files: string[];
    unblocks: number;
    doneWhen: number;
    createdAt: number;
    activeWorkID: string | null;
    activeFiles: string[];
    role: string;
  },
): WorkCandidate {
  const w = config.attention?.weights;
  const weights = {
    importance: normalizeWeight(w?.importance, 1),
    urgency: normalizeWeight(w?.urgency, 0.8),
    impact: normalizeWeight(w?.impact, 0.7),
    unblock: normalizeWeight(w?.unblock, 0.8),
    effort: normalizeWeight(w?.effort, -0.4),
    progress: normalizeWeight(w?.progress, 0.6),
    confidence: normalizeWeight(w?.confidence, 0.6),
    wait: normalizeWeight(w?.wait, 0.5),
    switchCost: normalizeWeight(w?.switchCost, -0.7),
    learning: normalizeWeight(w?.learning, 0.4),
    neural: normalizeWeight(w?.neural, 0),
  };
  const text = `${fields.title} ${fields.description}`.toLowerCase();
  const critical = isCriticalText(text) || fields.status === "bloqueada";
  const importance = Math.min(1, 0.55 + (isCriticalText(fields.title) ? 0.25 : 0) + (fields.status === "fazendo" ? 0.15 : 0));
  const urgency = Math.min(1, 0.4 + (isCriticalText(text) ? 0.35 : 0) + (fields.status === "bloqueada" ? 0.2 : 0));
  const unblock = Math.min(1, fields.unblocks / 3);
  const impact = Math.min(1, 0.3 + unblock * 0.6 + (fields.files.length > 0 ? 0.1 : 0));
  const effort = Math.min(1, (fields.files.length + (fields.kind === "task" ? 0.5 : 1)) / 4);
  const quick = effort <= 0.35;
  let progress = 0;
  if (fields.kind === "plan_step" && fields.doneWhen > 0) {
    const stepID = fields.workID.split(":")[2] ?? "";
    const verification = verifyStepAcceptance(store, projectID, stepID);
    const passed = verification.results.filter((item) => item.ok).length;
    progress = Math.min(1, passed / Math.max(1, fields.doneWhen));
  } else if (fields.kind === "plan_step") {
    progress = fields.status === "fazendo" ? 0.2 : 0;
  } else {
    progress = 0;
  }
  const strategies = recommendStrategies(store, projectID, { role: fields.role, query: fields.title, limit: 1 });
  const confidence = strategies.length > 0 ? Math.max(0, Math.min(1, strategies[0]!.confidence)) : 0.3;
  const waitingHours = Math.max(0, (now() - fields.createdAt) / 3_600_000);
  const wait = Math.min(1, waitingHours / 24);
  const switching = fields.activeWorkID && fields.activeWorkID !== fields.workID;
  const switchCost = switching ? Math.min(1, 0.25 + fields.activeFiles.length * 0.15) : 0;
  const learning = Math.min(1, (1 - confidence) * 0.6 + (fields.doneWhen > 0 ? 0.2 : 0));

  const baseFactors = { importance, urgency, impact, unblock, effort, progress, confidence, wait, switchCost, learning };
  let neural = 0;
  const neuralShadow = config.attention?.neural?.shadow !== false;
  if (config.attention?.neural?.enabled && (weights.neural !== 0 || neuralShadow)) {
    try {
      const model = loadAttentionNeuralModel(config.attention.neural.modelPath);
      if (model) {
        const predicted = predictNeuralAttention(model, baseFactors);
        neural = Math.max(0, Math.min(1, predicted));
      }
    } catch {
      neural = 0;
    }
  }
  if (config.attention?.neural?.rl?.enabled) {
    neural = Math.max(0, Math.min(1, neural + predictAttentionRL(store, config, projectID, baseFactors)));
  }
  const factors = { ...baseFactors, neural };
  // Em shadow mode o fator é computado e auditado, mas não altera a decisão.
  const effectiveNeuralWeight = neuralShadow ? 0 : weights.neural;
  const score = Number(
    (
      (weights.importance * importance +
        weights.urgency * urgency +
        weights.impact * impact +
        weights.unblock * unblock +
        weights.effort * effort +
        weights.progress * progress +
        weights.confidence * confidence +
        weights.wait * wait +
        weights.switchCost * switchCost +
        weights.learning * learning +
        effectiveNeuralWeight * neural) *
      100
    ).toFixed(2),
  );
  const reasonParts: string[] = [];
  if (unblock >= 0.33) reasonParts.push(`desbloqueia ${fields.unblocks} item(ns)`);
  if (critical) reasonParts.push("crítico/urgente");
  if (quick) reasonParts.push("rápido");
  if (progress > 0) reasonParts.push(`progresso verificado ${Math.round(progress * 100)}%`);
  if (strategyMatch(strategies)) reasonParts.push("estratégia validada disponível");
  if (wait >= 0.5) reasonParts.push("aguardando há tempo");
  const reason = reasonParts.length > 0 ? reasonParts.join("; ") : "prioridade padrão";
  return {
    workID: fields.workID,
    kind: fields.kind,
    title: fields.title,
    ...(fields.kind === "plan_step" ? { planID: fields.workID.split(":")[1], stepID: fields.workID.split(":")[2] } : {}),
    ...(fields.kind === "task" ? { taskID: fields.workID.replace(/^task:/, "") } : {}),
    status: fields.status,
    score,
    reason,
    critical,
    quick,
    factors,
  };
}

function strategyMatch(strategies: ReturnType<typeof recommendStrategies>): boolean {
  return strategies.length > 0 && strategies[0]!.helpful > 0;
}

export function listAttentionCandidates(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string; includeTasks?: boolean },
): WorkCandidate[] {
  const projectID = input.projectID;
  const sessionID = input.sessionID ?? "";
  const role = input.agent ?? "software-engineer";
  const state = ensureAttentionState(store, projectID, sessionID, role);
  const activeWorkID = state.active_work_id;
  let activeFiles: string[] = [];
  if (activeWorkID) {
    const existing = listTasksSnapshots(store, projectID).find((item) => item.workID === activeWorkID);
    activeFiles = existing?.files ?? [];
  }

  const plan = store.get<{ id: string; current_step_id: string | null }>(
    "SELECT id, current_step_id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
    [projectID],
  );
  const activePlanID = plan?.id ?? "";
  const steps = plan
    ? store.all<{
        id: string;
        plan_id: string;
        title: string;
        description: string;
        status: string;
        depends_on: string;
        acceptance: string;
        done_when: string;
        files_json: string;
        created_at: number;
      }>("SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY position, created_at", [plan.id])
    : [];
  const dependents = new Map<string, number>();
  for (const step of steps) {
    for (const dep of parseList(step.depends_on)) dependents.set(dep, (dependents.get(dep) ?? 0) + 1);
  }
  const indexedCandidates: WorkCandidate[] = [];
  for (const step of steps) {
    if (step.status === "concluida" || step.status === "suspensa") continue;
    let doneWhen = 0;
    try {
      const parsed = JSON.parse(step.done_when) as unknown;
      doneWhen = Array.isArray(parsed) ? parsed.length : 0;
    } catch {
      doneWhen = 0;
    }
    indexedCandidates.push(
      candidateScore(store, config, projectID, {
        workID: `step:${activePlanID}:${step.id}`,
        kind: "plan_step",
        title: step.title,
        description: step.description || step.acceptance,
        status: step.status,
        files: parseList(step.files_json),
        unblocks: dependents.get(step.id) ?? 0,
        doneWhen,
        createdAt: step.created_at,
        activeWorkID,
        activeFiles,
        role,
      }),
    );
  }
  if (input.includeTasks !== false) {
    const tasks = store.all<{ id: string; title: string; detail: string | null; state: string; created_at: number }>(
      "SELECT id, title, detail, state, created_at FROM tasks WHERE project_id = ? AND state = 'aberta' ORDER BY created_at LIMIT 50",
      [projectID],
    );
    for (const task of tasks) {
      indexedCandidates.push(
        candidateScore(store, config, projectID, {
          workID: `task:${task.id}`,
          kind: "task",
          title: task.title,
          description: task.detail ?? "",
          status: task.state,
          files: [],
          unblocks: 0,
          doneWhen: 0,
          createdAt: task.created_at,
          activeWorkID,
          activeFiles,
          role,
        }),
      );
    }
  }
  indexedCandidates.sort((a, b) => b.score - a.score || a.workID.localeCompare(b.workID));
  const window = Math.max(1, Math.min(20, config.attention?.candidateWindow ?? 6));
  return indexedCandidates.slice(0, window);
}

function listTasksSnapshots(store: Store, projectID: string): TaskSnapshotView[] {
  return listTaskSnapshots(store, projectID);
}

function snapshotView(row: {
  id: string;
  project_id: string;
  plan_id: string;
  step_id: string;
  task_id: string;
  work_id: string;
  title: string;
  status: string;
  progress_json: string;
  files_json: string;
  discoveries_json: string;
  hypotheses_json: string;
  attempts_json: string;
  next_action: string;
  pause_reason: string;
  resume_when_json: string;
  source_commit: string;
  hash: string;
  created_at: number;
  updated_at: number;
}): TaskSnapshotView {
  return {
    id: row.id,
    projectID: row.project_id,
    planID: row.plan_id,
    stepID: row.step_id,
    taskID: row.task_id,
    workID: row.work_id,
    title: row.title,
    status: row.status,
    progress: parseJson(row.progress_json),
    files: parseList(row.files_json),
    discoveries: parseList(row.discoveries_json),
    hypotheses: parseList(row.hypotheses_json),
    attempts: (() => {
      try {
        const parsed = JSON.parse(row.attempts_json) as unknown;
        return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
      } catch {
        return [];
      }
    })(),
    nextAction: row.next_action,
    pauseReason: row.pause_reason,
    resumeWhen: parseList(row.resume_when_json),
    sourceCommit: row.source_commit,
    hash: row.hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listTaskSnapshots(
  store: Store,
  projectID: string,
  options: { status?: string; workID?: string; limit?: number } = {},
): TaskSnapshotView[] {
  const rows = store.all<Parameters<typeof snapshotView>[0]>(
    `SELECT * FROM task_snapshots WHERE project_id = ?
      ${options.status ? "AND status = ?" : ""} ${options.workID ? "AND work_id = ?" : ""}
      ORDER BY updated_at DESC LIMIT ?`,
    [
      projectID,
      ...(options.status ? [options.status] : []),
      ...(options.workID ? [options.workID] : []),
      Math.max(1, Math.min(100, options.limit ?? 50)),
    ],
  );
  return rows.map(snapshotView);
}

export function listAttentionDecisions(store: Store, projectID: string, limit = 100): Array<Record<string, unknown>> {
  return store.all<{
    id: string;
    project_id: string;
    session_id: string;
    agent: string;
    from_state: string;
    to_state: string;
    from_work_id: string | null;
    to_work_id: string | null;
    action: string;
    reason: string;
    score: number;
    switch_cost: number;
    progress_delta: number;
    meta_json: string;
    created_at: number;
  }>("SELECT * FROM attention_decisions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?", [projectID, Math.max(1, Math.min(200, limit))]).map((row) => ({
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.from_state,
    toState: row.to_state,
    fromWorkID: row.from_work_id,
    toWorkID: row.to_work_id,
    action: row.action,
    reason: row.reason,
    score: row.score,
    switchCost: row.switch_cost,
    progressDelta: row.progress_delta,
    meta: parseJson(row.meta_json),
    createdAt: row.created_at,
  }));
}

function recordDecision(
  store: Store,
  input: {
    projectID: string;
    sessionID: string;
    agent: string;
    fromState: string;
    toState: string;
    fromWorkID?: string | null;
    toWorkID?: string | null;
    action: string;
    reason: string;
    score?: number;
    switchCost?: number;
    progressDelta?: number;
    meta?: unknown;
  },
): void {
  store.run(
    `INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, from_work_id, to_work_id, action, reason, score, switch_cost, progress_delta, meta_json, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomId("adec"),
      input.projectID,
      input.sessionID,
      input.agent,
      input.fromState,
      input.toState,
      input.fromWorkID ?? null,
      input.toWorkID ?? null,
      input.action,
      input.reason,
      input.score ?? 0,
      input.switchCost ?? 0,
      input.progressDelta ?? 0,
      JSON.stringify(input.meta ?? {}),
      now(),
    ],
  );
}

export function getAttentionState(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { state: AttentionStateView; candidates: WorkCandidate[]; signals: AttentionSignalView[] } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  return {
    state: stateView(row),
    candidates: listAttentionCandidates(store, config, {
      projectID: input.projectID,
      sessionID: row.session_id,
      agent: row.agent,
    }),
    signals: listAttentionSignals(store, input.projectID, {
      sessionID: row.session_id,
      agent: row.agent,
      status: "pendente",
      limit: 10,
    }),
  };
}

export function observeAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { state: AttentionStateView; candidates: WorkCandidate[]; signals: AttentionSignalView[] } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  const ts = now();
  store.run("UPDATE attention_states SET state = 'OBSERVE', updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?", [ts, ts, row.project_id, row.session_id, row.agent]);
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: "OBSERVE",
    action: "observe",
    reason: "observar cenário e candidatos",
  });
  return getAttentionState(store, config, { projectID: row.project_id, sessionID: row.session_id, agent: row.agent });
}

function findWorkDetails(
  store: Store,
  projectID: string,
  workID: string,
): {
  title: string;
  files: string[];
  progress: Record<string, unknown>;
  attempts: Array<Record<string, unknown>>;
  planID?: string;
  stepID?: string;
  taskID?: string;
} {
  if (workID.startsWith("step:")) {
    const [, planID, stepID] = workID.split(":");
    if (!planID || !stepID) return { title: workID, files: [], progress: {}, attempts: [] };
    const step = store.get<{
      title: string;
      description: string;
      acceptance: string;
      done_when: string;
      files_json: string;
      slot_ids: string;
      note_ids: string;
    }>("SELECT * FROM plan_steps WHERE id = ? AND plan_id = ?", [stepID, planID]);
    const verification = verifyStepAcceptance(store, projectID, stepID);
    const attempts = store.all<{ id: string; attempt: number; status: string; summary: string; result_json: string | null; started_at: number; finished_at: number | null }>(
      "SELECT id, attempt, status, summary, result_json, started_at, finished_at FROM plan_step_attempts WHERE step_id = ? ORDER BY started_at",
      [stepID],
    );
    return {
      title: step?.title ?? workID,
      files: parseList(step?.files_json),
      progress: { criteria: verification.results, ok: verification.ok },
      attempts: attempts as unknown as Array<Record<string, unknown>>,
      planID,
      stepID,
    };
  }
  const taskID = workID.replace(/^task:/, "");
  const task = store.get<{ title: string; detail: string | null }>("SELECT title, detail FROM tasks WHERE id = ? AND project_id = ?", [taskID, projectID]);
  return { title: task?.title ?? workID, files: [], progress: {}, attempts: [], taskID };
}

function upsertTaskSnapshot(
  store: Store,
  input: {
    projectID: string;
    workID: string;
    planID?: string;
    stepID?: string;
    taskID?: string;
    title: string;
    status: string;
    progress: Record<string, unknown>;
    files: string[];
    discoveries: string[];
    hypotheses: string[];
    attempts: Array<Record<string, unknown>>;
    nextAction: string;
    pauseReason: string;
    resumeWhen: string[];
  },
): TaskSnapshotView {
  const ts = now();
  const commit = gitInfo((store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [input.projectID])?.directory ?? "")).commit;
  const hash = randomId("tsnap_hash");
  const existing = store.get<{ id: string }>(
    "SELECT id FROM task_snapshots WHERE project_id = ? AND work_id = ?",
    [input.projectID, input.workID],
  );
  const id = existing?.id ?? randomId("tsnap");
  const payload = {
    progress_json: JSON.stringify(input.progress ?? {}),
    files_json: JSON.stringify(input.files ?? []),
    discoveries_json: JSON.stringify(input.discoveries ?? []),
    hypotheses_json: JSON.stringify(input.hypotheses ?? []),
    attempts_json: JSON.stringify(input.attempts ?? []),
    next_action: normalizeWs(redact(input.nextAction ?? "")).slice(0, 1000),
    pause_reason: normalizeWs(redact(input.pauseReason ?? "")).slice(0, 500),
    resume_when_json: JSON.stringify(input.resumeWhen ?? []),
    source_commit: commit,
    hash,
    status: input.status,
    title: input.title,
    updated_at: ts,
  };
  if (existing) {
    store.run(
      `UPDATE task_snapshots SET plan_id = ?, step_id = ?, task_id = ?, title = ?, status = ?, progress_json = ?, files_json = ?,
         discoveries_json = ?, hypotheses_json = ?, attempts_json = ?, next_action = ?, pause_reason = ?, resume_when_json = ?,
         source_commit = ?, hash = ?, updated_at = ? WHERE id = ?`,
      [
        input.planID ?? "",
        input.stepID ?? "",
        input.taskID ?? "",
        input.title,
        payload.status,
        payload.progress_json,
        payload.files_json,
        payload.discoveries_json,
        payload.hypotheses_json,
        payload.attempts_json,
        payload.next_action,
        payload.pause_reason,
        payload.resume_when_json,
        payload.source_commit,
        payload.hash,
        payload.updated_at,
        id,
      ],
    );
  } else {
    store.run(
      `INSERT INTO task_snapshots(id, project_id, plan_id, step_id, task_id, work_id, title, status, progress_json, files_json, discoveries_json,
         hypotheses_json, attempts_json, next_action, pause_reason, resume_when_json, source_commit, hash, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.projectID,
        input.planID ?? "",
        input.stepID ?? "",
        input.taskID ?? "",
        input.workID,
        input.title,
        payload.status,
        payload.progress_json,
        payload.files_json,
        payload.discoveries_json,
        payload.hypotheses_json,
        payload.attempts_json,
        payload.next_action,
        payload.pause_reason,
        payload.resume_when_json,
        payload.source_commit,
        payload.hash,
        ts,
        payload.updated_at,
      ],
    );
  }
  return snapshotView(store.get<Parameters<typeof snapshotView>[0]>("SELECT * FROM task_snapshots WHERE id = ?", [id])!);
}

export function suspendAttention(
  store: Store,
  config: Config,
  input: {
    projectID: string;
    sessionID?: string;
    agent?: string;
    workID?: string;
    checkpoint?: string;
    reason?: string;
    resumeWhen?: string[];
    nextAction?: string;
  },
): { ok: true; state: AttentionStateView; snapshot: TaskSnapshotView } | { ok: false; error: string } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  const workID = input.workID || row.active_work_id;
  if (!workID) return { ok: false, error: "nenhum_trabalho_ativo" };
  const detail = findWorkDetails(store, input.projectID, workID);
  const checkpoint = normalizeWs(input.checkpoint ?? "");
  if (!checkpoint) return { ok: false, error: "checkpoint_obrigatorio" };
  if (detail.planID && detail.stepID) {
    const plan = store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [detail.planID]);
    if (plan) {
      store.run("UPDATE plans SET checkpoint = ?, updated_at = ? WHERE id = ?", [checkpoint, now(), detail.planID]);
    }
  }
  const suspendedCount = listTaskSnapshots(store, input.projectID, { status: "suspenso" }).filter((item) => item.workID !== workID).length;
  const maxSuspended = config.attention?.maxSuspendedPerAgent ?? 3;
  if (suspendedCount >= maxSuspended) return { ok: false, error: "limite_tarefas_suspensas" };
  const snapshot = upsertTaskSnapshot(store, {
    projectID: input.projectID,
    workID,
    planID: detail.planID,
    stepID: detail.stepID,
    taskID: detail.taskID,
    title: detail.title,
    status: "suspenso",
    progress: detail.progress,
    files: detail.files,
    discoveries: [],
    hypotheses: [],
    attempts: detail.attempts,
    nextAction: input.nextAction ?? "",
    pauseReason: input.reason ?? "",
    resumeWhen: input.resumeWhen ?? [],
  });
  const ts = now();
  store.run(
    "UPDATE attention_states SET state = 'SUSPEND', active_work_id = NULL, updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?",
    [ts, ts, row.project_id, row.session_id, row.agent],
  );
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: "SUSPEND",
    fromWorkID: workID,
    toWorkID: null,
    action: "suspend",
    reason: input.reason ?? "suspensão",
  });
  return { ok: true, state: stateView(ensureAttentionState(store, row.project_id, row.session_id, row.agent)), snapshot };
}

export function selectAttention(
  store: Store,
  config: Config,
  input: {
    projectID: string;
    sessionID?: string;
    agent?: string;
    workID?: string;
    checkpoint?: string;
    force?: boolean;
  },
): { ok: true; state: AttentionStateView; candidate: WorkCandidate; candidates: WorkCandidate[]; switched: boolean; needsReassess?: boolean } | { ok: false; error: string } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  if (row.state === "SUSPEND") {
    // Selecting a suspended work should go through resume; selecting another is allowed from SUSPEND.
  }
  const candidates = listAttentionCandidates(store, config, { projectID: row.project_id, sessionID: row.session_id, agent: row.agent });
  if (candidates.length === 0) return { ok: false, error: "nenhum_candidato" };
  let chosen = input.workID ? candidates.find((item) => item.workID === input.workID) : candidates[0];
  if (!chosen) return { ok: false, error: "trabalho_inexistente_ou_fora_da_janela" };
  const active = row.active_work_id ? candidates.find((item) => item.workID === row.active_work_id) : undefined;
  if (active && active.workID !== chosen.workID && !input.force && !chosen.critical) {
    const hysteresis = config.attention?.hysteresis ?? 12;
    if (chosen.score < active.score + hysteresis) {
      chosen = active;
    }
  }
  const switching = Boolean(row.active_work_id && row.active_work_id !== chosen.workID);
  if (switching && row.active_work_id) {
    const checkpoint = normalizeWs(input.checkpoint ?? "");
    if (!checkpoint) return { ok: false, error: "checkpoint_obrigatorio" };
    const old = findWorkDetails(store, input.projectID, row.active_work_id);
    upsertTaskSnapshot(store, {
      projectID: input.projectID,
      workID: row.active_work_id,
      planID: old.planID,
      stepID: old.stepID,
      taskID: old.taskID,
      title: old.title,
      status: "suspenso",
      progress: old.progress,
      files: old.files,
      discoveries: [],
      hypotheses: [],
      attempts: old.attempts,
      nextAction: "",
      pauseReason: "troca de foco",
      resumeWhen: [],
    });
    if (old.planID) {
      store.run("UPDATE plans SET checkpoint = ?, updated_at = ? WHERE id = ?", [checkpoint, now(), old.planID]);
    }
  }
  const ts = now();
  const isQuick = chosen.quick;
  const quickStreak = isQuick ? row.quick_tasks_streak + 1 : 0;
  store.run(
    `UPDATE attention_states SET state = 'FOCUS', active_work_id = ?, active_progress = ?, exploration_count = 0,
       reassess_without_progress = 0, quick_tasks_streak = ?, updated_at = ?, last_decision_at = ?
     WHERE project_id = ? AND session_id = ? AND agent = ?`,
    [
      chosen.workID,
      chosen.factors.progress,
      quickStreak,
      ts,
      ts,
      row.project_id,
      row.session_id,
      row.agent,
    ],
  );
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: "FOCUS",
    fromWorkID: row.active_work_id,
    toWorkID: chosen.workID,
    action: switching ? "switch" : "select",
    reason: chosen.reason,
    score: chosen.score,
    switchCost: chosen.factors.switchCost,
    meta: { factors: chosen.factors, quickStreak },
  });
  const needsReassess = quickStreak >= (config.attention?.quickTasksBeforeReassess ?? 2);
  return {
    ok: true,
    state: stateView(ensureAttentionState(store, row.project_id, row.session_id, row.agent)),
    candidate: chosen,
    candidates,
    switched: switching,
    ...(needsReassess ? { needsReassess: true } : {}),
  };
}

export function reassessAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { ok: true; state: AttentionStateView; decision: "continue" | "reconsider"; progressDelta: number; candidates: WorkCandidate[]; switchSuggested?: WorkCandidate } | { ok: false; error: string } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  if (row.state !== "FOCUS") return { ok: false, error: "estado_invalido_para_reavaliar" };
  if (!row.active_work_id) return { ok: false, error: "nenhum_trabalho_ativo" };
  const candidates = listAttentionCandidates(store, config, { projectID: row.project_id, sessionID: row.session_id, agent: row.agent });
  const active = candidates.find((item) => item.workID === row.active_work_id);
  const bestAlternative = candidates.find((item) => item.workID !== row.active_work_id);
  const hysteresis = config.attention?.hysteresis ?? 12;
  const scoreGap = active && bestAlternative ? Number((bestAlternative.score - active.score).toFixed(2)) : 0;
  const criticalOverride = Boolean(active && bestAlternative?.critical);
  const switchSuggested = Boolean(
    active && bestAlternative && (criticalOverride || scoreGap >= hysteresis),
  );
  const progressDelta = active ? Number((active.factors.progress - row.active_progress).toFixed(3)) : 0;
  const ts = now();
  let withoutProgress = row.reassess_without_progress;
  let lastProgress = row.last_progress_at;
  let decision: "continue" | "reconsider" = "continue";
  let nextState: AttentionState = "FOCUS";
  if (active && progressDelta >= 0.05) {
    // Progresso verificado não impede reconsiderar quando outra tarefa supera o foco
    // por uma margem acima da histerese (ou é crítica): evita foco indefinido.
    withoutProgress = 0;
    lastProgress = ts;
  } else {
    withoutProgress += 1;
    if (withoutProgress >= (config.attention?.reassessWithoutProgress ?? 2)) {
      decision = "reconsider";
      nextState = "REASSESS";
    }
  }
  if (switchSuggested && decision !== "reconsider") {
    decision = "reconsider";
    nextState = "REASSESS";
  }
  if (config.attention?.neural?.rl?.enabled && active) {
    const reward = progressDelta >= 0.05 ? Math.min(1, progressDelta) : decision === "reconsider" ? -0.05 : 0;
    if (reward !== 0) updateAttentionRL(store, config, row.project_id, { factors: active.factors, reward });
  }
  const reason =
    decision === "reconsider"
      ? switchSuggested
        ? `alternativa ${bestAlternative!.workID} supera o foco ativo em ${scoreGap} pontos${criticalOverride ? " (crítica)" : ""}`
        : "sem progresso verificado suficiente"
      : "progresso ou tentativa mantida";
  store.run(
    `UPDATE attention_states SET state = ?, active_progress = ?, reassess_without_progress = ?, last_progress_at = ?,
       updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?`,
    [
      nextState,
      active?.factors.progress ?? row.active_progress,
      withoutProgress,
      lastProgress,
      ts,
      ts,
      row.project_id,
      row.session_id,
      row.agent,
    ],
  );
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: nextState,
    fromWorkID: row.active_work_id,
    toWorkID: row.active_work_id,
    action: decision,
    reason,
    score: active?.score ?? 0,
    progressDelta,
    meta: {
      withoutProgress,
      ...(bestAlternative
        ? {
            bestAlternativeWorkID: bestAlternative.workID,
            scoreGap,
            criticalOverride,
            switchSuggested,
          }
        : {}),
    },
  });
  return {
    ok: true,
    state: stateView(ensureAttentionState(store, row.project_id, row.session_id, row.agent)),
    decision,
    progressDelta,
    candidates,
    ...(switchSuggested && bestAlternative ? { switchSuggested: bestAlternative } : {}),
  };
}

export function resumeAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string; workID?: string },
): { ok: true; state: AttentionStateView; snapshot: TaskSnapshotView; stale: boolean } | { ok: false; error: string } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  const snapshots = input.workID
    ? listTaskSnapshots(store, input.projectID, { workID: input.workID }).filter((item) => item.status === "suspenso")
    : listTaskSnapshots(store, input.projectID, { status: "suspenso" });
  const snapshot = snapshots[0];
  if (!snapshot) return { ok: false, error: "nenhuma_tarefa_suspensa" };
  const currentCommit = gitInfo(
    store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [input.projectID])?.directory ?? "",
  ).commit;
  const stale = Boolean(snapshot.sourceCommit && currentCommit && snapshot.sourceCommit !== currentCommit);
  const ts = now();
  store.run("UPDATE task_snapshots SET status = 'retomado', updated_at = ? WHERE id = ?", [ts, snapshot.id]);
  store.run(
    `UPDATE attention_states SET state = 'FOCUS', active_work_id = ?, active_progress = ?, reassess_without_progress = 0,
       updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?`,
    [
      snapshot.workID,
      Number((snapshot.progress as { progressScore?: number }).progressScore ?? 0),
      ts,
      ts,
      row.project_id,
      row.session_id,
      row.agent,
    ],
  );
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: "FOCUS",
    fromWorkID: row.active_work_id,
    toWorkID: snapshot.workID,
    action: "resume",
    reason: stale ? "retomada com código alterado desde a suspensão" : "retomada de tarefa suspensa",
    meta: { stale, snapshotID: snapshot.id },
  });
  return { ok: true, state: stateView(ensureAttentionState(store, row.project_id, row.session_id, row.agent)), snapshot, stale };
}

export function exploreAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { ok: true; state: AttentionStateView; explorationCount: number; budget: number; candidates: WorkCandidate[] } | { ok: false; error: string } {
  const row = ensureAttentionState(store, input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer");
  const budget = Math.max(1, config.attention?.explorationBudget ?? 3);
  if (row.exploration_count >= budget) return { ok: false, error: "orcamento_exploracao_excedido" };
  const ts = now();
  store.run(
    "UPDATE attention_states SET state = 'EXPLORE', exploration_count = exploration_count + 1, updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?",
    [ts, ts, row.project_id, row.session_id, row.agent],
  );
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: "EXPLORE",
    fromWorkID: row.active_work_id,
    action: "explore",
    reason: "buscar novas possibilidades/estratégias",
    meta: { explorationCount: row.exploration_count + 1, budget },
  });
  const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
  return {
    ok: true,
    state: stateView(next),
    explorationCount: next.exploration_count,
    budget,
    candidates: listAttentionCandidates(store, config, { projectID: row.project_id, sessionID: row.session_id, agent: row.agent }),
  };
}


export interface AttentionSignalView {
  id: string;
  projectID: string;
  sessionID: string;
  agent: string;
  kind: string;
  severity: string;
  workID: string;
  message: string;
  status: string;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

interface AttentionSignalRow {
  id: string;
  project_id: string;
  session_id: string;
  agent: string;
  kind: string;
  severity: string;
  work_id: string;
  message: string;
  status: string;
  meta_json: string;
  created_at: number;
  updated_at: number;
}

function signalView(row: AttentionSignalRow): AttentionSignalView {
  return {
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    kind: row.kind,
    severity: row.severity,
    workID: row.work_id,
    message: row.message,
    status: row.status,
    meta: parseJson(row.meta_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAttentionSignals(
  store: Store,
  projectID: string,
  options: { status?: string; sessionID?: string; agent?: string; kind?: string; limit?: number } = {},
): AttentionSignalView[] {
  const clauses = ["project_id = ?"];
  const params: Array<string | number> = [projectID];
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.kind) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  if (options.sessionID !== undefined) {
    clauses.push("(session_id = ? OR session_id = '')");
    params.push(options.sessionID);
  }
  if (options.agent !== undefined) {
    clauses.push("(agent = ? OR agent = '')");
    params.push(options.agent);
  }
  const rows = store.all<AttentionSignalRow>(
    `SELECT * FROM attention_signals WHERE ${clauses.join(" AND ")} ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`,
    [...params, Math.max(1, Math.min(200, options.limit ?? 50))],
  );
  return rows.map(signalView);
}

export function ackAttentionSignal(
  store: Store,
  input: { projectID: string; id?: string; kind?: string; all?: boolean },
): { ok: true; acknowledged: number } | { ok: false; error: string } {
  const ts = now();
  if (input.id) {
    const result = store.run(
      "UPDATE attention_signals SET status = 'reconhecido', updated_at = ? WHERE id = ? AND project_id = ? AND status = 'pendente'",
      [ts, input.id, input.projectID],
    );
    const changes = (result as { changes?: number } | undefined)?.changes ?? 0;
    if (changes === 0) return { ok: false, error: "sinal_inexistente_ou_ja_reconhecido" };
    return { ok: true, acknowledged: changes };
  }
  if (!input.all && !input.kind) return { ok: false, error: "id_ou_kind_ou_all_obrigatorio" };
  const result = input.kind
    ? store.run(
        "UPDATE attention_signals SET status = 'reconhecido', updated_at = ? WHERE project_id = ? AND kind = ? AND status = 'pendente'",
        [ts, input.projectID, input.kind],
      )
    : store.run(
        "UPDATE attention_signals SET status = 'reconhecido', updated_at = ? WHERE project_id = ? AND status = 'pendente'",
        [ts, input.projectID],
      );
  const changes = (result as { changes?: number } | undefined)?.changes ?? 0;
  return { ok: true, acknowledged: changes };
}

const SCANNED_SIGNAL_KINDS = ["stalled", "blocked_work", "critical_task", "tool_errors", "stale_snapshot", "plan_blocked"] as const;

/**
 * Monitor de atenção periférica determinístico (sem LLM): observa eventos do memd
 * (estagnação, bloqueios, tarefas críticas, erros de ferramenta, snapshots stale e runs
 * bloqueados), mantém sinais pendentes deduplicados em `attention_signals` e resolve
 * automaticamente sinais cuja condição desapareceu.
 */
export function scanAttentionSignals(
  store: Store,
  config: Config,
  projectID?: string,
): { created: number; updated: number; resolved: number; signals: AttentionSignalView[] } {
  if (config.attention?.enabled === false) return { created: 0, updated: 0, resolved: 0, signals: [] };
  const ts = now();
  const projects = projectID
    ? store.all<{ id: string; directory: string }>("SELECT id, directory FROM projects WHERE id = ? AND excluded = 0", [projectID])
    : store.all<{ id: string; directory: string }>("SELECT id, directory FROM projects WHERE excluded = 0 ORDER BY id");
  let created = 0;
  let updated = 0;
  let resolved = 0;
  const threshold = Math.max(1, config.attention?.reassessWithoutProgress ?? 2);
  const errorThreshold = Math.max(1, config.attention?.peripheralErrorThreshold ?? 3);
  const windowMs = Math.max(1, config.attention?.peripheralWindowMinutes ?? 15) * 60_000;

  for (const project of projects) {
    const projectStates = store.all<AttentionStateRow>("SELECT * FROM attention_states WHERE project_id = ?", [project.id]);
    const info = gitInfo(project.directory);
    const touched = new Set<string>();
    const upsert = (
      state: { session_id: string; agent: string },
      kind: string,
      severity: string,
      workID: string,
      message: string,
      meta: Record<string, unknown> = {},
    ): void => {
      const key = `${state.session_id}|${state.agent}|${kind}|${workID}`;
      if (touched.has(key)) return;
      touched.add(key);
      const existing = store.get<AttentionSignalRow>(
        "SELECT * FROM attention_signals WHERE project_id = ? AND session_id = ? AND agent = ? AND kind = ? AND work_id = ? AND status = 'pendente' LIMIT 1",
        [project.id, state.session_id, state.agent, kind, workID],
      );
      if (existing) {
        if (existing.message !== message || existing.severity !== severity || existing.meta_json !== JSON.stringify(meta)) {
          store.run(
            "UPDATE attention_signals SET severity = ?, message = ?, meta_json = ?, updated_at = ? WHERE id = ?",
            [severity, message, JSON.stringify(meta), ts, existing.id],
          );
          updated++;
        }
        return;
      }
      store.run(
        `INSERT INTO attention_signals(id, project_id, session_id, agent, kind, severity, work_id, message, status, meta_json, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pendente', ?, ?, ?)`,
        [randomId("asig"), project.id, state.session_id, state.agent, kind, severity, workID, message, JSON.stringify(meta), ts, ts],
      );
      created++;
    };

    // Recent tool errors are a per-project peripheral signal.
    const recentErrors = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM tool_evidence WHERE project_id = ? AND status = 'error' AND created_at >= ?",
      [project.id, ts - windowMs],
    )?.n ?? 0;
    const openTasks = store.all<{ id: string; title: string; detail: string | null }>(
      "SELECT id, title, detail FROM tasks WHERE project_id = ? AND state = 'aberta' ORDER BY created_at LIMIT 100",
      [project.id],
    );
    const criticalTasks = openTasks.filter((task) => isCriticalText(`${task.title} ${task.detail ?? ""}`));
    const suspended = listTaskSnapshots(store, project.id, { status: "suspenso", limit: 20 });
    const staleSuspended = info.commit
      ? suspended.filter((item) => item.sourceCommit && item.sourceCommit !== info.commit)
      : [];

    for (const state of projectStates) {
      const base = { session_id: state.session_id, agent: state.agent };
      const activeWorkID = state.active_work_id ?? "";
      if (activeWorkID) {
        if (state.state === "REASSESS" || state.reassess_without_progress >= threshold) {
          upsert(
            base,
            "stalled",
            "warn",
            activeWorkID,
            `Foco ${activeWorkID} sem progresso verificado (${state.reassess_without_progress} reavaliação(ões) sem progresso).`,
            { state: state.state, reassessWithoutProgress: state.reassess_without_progress, threshold },
          );
        }
        if (activeWorkID.startsWith("step:")) {
          const [, planID, stepID] = activeWorkID.split(":");
          const step = stepID
            ? store.get<{ title: string; status: string }>("SELECT title, status FROM plan_steps WHERE id = ? AND plan_id = ?", [stepID, planID ?? ""])
            : undefined;
          const run = planID
            ? store.get<{ state: string; no_progress_cycles: number }>(
                "SELECT state, no_progress_cycles FROM plan_runs WHERE project_id = ? AND plan_id = ? ORDER BY updated_at DESC LIMIT 1",
                [project.id, planID],
              )
            : undefined;
          if (step?.status === "bloqueada" || run?.state === "blocked") {
            upsert(
              base,
              "blocked_work",
              "high",
              activeWorkID,
              `Trabalho ativo bloqueado: ${step?.title ?? activeWorkID}${run?.state === "blocked" ? " (run bloqueado)" : ""}.`,
              { stepStatus: step?.status, runState: run?.state, noProgressCycles: run?.no_progress_cycles ?? 0 },
            );
          }
        }
        if (recentErrors >= errorThreshold) {
          upsert(
            base,
            "tool_errors",
            "warn",
            activeWorkID,
            `${recentErrors} erro(s) de ferramenta nos últimos ${Math.round(windowMs / 60_000)} min durante o foco atual.`,
            { recentErrors, threshold: errorThreshold, windowMinutes: Math.round(windowMs / 60_000) },
          );
        }
      }
      const activeTitle = (() => {
        if (!activeWorkID) return "";
        if (activeWorkID.startsWith("step:")) {
          const stepID = activeWorkID.split(":")[2] ?? "";
          return store.get<{ title: string }>("SELECT title FROM plan_steps WHERE id = ?", [stepID])?.title ?? activeWorkID;
        }
        if (activeWorkID.startsWith("task:")) {
          const taskID = activeWorkID.slice("task:".length);
          return store.get<{ title: string }>("SELECT title FROM tasks WHERE id = ?", [taskID])?.title ?? activeWorkID;
        }
        return activeWorkID;
      })();
      if (!activeWorkID || !isCriticalText(activeTitle)) {
        for (const task of criticalTasks) {
          if (activeWorkID === `task:${task.id}`) continue;
          upsert(
            base,
            "critical_task",
            "high",
            `task:${task.id}`,
            `Tarefa crítica aberta fora do foco atual: ${task.title}.`,
            { activeWorkID: activeWorkID || null, taskID: task.id },
          );
        }
      }
      for (const item of staleSuspended) {
        upsert(
          base,
          "stale_snapshot",
          "info",
          item.workID,
          `Tarefa suspensa ${item.title || item.workID} tem snapshot de commit anterior (${item.sourceCommit.slice(0, 8)}); revisar ao retomar.`,
          { snapshotID: item.id, sourceCommit: item.sourceCommit, currentCommit: info.commit },
        );
      }
    }

    // Blocked runs without an active state are still project-level peripheral signals.
    const blockedRuns = store.all<{ id: string; plan_id: string; session_id: string | null; state: string; no_progress_cycles: number }>(
      "SELECT id, plan_id, session_id, state, no_progress_cycles FROM plan_runs WHERE project_id = ? AND state = 'blocked' ORDER BY updated_at DESC LIMIT 10",
      [project.id],
    );
    for (const run of blockedRuns) {
      upsert(
        { session_id: run.session_id ?? "", agent: "software-engineer" },
        "plan_blocked",
        "high",
        `plan:${run.plan_id}`,
        `Run do plano ${run.plan_id} bloqueado (${run.no_progress_cycles} ciclo(s) sem progresso).`,
        { runID: run.id, noProgressCycles: run.no_progress_cycles },
      );
    }

    // Auto-resolve pending scanner signals whose condition disappeared.
    const pending = store.all<AttentionSignalRow>(
      "SELECT * FROM attention_signals WHERE project_id = ? AND status = 'pendente'",
      [project.id],
    );
    for (const row of pending) {
      if (!(SCANNED_SIGNAL_KINDS as readonly string[]).includes(row.kind)) continue;
      const key = `${row.session_id}|${row.agent}|${row.kind}|${row.work_id}`;
      if (touched.has(key)) continue;
      store.run("UPDATE attention_signals SET status = 'resolvido', updated_at = ? WHERE id = ?", [ts, row.id]);
      resolved++;
    }
  }
  const signals = projectID
    ? listAttentionSignals(store, projectID, { limit: 100 })
    : store.all<{ project_id: string }>("SELECT DISTINCT project_id FROM attention_signals WHERE status = 'pendente'")
        .flatMap((row) => listAttentionSignals(store, row.project_id, { status: "pendente", limit: 50 }));
  return { created, updated, resolved, signals };
}

export interface AttentionCalibrationSuggestion {
  parameter: string;
  current: number;
  suggested: number;
  reason: string;
  evidence: Record<string, unknown>;
}

export interface AttentionCalibrationReport {
  projectID: string | null;
  generatedAt: number;
  minSamples: number;
  metrics: {
    decisions: number;
    progressEvents: number;
    focusSamples: number;
    focusSuccesses: number;
    focusFailures: number;
    focusSuccessRate: number;
    switchSamples: number;
    switchSuccesses: number;
    switchSuccessRate: number;
    resumeSamples: number;
    resumeSuccesses: number;
    resumeSuccessRate: number;
    staleResumes: number;
    staleResumeRate: number;
    avgSwitchCost: number;
    exploreCount: number;
  };
  suggestions: AttentionCalibrationSuggestion[];
  advice: string[];
  suggestedPatch: {
    hysteresis?: number;
    explorationBudget?: number;
    maxSuspendedPerAgent?: number;
    weights?: { switchCost?: number };
  };
  applied: false;
}

interface CalibrationDecisionRow {
  id: string;
  project_id: string;
  session_id: string;
  agent: string;
  action: string;
  from_work_id: string | null;
  to_work_id: string | null;
  switch_cost: number;
  progress_delta: number;
  meta_json: string;
  created_at: number;
}

/**
 * Calibração determinística e somente-leitura do AFM a partir de `attention_decisions`.
 * Avalia se trocas/retomadas foram seguidas de progresso verificado antes da próxima
 * mudança de foco e sugere ajustes limitados de histerese, custo de troca, exploração
 * e suspensões. Nunca altera a configuração automaticamente (`applied: false`).
 */
export function getAttentionCalibration(
  store: Store,
  config: Config,
  input: { projectID?: string; minSamples?: number } = {},
): AttentionCalibrationReport {
  const minSamples = Math.max(1, Math.min(50, input.minSamples ?? 2));
  const projectID = input.projectID ?? null;
  const rows = projectID
    ? store.all<CalibrationDecisionRow>(
        `SELECT id, project_id, session_id, agent, action, from_work_id, to_work_id, switch_cost, progress_delta, meta_json, created_at
           FROM attention_decisions WHERE project_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
        [projectID],
      )
    : store.all<CalibrationDecisionRow>(
        `SELECT id, project_id, session_id, agent, action, from_work_id, to_work_id, switch_cost, progress_delta, meta_json, created_at
           FROM attention_decisions ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
      );

  const groups = new Map<string, CalibrationDecisionRow[]>();
  for (const row of rows) {
    const key = `${row.project_id}|${row.session_id}|${row.agent}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  let progressEvents = 0;
  let switchSamples = 0;
  let switchSuccesses = 0;
  let resumeSamples = 0;
  let resumeSuccesses = 0;
  let staleResumes = 0;
  let switchCostSum = 0;
  let switchCostSamples = 0;
  let exploreCount = 0;
  const focusChanging = new Set(["switch", "resume", "suspend", "explore", "observe"]);

  for (const decisions of groups.values()) {
    let pending: CalibrationDecisionRow | null = null;
    const finalize = (success: boolean): void => {
      if (!pending) return;
      if (pending.action === "switch") {
        switchSamples++;
        if (success) switchSuccesses++;
      } else if (pending.action === "resume") {
        resumeSamples++;
        if (success) resumeSuccesses++;
      }
      pending = null;
    };
    for (const row of decisions) {
      if (row.action === "explore") exploreCount++;
      if (row.action === "resume" && row.meta_json.includes('"stale":true')) staleResumes++;
      if (focusChanging.has(row.action)) {
        finalize(false);
        if (row.action === "switch" || row.action === "resume") {
          pending = row;
          if (row.action === "switch") {
            switchCostSum += row.switch_cost ?? 0;
            switchCostSamples++;
          }
        }
        continue;
      }
      if (row.action === "continue" || row.action === "reconsider") {
        if ((row.progress_delta ?? 0) >= 0.05) {
          progressEvents++;
          finalize(true);
        }
      }
    }
    finalize(false);
  }

  const focusSamples = switchSamples + resumeSamples;
  const focusSuccesses = switchSuccesses + resumeSuccesses;
  const focusFailures = focusSamples - focusSuccesses;
  const focusSuccessRate = focusSamples > 0 ? focusSuccesses / focusSamples : 0;
  const switchSuccessRate = switchSamples > 0 ? switchSuccesses / switchSamples : 0;
  const resumeSuccessRate = resumeSamples > 0 ? resumeSuccesses / resumeSamples : 0;
  const staleResumeRate = resumeSamples > 0 ? staleResumes / resumeSamples : 0;
  const avgSwitchCost = switchCostSamples > 0 ? switchCostSum / switchCostSamples : 0;

  const metrics: AttentionCalibrationReport["metrics"] = {
    decisions: rows.length,
    progressEvents,
    focusSamples,
    focusSuccesses,
    focusFailures,
    focusSuccessRate: Number(focusSuccessRate.toFixed(3)),
    switchSamples,
    switchSuccesses,
    switchSuccessRate: Number(switchSuccessRate.toFixed(3)),
    resumeSamples,
    resumeSuccesses,
    resumeSuccessRate: Number(resumeSuccessRate.toFixed(3)),
    staleResumes,
    staleResumeRate: Number(staleResumeRate.toFixed(3)),
    avgSwitchCost: Number(avgSwitchCost.toFixed(3)),
    exploreCount,
  };

  const suggestions: AttentionCalibrationSuggestion[] = [];
  const advice: string[] = [];
  const suggestedPatch: AttentionCalibrationReport["suggestedPatch"] = {};
  const currentHysteresis = config.attention?.hysteresis ?? 12;
  const currentSwitchCostWeight = config.attention?.weights?.switchCost ?? -0.7;
  const currentExplorationBudget = config.attention?.explorationBudget ?? 3;
  const currentMaxSuspended = config.attention?.maxSuspendedPerAgent ?? 3;

  if (focusSamples >= minSamples && focusSuccessRate < 0.5) {
    const hysteresis = Math.min(40, Math.max(currentHysteresis + 3, Math.round(currentHysteresis * 1.25)));
    if (hysteresis > currentHysteresis) {
      suggestions.push({
        parameter: "hysteresis",
        current: currentHysteresis,
        suggested: hysteresis,
        reason: `Apenas ${Math.round(focusSuccessRate * 100)}% das mudanças de foco/retomadas foram seguidas de progresso verificado (${focusSuccesses}/${focusSamples}).`,
        evidence: { focusSamples, focusSuccesses, switchSamples, resumeSamples, focusSuccessRate: metrics.focusSuccessRate },
      });
      suggestedPatch.hysteresis = hysteresis;
    }
    const switchCostWeight = Math.max(-1.5, Math.min(-0.1, Number((currentSwitchCostWeight * 1.2).toFixed(2))));
    if (switchCostWeight < currentSwitchCostWeight) {
      suggestions.push({
        parameter: "weights.switchCost",
        current: currentSwitchCostWeight,
        suggested: switchCostWeight,
        reason: "Aumentar o peso negativo do custo de troca para reduzir alternâncias improdutivas.",
        evidence: { focusSuccessRate: metrics.focusSuccessRate, avgSwitchCost: metrics.avgSwitchCost },
      });
      suggestedPatch.weights = { switchCost: switchCostWeight };
    }
  }
  if (resumeSamples >= minSamples && resumeSuccessRate < 0.5 && currentMaxSuspended > 1) {
    const maxSuspended = Math.max(1, currentMaxSuspended - 1);
    suggestions.push({
      parameter: "maxSuspendedPerAgent",
      current: currentMaxSuspended,
      suggested: maxSuspended,
      reason: `Apenas ${Math.round(resumeSuccessRate * 100)}% das retomadas geraram progresso verificado (${resumeSuccesses}/${resumeSamples}).`,
      evidence: { resumeSamples, resumeSuccesses, resumeSuccessRate: metrics.resumeSuccessRate, staleResumes },
    });
    suggestedPatch.maxSuspendedPerAgent = maxSuspended;
  }
  if (staleResumes >= 2 && staleResumeRate >= 0.5) {
    advice.push(
      `Revalidar arquivos/evidências ao retomar: ${staleResumes} de ${resumeSamples} retomadas tinham snapshot stale (commit mudou).`,
    );
  }
  if (exploreCount >= 2 && focusSamples >= minSamples && focusSuccessRate < 0.5 && currentExplorationBudget > 1) {
    const explorationBudget = Math.max(1, currentExplorationBudget - 1);
    suggestions.push({
      parameter: "explorationBudget",
      current: currentExplorationBudget,
      suggested: explorationBudget,
      reason: `Exploração ocorreu ${exploreCount} vez(es) com baixa taxa de progresso após mudanças de foco.`,
      evidence: { exploreCount, focusSuccessRate: metrics.focusSuccessRate },
    });
    suggestedPatch.explorationBudget = explorationBudget;
  }
  if (suggestions.length === 0) {
    advice.push("Amostra insuficiente ou desempenho adequado: manter a configuração atual.");
  }

  return {
    projectID,
    generatedAt: now(),
    minSamples,
    metrics,
    suggestions,
    advice,
    suggestedPatch,
    applied: false,
  };
}
