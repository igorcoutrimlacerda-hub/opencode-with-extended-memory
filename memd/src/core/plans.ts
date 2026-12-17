import type { Store } from "../db.ts";
import { maybeScheduleSnapshotRefresh } from "../snapshot-scheduler.ts";
import { attributeStepOutcome } from "./outcomes.ts";
import { getProjectMap } from "../maps.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { normalizeWs, now, randomId, redact, sha256 } from "../util.ts";
import {
  ensurePlanRun,
  planLeaseConflict,
  recordRunOutcome,
  verifyPlanCompletionEvidence,
  verifyStepAcceptance,
  type PlanRunView,
} from "./orchestration.ts";

export type PlanStatus = "ativo" | "concluido" | "abandonado";
export type StepStatus = "pendente" | "fazendo" | "bloqueada" | "concluida";
const PLAN_STATUSES = new Set<PlanStatus>(["ativo", "concluido", "abandonado"]);
const STEP_STATUSES = new Set<StepStatus>(["pendente", "fazendo", "bloqueada", "concluida"]);

export interface PlanRow {
  id: string;
  project_id: string;
  session_id: string | null;
  title: string;
  goal: string;
  scope: string;
  acceptance: string;
  status: string;
  current_step_id: string | null;
  checkpoint: string;
  risks: string;
  map_id: string | null;
  map_version: number | null;
  map_fingerprint: string | null;
  map_commit_sha: string | null;
  git_commit_sha: string | null;
  git_path: string | null;
  created_at: number;
  updated_at: number;
}

export interface PlanStepRow {
  id: string;
  plan_id: string;
  project_id: string;
  position: number;
  title: string;
  description: string;
  status: string;
  depends_on: string;
  acceptance: string;
  done_when: string;
  note_ids: string;
  slot_ids: string;
  files_json: string;
  module_paths: string;
  ledger_event_ids: string;
  result_json: string | null;
  commit_sha: string | null;
  created_at: number;
  updated_at: number;
}

export type AcceptanceKind = "test" | "command" | "file_exists" | "file_content" | "commit" | "manual";

export interface AcceptanceCriterion {
  id: string;
  kind: AcceptanceKind;
  description: string;
  command?: string;
  path?: string;
  pattern?: string;
  sha?: string;
  required: boolean;
}

export interface AcceptanceCriterionInput {
  id?: string;
  kind: AcceptanceKind | string;
  description?: string;
  command?: string;
  path?: string;
  pattern?: string;
  sha?: string;
  required?: boolean;
}

export interface PlanStepView {
  id: string;
  planID: string;
  projectID: string;
  position: number;
  title: string;
  description: string;
  status: StepStatus;
  dependsOn: string[];
  acceptance: string;
  doneWhen: AcceptanceCriterion[];
  noteIDs: string[];
  slotIDs: string[];
  files: string[];
  modulePaths: string[];
  ledgerEventIDs: string[];
  result: Record<string, unknown> | null;
  commitSha: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PlanView {
  id: string;
  projectID: string;
  sessionID: string | null;
  title: string;
  goal: string;
  scope: string;
  acceptance: string;
  status: PlanStatus;
  currentStepID: string | null;
  checkpoint: string;
  risks: string[];
  mapID: string | null;
  mapVersion: number | null;
  mapFingerprint: string | null;
  mapCommitSha: string | null;
  gitCommitSha: string | null;
  gitPath: string | null;
  createdAt: number;
  updatedAt: number;
  steps: PlanStepView[];
}

function parseList(text: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function redactText(value: unknown, max = 4000): string {
  return redact(String(value ?? "")).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function redactTitle(value: unknown, max = 240): string {
  return normalizeWs(redact(String(value ?? ""))).slice(0, max);
}

function normalizeRisks(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\n+/) : [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const clean = normalizeWs(redact(item));
    if (!clean || out.includes(clean)) continue;
    out.push(clean.slice(0, 400));
    if (out.length >= 20) break;
  }
  return out;
}

function normalizeIDs(value: unknown, limit = 50): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean || clean.length > 260 || out.includes(clean)) continue;
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

const ACCEPTANCE_KINDS: AcceptanceKind[] = ["test", "command", "file_exists", "file_content", "commit", "manual"];

function normalizeCriteria(value: unknown): AcceptanceCriterion[] {
  if (!Array.isArray(value)) return [];
  const out: AcceptanceCriterion[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const kind = String(raw.kind ?? "").trim().toLowerCase() as AcceptanceKind;
    if (!ACCEPTANCE_KINDS.includes(kind)) continue;
    const command = typeof raw.command === "string" ? normalizeWs(redact(raw.command)).slice(0, 500) : "";
    const path = typeof raw.path === "string" ? normalizeWs(String(raw.path)).replace(/\\/g, "/").slice(0, 300) : "";
    const pattern = typeof raw.pattern === "string" ? String(raw.pattern).slice(0, 400) : "";
    const sha = typeof raw.sha === "string" ? raw.sha.trim().slice(0, 80) : "";
    if ((kind === "test" || kind === "command") && !command) continue;
    if ((kind === "file_exists" || kind === "file_content") && !path) continue;
    if (kind === "file_content" && !pattern) continue;
    let id = typeof raw.id === "string" ? normalizeWs(raw.id).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) : "";
    if (!id) id = `crit_${out.length + 1}`;
    while (seen.has(id)) id = `${id}_${out.length + 1}`;
    seen.add(id);
    const description =
      typeof raw.description === "string" && raw.description.trim()
        ? redactText(raw.description, 400)
        : kind === "manual"
          ? "Confirmação manual"
          : `${kind}${command ? `: ${command}` : path ? `: ${path}` : ""}`;
    out.push({
      id,
      kind,
      description,
      ...(command ? { command } : {}),
      ...(path ? { path } : {}),
      ...(pattern ? { pattern } : {}),
      ...(sha ? { sha } : {}),
      required: raw.required !== false,
    });
    if (out.length >= 20) break;
  }
  return out;
}

function parseCriteria(raw: string | null | undefined): AcceptanceCriterion[] {
  try {
    return normalizeCriteria(JSON.parse(raw ?? "[]"));
  } catch {
    return [];
  }
}

function view(r: PlanRow, steps: PlanStepRow[]): PlanView {
  return {
    id: r.id,
    projectID: r.project_id,
    sessionID: r.session_id,
    title: r.title,
    goal: r.goal,
    scope: r.scope,
    acceptance: r.acceptance,
    status: (PLAN_STATUSES.has(r.status as PlanStatus) ? r.status : "ativo") as PlanStatus,
    currentStepID: r.current_step_id,
    checkpoint: r.checkpoint,
    risks: parseList(r.risks),
    mapID: r.map_id ?? null,
    mapVersion: r.map_version ?? null,
    mapFingerprint: r.map_fingerprint ?? null,
    mapCommitSha: r.map_commit_sha ?? null,
    gitCommitSha: r.git_commit_sha,
    gitPath: r.git_path,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    steps: steps.map((s) => ({
      id: s.id,
      planID: s.plan_id,
      projectID: s.project_id,
      position: s.position,
      title: s.title,
      description: s.description,
      status: (STEP_STATUSES.has(s.status as StepStatus) ? s.status : "pendente") as StepStatus,
      dependsOn: parseList(s.depends_on),
      acceptance: s.acceptance,
      doneWhen: parseCriteria(s.done_when),
      noteIDs: parseList(s.note_ids),
      slotIDs: parseList(s.slot_ids),
      files: parseList(s.files_json),
      modulePaths: parseList(s.module_paths),
      ledgerEventIDs: parseList(s.ledger_event_ids),
      result: s.result_json ? (JSON.parse(s.result_json) as Record<string, unknown>) : null,
      commitSha: s.commit_sha,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    })),
  };
}

export function getPlan(store: Store, projectID: string, planID: string): PlanView | undefined {
  const row = store.get<PlanRow>("SELECT * FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]);
  if (!row) return undefined;
  const steps = store.all<PlanStepRow>("SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY position, created_at", [planID]);
  return view(row, steps);
}

export function listPlans(store: Store, projectID: string, status?: string): PlanView[] {
  const rows = status
    ? store.all<PlanRow>("SELECT * FROM plans WHERE project_id = ? AND status = ? ORDER BY updated_at DESC LIMIT 50", [projectID, status])
    : store.all<PlanRow>("SELECT * FROM plans WHERE project_id = ? ORDER BY updated_at DESC LIMIT 50", [projectID]);
  return rows.map((row) => {
    const steps = store.all<PlanStepRow>("SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY position, created_at", [row.id]);
    return view(row, steps);
  });
}

export function currentPlan(store: Store, projectID: string): PlanView | undefined {
  const row = store.get<PlanRow>(
    "SELECT * FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
    [projectID],
  );
  if (!row) return undefined;
  return getPlan(store, projectID, row.id);
}

export interface PlanStepInput {
  title?: string;
  description?: string;
  status?: StepStatus;
  dependsOn?: string[];
  acceptance?: string;
  doneWhen?: AcceptanceCriterionInput[];
  noteIDs?: string[];
  slotIDs?: string[];
  files?: string[];
  modulePaths?: string[];
  ledgerEventIDs?: string[];
  commitSha?: string | null;
}

export interface CreatePlanInput {
  projectID: string;
  sessionID?: string | null;
  title?: string;
  goal?: string;
  scope?: string;
  acceptance?: string;
  risks?: string | string[];
  steps?: PlanStepInput[];
}

export function createPlan(store: Store, input: CreatePlanInput): PlanView {
  const title = redactTitle(input.title || input.goal, 240);
  const goal = redactText(input.goal || input.title, 4000);
  if (!title || !goal) throw new Error("titulo_ou_objetivo_obrigatorio");
  const id = randomId("plan");
  const ts = now();
  const risks = normalizeRisks(input.risks);
  const projectMap = getProjectMap(store, input.projectID);
  store.run(
    `INSERT INTO plans(id, project_id, session_id, title, goal, scope, acceptance, status, checkpoint, risks,
       map_id, map_version, map_fingerprint, map_commit_sha, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'ativo', '', ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.projectID,
      input.sessionID ?? null,
      title,
      goal,
      redactText(input.scope, 4000),
      redactText(input.acceptance, 4000),
      JSON.stringify(risks),
      projectMap?.id ?? null,
      projectMap?.version ?? null,
      projectMap?.fingerprint ?? null,
      projectMap?.gitCommitSha ?? null,
      ts,
      ts,
    ],
  );
  const steps = Array.isArray(input.steps) ? input.steps : [];
  let firstStepID: string | null = null;
  let position = 0;
  for (const step of steps) {
    const stepTitle = redactTitle(step?.title, 200);
    if (!stepTitle) continue;
    const stepID = randomId("step");
    if (!firstStepID) firstStepID = stepID;
    position++;
    const status: StepStatus = step.status && STEP_STATUSES.has(step.status) ? step.status : "pendente";
    store.run(
      `INSERT INTO plan_steps(id, plan_id, project_id, position, title, description, status, depends_on, acceptance, done_when, note_ids, slot_ids, files_json, module_paths, ledger_event_ids, commit_sha, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        stepID,
        id,
        input.projectID,
        position,
        stepTitle,
        redactText(step.description, 4000),
        status,
        redactText(step.acceptance, 2000),
        JSON.stringify(normalizeCriteria(step.doneWhen)),
        JSON.stringify(normalizeIDs(step.noteIDs)),
        JSON.stringify(normalizeIDs(step.slotIDs)),
        JSON.stringify(normalizeIDs(step.files, 40)),
        JSON.stringify(normalizeIDs(step.modulePaths, 40)),
        JSON.stringify(normalizeIDs(step.ledgerEventIDs, 40)),
        typeof step.commitSha === "string" && step.commitSha.trim() ? step.commitSha.trim().slice(0, 80) : null,
        ts,
        ts,
      ],
    );
  }
  if (firstStepID) {
    store.run("UPDATE plans SET current_step_id = ?, updated_at = ? WHERE id = ?", [firstStepID, ts, id]);
  }
  recordLedgerEvent(store, {
    projectID: input.projectID,
    sessionID: input.sessionID,
    kind: "plan.created",
    entityType: "plan",
    entityID: id,
    payload: { planID: id, title, goal: goal.slice(0, 500), steps: position },
  });
  maybeScheduleSnapshotRefresh(store, input.projectID);
  return getPlan(store, input.projectID, id)!;
}

export interface UpdatePlanInput {
  title?: string;
  goal?: string;
  scope?: string;
  acceptance?: string;
  status?: PlanStatus;
  currentStepID?: string | null;
  checkpoint?: string;
  risks?: string | string[];
}

export function updatePlan(store: Store, projectID: string, planID: string, patch: UpdatePlanInput): PlanView | undefined {
  const row = store.get<PlanRow>("SELECT * FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]);
  if (!row) return undefined;
  const title = patch.title !== undefined ? redactTitle(patch.title, 240) : row.title;
  const goal = patch.goal !== undefined ? redactText(patch.goal, 4000) : row.goal;
  const scope = patch.scope !== undefined ? redactText(patch.scope, 4000) : row.scope;
  const acceptance = patch.acceptance !== undefined ? redactText(patch.acceptance, 4000) : row.acceptance;
  const status = patch.status && PLAN_STATUSES.has(patch.status) ? patch.status : row.status;
  const checkpoint = patch.checkpoint !== undefined ? redactText(patch.checkpoint, 2000) : row.checkpoint;
  const risks = patch.risks !== undefined ? normalizeRisks(patch.risks) : parseList(row.risks);
  const projectMap = getProjectMap(store, projectID);
  let currentStepID = row.current_step_id;
  if (patch.currentStepID !== undefined) {
    if (patch.currentStepID === null) currentStepID = null;
    else {
      const step = store.get<{ id: string }>("SELECT id FROM plan_steps WHERE id = ? AND plan_id = ?", [
        patch.currentStepID,
        planID,
      ]);
      if (step) currentStepID = step.id;
    }
  }
  const ts = now();
  store.run(
    `UPDATE plans SET title = ?, goal = ?, scope = ?, acceptance = ?, status = ?, current_step_id = ?, checkpoint = ?, risks = ?,
       map_id = COALESCE(?, map_id), map_version = COALESCE(?, map_version), map_fingerprint = COALESCE(?, map_fingerprint),
       map_commit_sha = COALESCE(?, map_commit_sha), updated_at = ?
     WHERE id = ? AND project_id = ?`,
    [
      title,
      goal,
      scope,
      acceptance,
      status,
      currentStepID,
      checkpoint,
      JSON.stringify(risks),
      projectMap?.id ?? null,
      projectMap?.version ?? null,
      projectMap?.fingerprint ?? null,
      projectMap?.gitCommitSha ?? null,
      ts,
      planID,
      projectID,
    ],
  );
  recordLedgerEvent(store, {
    projectID,
    sessionID: row.session_id,
    kind: "plan.updated",
    entityType: "plan",
    entityID: planID,
    payload: { planID, fields: Object.keys(patch), status },
  });
  maybeScheduleSnapshotRefresh(store, projectID);
  return getPlan(store, projectID, planID);
}

export function addPlanStep(store: Store, projectID: string, planID: string, input: PlanStepInput): PlanView | undefined {
  const plan = store.get<PlanRow>("SELECT * FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]);
  if (!plan) return undefined;
  const title = redactTitle(input.title, 200);
  if (!title) throw new Error("titulo_etapa_obrigatorio");
  const ts = now();
  const existing = store.all<{ id: string }>("SELECT id FROM plan_steps WHERE plan_id = ?", [planID]);
  const validIDs = new Set(existing.map((s) => s.id));
  const dependsOn = normalizeIDs(input.dependsOn).filter((id) => validIDs.has(id));
  const position = (store.get<{ maxPos: number }>("SELECT COALESCE(MAX(position), 0) AS maxPos FROM plan_steps WHERE plan_id = ?", [planID])?.maxPos ?? 0) + 1;
  const status: StepStatus = input.status && STEP_STATUSES.has(input.status) ? input.status : "pendente";
  const id = randomId("step");
  store.run(
    `INSERT INTO plan_steps(id, plan_id, project_id, position, title, description, status, depends_on, acceptance, done_when, note_ids, slot_ids, files_json, module_paths, ledger_event_ids, commit_sha, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      planID,
      projectID,
      position,
      title,
      redactText(input.description, 4000),
      status,
      JSON.stringify(dependsOn),
      redactText(input.acceptance, 2000),
      JSON.stringify(normalizeCriteria(input.doneWhen)),
      JSON.stringify(normalizeIDs(input.noteIDs)),
      JSON.stringify(normalizeIDs(input.slotIDs)),
      JSON.stringify(normalizeIDs(input.files, 40)),
      JSON.stringify(normalizeIDs(input.modulePaths, 40)),
      JSON.stringify(normalizeIDs(input.ledgerEventIDs, 40)),
      typeof input.commitSha === "string" && input.commitSha.trim() ? input.commitSha.trim().slice(0, 80) : null,
      ts,
      ts,
    ],
  );
  if (!plan.current_step_id) {
    store.run("UPDATE plans SET current_step_id = ?, updated_at = ? WHERE id = ?", [id, ts, planID]);
  } else {
    store.run("UPDATE plans SET updated_at = ? WHERE id = ?", [ts, planID]);
  }
  recordLedgerEvent(store, {
    projectID,
    sessionID: plan.session_id,
    kind: "plan.step.created",
    entityType: "plan",
    entityID: planID,
    payload: { planID, stepID: id, title },
  });
  maybeScheduleSnapshotRefresh(store, projectID);
  return getPlan(store, projectID, planID);
}

export function updatePlanStep(
  store: Store,
  projectID: string,
  planID: string,
  stepID: string,
  patch: PlanStepInput,
): PlanView | undefined {
  const plan = store.get<PlanRow>("SELECT * FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]);
  if (!plan) return undefined;
  const step = store.get<PlanStepRow>("SELECT * FROM plan_steps WHERE id = ? AND plan_id = ?", [stepID, planID]);
  if (!step) return undefined;
  const title = patch.title !== undefined ? redactTitle(patch.title, 200) : step.title;
  const description = patch.description !== undefined ? redactText(patch.description, 4000) : step.description;
  const status = patch.status && STEP_STATUSES.has(patch.status) ? patch.status : step.status;
  const acceptance = patch.acceptance !== undefined ? redactText(patch.acceptance, 2000) : step.acceptance;
  const doneWhen = patch.doneWhen !== undefined ? normalizeCriteria(patch.doneWhen) : parseCriteria(step.done_when);
  const existingSteps = store.all<{ id: string }>("SELECT id FROM plan_steps WHERE plan_id = ?", [planID]);
  const validIDs = new Set(existingSteps.map((s) => s.id));
  const dependsOn =
    patch.dependsOn !== undefined
      ? normalizeIDs(patch.dependsOn).filter((id) => validIDs.has(id) && id !== stepID)
      : parseList(step.depends_on);
  const noteIDs = patch.noteIDs !== undefined ? normalizeIDs(patch.noteIDs) : parseList(step.note_ids);
  const slotIDs = patch.slotIDs !== undefined ? normalizeIDs(patch.slotIDs) : parseList(step.slot_ids);
  const files = patch.files !== undefined ? normalizeIDs(patch.files, 40) : parseList(step.files_json);
  const modulePaths = patch.modulePaths !== undefined ? normalizeIDs(patch.modulePaths, 40) : parseList(step.module_paths);
  const ledgerEventIDs =
    patch.ledgerEventIDs !== undefined ? normalizeIDs(patch.ledgerEventIDs, 40) : parseList(step.ledger_event_ids);
  const commitSha =
    patch.commitSha !== undefined
      ? typeof patch.commitSha === "string" && patch.commitSha.trim()
        ? patch.commitSha.trim().slice(0, 80)
        : null
      : step.commit_sha;
  const ts = now();
  store.run(
    `UPDATE plan_steps SET title = ?, description = ?, status = ?, depends_on = ?, acceptance = ?, done_when = ?, note_ids = ?, slot_ids = ?, files_json = ?, module_paths = ?, ledger_event_ids = ?, commit_sha = ?, updated_at = ?
     WHERE id = ? AND plan_id = ?`,
    [
      title,
      description,
      status,
      JSON.stringify(dependsOn),
      acceptance,
      JSON.stringify(doneWhen),
      JSON.stringify(noteIDs),
      JSON.stringify(slotIDs),
      JSON.stringify(files),
      JSON.stringify(modulePaths),
      JSON.stringify(ledgerEventIDs),
      commitSha,
      ts,
      stepID,
      planID,
    ],
  );
  let currentStepID = plan.current_step_id;
  if (status === "fazendo") {
    currentStepID = stepID;
  } else if (status === "concluida" && currentStepID === stepID) {
    const next = store.get<{ id: string }>(
      "SELECT id FROM plan_steps WHERE plan_id = ? AND id != ? AND status != 'concluida' ORDER BY position, created_at LIMIT 1",
      [planID, stepID],
    );
    currentStepID = next?.id ?? null;
  }
  const latestMap = getProjectMap(store, projectID);
  store.run(
    `UPDATE plans SET current_step_id = ?, updated_at = ?, map_id = COALESCE(?, map_id), map_version = COALESCE(?, map_version),
       map_fingerprint = COALESCE(?, map_fingerprint), map_commit_sha = COALESCE(?, map_commit_sha) WHERE id = ?`,
    [
      currentStepID,
      ts,
      latestMap?.id ?? null,
      latestMap?.version ?? null,
      latestMap?.fingerprint ?? null,
      latestMap?.gitCommitSha ?? null,
      planID,
    ],
  );
  recordLedgerEvent(store, {
    projectID,
    sessionID: plan.session_id,
    kind: "plan.step.updated",
    entityType: "plan",
    entityID: planID,
    payload: { planID, stepID, status, fields: Object.keys(patch) },
  });
  maybeScheduleSnapshotRefresh(store, projectID);
  return getPlan(store, projectID, planID);
}

export function setPlanCheckpoint(
  store: Store,
  projectID: string,
  planID: string,
  checkpoint: string,
  currentStepID?: string | null,
): PlanView | undefined {
  const plan = store.get<PlanRow>("SELECT * FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]);
  if (!plan) return undefined;
  let stepID = plan.current_step_id;
  if (currentStepID !== undefined) {
    if (currentStepID === null) stepID = null;
    else {
      const step = store.get<{ id: string }>("SELECT id FROM plan_steps WHERE id = ? AND plan_id = ?", [currentStepID, planID]);
      if (step) stepID = step.id;
    }
  }
  const clean = redactText(checkpoint, 2000);
  const ts = now();
  const latestMap = getProjectMap(store, projectID);
  store.run(
    `UPDATE plans SET checkpoint = ?, current_step_id = ?, updated_at = ?, map_id = COALESCE(?, map_id),
       map_version = COALESCE(?, map_version), map_fingerprint = COALESCE(?, map_fingerprint), map_commit_sha = COALESCE(?, map_commit_sha)
     WHERE id = ? AND project_id = ?`,
    [
      clean,
      stepID,
      ts,
      latestMap?.id ?? null,
      latestMap?.version ?? null,
      latestMap?.fingerprint ?? null,
      latestMap?.gitCommitSha ?? null,
      planID,
      projectID,
    ],
  );
  recordLedgerEvent(store, {
    projectID,
    sessionID: plan.session_id,
    kind: "plan.checkpoint",
    entityType: "plan",
    entityID: planID,
    payload: { planID, currentStepID: stepID, checkpoint: clean.slice(0, 500) },
  });
  maybeScheduleSnapshotRefresh(store, projectID);
  return getPlan(store, projectID, planID);
}

export interface PlanNextResult {
  plan: PlanView;
  currentStep: PlanStepView | null;
  nextReadyStep: PlanStepView | null;
  readySteps: PlanStepView[];
  blockedSteps: PlanStepView[];
  run?: PlanRunView | null;
  /** Verdadeiro quando a chamada foi um replay idempotente (nenhuma mutação realizada). */
  idempotent?: boolean;
}

export function nextPlanStep(store: Store, projectID: string, planID?: string): PlanNextResult | undefined {
  const plan = planID ? getPlan(store, projectID, planID) : currentPlan(store, projectID);
  if (!plan) return undefined;
  const byID = new Map(plan.steps.map((step) => [step.id, step]));
  const readySteps = plan.steps.filter(
    (step) =>
      step.status === "pendente" &&
      step.dependsOn.every((dep) => byID.get(dep)?.status === "concluida"),
  );
  const current =
    plan.steps.find((step) => step.id === plan.currentStepID) ??
    plan.steps.find((step) => step.status === "fazendo") ??
    readySteps[0] ??
    null;
  return {
    plan,
    currentStep: current,
    nextReadyStep: readySteps[0] ?? null,
    readySteps,
    blockedSteps: plan.steps.filter((step) => step.status === "bloqueada"),
    run: ensurePlanRun(store, projectID, plan.id) ?? null,
  };
}

export interface PlanResultInput {
  sessionID?: string | null;
  status: "completed" | "failed" | "blocked";
  manualConfirmations?: string[];
  appliedStrategyIDs?: string[];
  summary?: string;
  filesChanged?: string[];
  commands?: string[];
  tests?: { command?: string; passed?: boolean; output?: string };
  evidence?: string | string[];
  evidenceSlotIds?: string[];
  commitSha?: string;
  blockers?: string[];
  memorySuggestions?: string[];
  /** Chave de idempotência do reenvio. Opcional: sem ela o comportamento permanece o anterior. */
  idempotencyKey?: string;
  /** Alias aceito para idempotencyKey. */
  resultID?: string;
}

interface PlanResultApplicationRow {
  id: string;
  idempotency_key: string;
  payload_hash: string;
  status: string;
  summary_hash: string;
  attempt_id: string | null;
  session_id: string | null;
  result_json: string;
  response_json: string;
  created_at: number;
}

/** Hash estável do payload relevante; a chave em si é excluída. */
function planResultPayloadHash(input: PlanResultInput): string {
  const canonical = {
    status: input.status,
    sessionID: input.sessionID ?? null,
    summary: input.summary ?? null,
    evidence: input.evidence ?? null,
    evidenceSlotIds: input.evidenceSlotIds ?? [],
    filesChanged: input.filesChanged ?? [],
    commands: input.commands ?? [],
    tests: input.tests ?? null,
    manualConfirmations: input.manualConfirmations ?? [],
    appliedStrategyIDs: input.appliedStrategyIDs ?? [],
    commitSha: input.commitSha ?? null,
    blockers: input.blockers ?? [],
    memorySuggestions: input.memorySuggestions ?? [],
  };
  return sha256(JSON.stringify(canonical));
}

export function recordPlanResult(
  store: Store,
  projectID: string,
  planID: string,
  stepID: string,
  input: PlanResultInput,
): PlanNextResult | undefined {
  const plan = getPlan(store, projectID, planID);
  if (!plan) return undefined;
  const step = plan.steps.find((item) => item.id === stepID);
  if (!step) return undefined;
  const status = input.status;
  if (status !== "completed" && status !== "failed" && status !== "blocked") throw new Error("status_invalido");

  const idemKey = String(input.idempotencyKey ?? input.resultID ?? "").trim();
  const payloadHash = idemKey ? planResultPayloadHash(input) : "";

  const replayResponse = (applied: PlanResultApplicationRow): PlanNextResult => {
    if (applied.payload_hash !== payloadHash) throw new Error("resultado_conflitante");
    let response: PlanNextResult;
    try {
      response = JSON.parse(applied.response_json) as PlanNextResult;
    } catch {
      response = nextPlanStep(store, projectID, planID) ?? ({} as PlanNextResult);
    }
    return { ...response, idempotent: true };
  };

  try {
    // COR-01: pré-checagem, validações, mutações de etapa/plano, evento de ledger, outcome,
    // atribuição e reserva da chave (INSERT) acontecem em uma única transação. Qualquer falha
    // faz rollback completo, sem estado parcial.
    return store.tx(() => {
      // Reenvio com chave: antes de qualquer verificação/mutação, devolve a resposta original
      // ou sinaliza conflito. Sem chave o fluxo permanece idêntico ao anterior.
      if (idemKey) {
        const applied = store.get<PlanResultApplicationRow>(
          "SELECT * FROM plan_result_applications WHERE project_id = ? AND plan_id = ? AND step_id = ? AND idempotency_key = ?",
          [projectID, planID, stepID, idemKey],
        );
        if (applied) return replayResponse(applied);
        // Mesma tentativa já finalizada por outra chave com payload divergente: conflito explícito.
        const latestAttempt = store.get<{ id: string }>(
          "SELECT id FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
          [projectID, planID, stepID],
        );
        if (latestAttempt) {
          const conflicting = store.get<{ id: string }>(
            "SELECT id FROM plan_result_applications WHERE attempt_id = ? AND payload_hash <> ? LIMIT 1",
            [latestAttempt.id, payloadHash],
          );
          if (conflicting) throw new Error("resultado_conflitante");
        }
      }

      if (input.sessionID) {
        const conflict = planLeaseConflict(store, projectID, planID, input.sessionID);
        if (conflict) throw new Error("plano_em_uso_por_outra_sessao");
        const latestAttempt = store.get<{ session_id: string | null }>(
          "SELECT session_id FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
          [projectID, planID, stepID],
        );
        if (latestAttempt?.session_id && latestAttempt.session_id !== input.sessionID) {
          throw new Error("tentativa_pertence_a_outra_sessao");
        }
      }
      const evidenceList = Array.isArray(input.evidence) ? input.evidence : input.evidence ? [input.evidence] : [];
      let verifiedBy: string[] = [];
      let criteriaResults: unknown[] = [];
      if (status === "completed") {
        if (step.doneWhen.length > 0) {
          const verification = verifyStepAcceptance(store, projectID, stepID, {
            tests: input.tests,
            evidence: input.evidence,
            evidenceSlotIds: input.evidenceSlotIds,
            commitSha: input.commitSha,
            manualConfirmations: input.manualConfirmations,
          });
          criteriaResults = verification.results;
          if (!verification.ok) {
            throw new Error(`criterios_de_aceite_nao_atendidos:${verification.missing.join(",")}`);
          }
          verifiedBy = verification.verifiedBy;
        } else {
          const verification = verifyPlanCompletionEvidence(store, projectID, stepID, {
            tests: input.tests,
            evidence: input.evidence,
            evidenceSlotIds: input.evidenceSlotIds,
            commitSha: input.commitSha,
          });
          if (!verification.ok) throw new Error(verification.error);
          verifiedBy = verification.verifiedBy;
        }
      }
      const result = {
        status,
        verifiedBy,
        criteria: criteriaResults,
        summary: redactText(input.summary, 2000),
        filesChanged: normalizeIDs(input.filesChanged, 80),
        commands: Array.isArray(input.commands) ? input.commands.filter((cmd): cmd is string => typeof cmd === "string").map((cmd) => cmd.slice(0, 500)).slice(0, 40) : [],
        tests: input.tests ? { command: redactText(input.tests.command, 500), passed: input.tests.passed === true, output: redactText(input.tests.output, 2000) } : null,
        evidence: evidenceList.slice(0, 20).map((item) => redactText(item, 1000)),
        evidenceSlotIds: normalizeIDs(input.evidenceSlotIds, 40),
        commitSha: typeof input.commitSha === "string" && input.commitSha.trim() ? input.commitSha.trim().slice(0, 80) : null,
        blockers: Array.isArray(input.blockers) ? input.blockers.filter((b): b is string => typeof b === "string").map((b) => redactText(b, 500)).slice(0, 20) : [],
        memorySuggestions: Array.isArray(input.memorySuggestions) ? input.memorySuggestions.filter((b): b is string => typeof b === "string").map((b) => redactText(b, 500)).slice(0, 20) : [],
      };
      const mappedStatus = status === "completed" ? "concluida" : status === "blocked" ? "bloqueada" : "pendente";
      updatePlanStep(store, projectID, planID, stepID, {
        status: mappedStatus,
        files: [...new Set([...step.files, ...(input.filesChanged ?? [])])],
        slotIDs: [...new Set([...step.slotIDs, ...(input.evidenceSlotIds ?? [])])],
        commitSha: input.commitSha ?? step.commitSha,
      });
      const ts = now();
      store.run("UPDATE plan_steps SET result_json = ?, updated_at = ? WHERE id = ? AND plan_id = ?", [
        JSON.stringify(result),
        ts,
        stepID,
        planID,
      ]);
      recordLedgerEvent(store, {
        projectID,
        sessionID: input.sessionID ?? plan.sessionID,
        kind: "plan.step.result",
        entityType: "plan",
        entityID: planID,
        payload: { planID, stepID, status, summary: result.summary, evidenceSlotIds: result.evidenceSlotIds, verifiedBy },
      });
      if (status === "completed") {
        const remaining =
          store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_steps WHERE plan_id = ? AND status != 'concluida'", [planID])?.n ?? 0;
        if (remaining === 0) {
          store.run("UPDATE plans SET status = 'concluido', current_step_id = NULL, updated_at = ? WHERE id = ? AND project_id = ?", [
            ts,
            planID,
            projectID,
          ]);
          recordLedgerEvent(store, {
            projectID,
            sessionID: input.sessionID ?? plan.sessionID,
            kind: "plan.completed",
            entityType: "plan",
            entityID: planID,
            payload: { planID, steps: plan.steps.length },
          });
        }
      }
      recordRunOutcome(store, projectID, planID, stepID, {
        sessionID: input.sessionID ?? null,
        outcome: status,
        summary: result.summary,
        result,
      });
      try {
        const finalizedAttempt = store.get<{ id: string }>(
          "SELECT id FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY rowid DESC LIMIT 1",
          [projectID, planID, stepID],
        );
        const attributionAttemptID = finalizedAttempt?.id ?? "";
        attributeStepOutcome(store, {
          projectID,
          planID,
          stepID,
          attemptID: attributionAttemptID || null,
          outcome: status,
          sessionID: input.sessionID ?? plan.sessionID ?? null,
          strategyIDs: Array.isArray(input.appliedStrategyIDs) ? input.appliedStrategyIDs : [],
          dedupeKey: idemKey || `${planID}:${stepID}:${attributionAttemptID}:${status}`,
        });
      } catch {
        // atribuição é evidência de correlação complementar; não deve impedir o registro do resultado
      }
      const next = nextPlanStep(store, projectID, planID);
      if (idemKey) {
        // Identifica a tentativa recém-finalizada para detectar reenvio divergente na mesma tentativa.
        const finalizedAttempt = store.get<{ id: string }>(
          "SELECT id FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? AND status IN ('completed','failed','blocked') ORDER BY finished_at DESC, rowid DESC LIMIT 1",
          [projectID, planID, stepID],
        );
        store.run(
          `INSERT INTO plan_result_applications(
             id, project_id, plan_id, step_id, idempotency_key, payload_hash, status, summary_hash,
             attempt_id, session_id, result_json, response_json, created_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomId("pra"),
            projectID,
            planID,
            stepID,
            idemKey,
            payloadHash,
            status,
            sha256(result.summary ?? ""),
            finalizedAttempt?.id ?? null,
            input.sessionID ?? plan.sessionID ?? null,
            JSON.stringify(result),
            JSON.stringify(next ?? {}),
            now(),
          ],
        );
      }
      maybeScheduleSnapshotRefresh(store, projectID);
      return next;
    });
  } catch (error) {
    // Corrida/conflito UNIQUE: rollback já ocorreu; relê a aplicação vencedora e responde
    // replay idempotente (hash igual) ou conflito explícito (hash divergente).
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string } | null)?.code ?? "";
    const uniqueConflict = /plan_result_applications/i.test(message) || /UNIQUE constraint failed/i.test(message) || /SQLITE_CONSTRAINT/i.test(code);
    if (idemKey && uniqueConflict) {
      const applied = store.get<PlanResultApplicationRow>(
        "SELECT * FROM plan_result_applications WHERE project_id = ? AND plan_id = ? AND step_id = ? AND idempotency_key = ?",
        [projectID, planID, stepID, idemKey],
      );
      if (applied) return replayResponse(applied);
    }
    throw error;
  }
}

export function renderPlanMarkdown(plan: PlanView): string {
  const ts = (value: number) => new Date(value).toISOString();
  const current = plan.steps.find((step) => step.id === plan.currentStepID);
  const next = plan.steps.find((step) => step.status !== "concluida" && step.id !== plan.currentStepID);
  const lines: string[] = [];
  lines.push(`# Plano: ${plan.title}`, "");
  lines.push(`- **ID:** ${plan.id}`);
  lines.push(`- **Projeto:** ${plan.projectID}`);
  lines.push(`- **Status:** ${plan.status}`);
  lines.push(`- **Criado em:** ${ts(plan.createdAt)}`);
  lines.push(`- **Atualizado em:** ${ts(plan.updatedAt)}`);
  lines.push(
    `- **Mapa:** ${plan.mapID ? `${plan.mapID} v${plan.mapVersion ?? "?"} (${plan.mapFingerprint ? plan.mapFingerprint.slice(0, 10) : "sem fingerprint"})` : "(nenhum)"}`,
  );
  lines.push(`- **Commit do mapa no ledger:** ${plan.mapCommitSha ?? "(pendente)"}`);
  lines.push("", "## Objetivo", "", plan.goal || "(não informado)");
  lines.push("", "## Escopo", "", plan.scope || "(não informado)");
  lines.push("", "## Critérios de aceite", "", plan.acceptance || "(não informado)");
  lines.push("", "## Checkpoint atual", "", plan.checkpoint || "(vazio)");
  lines.push("", `- **Etapa atual:** ${current ? `${current.title} (${current.status})` : "(nenhuma)"}`);
  lines.push(`- **Próxima etapa:** ${next ? `${next.title} (${next.status})` : "(nenhuma)"}`);
  lines.push("", "## Etapas", "");
  if (plan.steps.length === 0) lines.push("(nenhuma etapa cadastrada)", "");
  for (const step of plan.steps) {
    lines.push(`### ${step.position}. [${step.status}] ${step.title}`, "");
    lines.push(`- **ID:** ${step.id}`);
    if (step.description) lines.push(`- **Descrição:** ${step.description}`);
    lines.push(`- **Depende de:** ${step.dependsOn.length ? step.dependsOn.join(", ") : "(nada)"}`);
    lines.push(`- **Critério de aceite:** ${step.acceptance || "(não informado)"}`);
    const pointers: string[] = [];
    if (step.noteIDs.length) pointers.push(`notas: ${step.noteIDs.join(", ")}`);
    if (step.slotIDs.length) pointers.push(`turnos: ${step.slotIDs.join(", ")}`);
    if (step.files.length) pointers.push(`arquivos: ${step.files.join(", ")}`);
    if (step.modulePaths.length) pointers.push(`módulos: ${step.modulePaths.join(", ")}`);
    if (step.ledgerEventIDs.length) pointers.push(`eventos: ${step.ledgerEventIDs.join(", ")}`);
    if (step.commitSha) pointers.push(`commit: ${step.commitSha}`);
    lines.push(`- **Ponteiros:** ${pointers.length ? pointers.join(" | ") : "(nenhum)"}`);
    if (step.result) lines.push(`- **Resultado do builder:** ${JSON.stringify(step.result).slice(0, 600)}`);
    lines.push("");
  }
  lines.push("## Riscos e rollback", "");
  if (plan.risks.length === 0) lines.push("(nenhum)");
  else for (const risk of plan.risks) lines.push(`- ${risk}`);
  lines.push("");
  return lines.join("\n");
}

export function renderPlanJson(plan: PlanView): Record<string, unknown> {
  return {
    planId: plan.id,
    projectId: plan.projectID,
    sessionId: plan.sessionID,
    title: plan.title,
    status: plan.status,
    goal: plan.goal,
    scope: plan.scope,
    acceptance: plan.acceptance,
    checkpoint: plan.checkpoint,
    currentStepId: plan.currentStepID,
    risks: plan.risks,
    map: {
      id: plan.mapID,
      version: plan.mapVersion,
      fingerprint: plan.mapFingerprint,
      commitSha: plan.mapCommitSha,
    },
    pointers: {
      gitCommitSha: plan.gitCommitSha,
      gitPath: plan.gitPath,
    },
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    steps: plan.steps.map((step) => ({
      id: step.id,
      position: step.position,
      title: step.title,
      description: step.description,
      status: step.status,
      dependsOn: step.dependsOn,
      acceptance: step.acceptance,
      doneWhen: step.doneWhen,
      pointers: {
        noteIds: step.noteIDs,
        slotIds: step.slotIDs,
        files: step.files,
        modulePaths: step.modulePaths,
        ledgerEventIds: step.ledgerEventIDs,
        commitSha: step.commitSha,
      },
      result: step.result,
      createdAt: step.createdAt,
      updatedAt: step.updatedAt,
    })),
  };
}

export function renderPlanInjection(plan: PlanView, maxChars?: number): string {
  const current = plan.steps.find((step) => step.id === plan.currentStepID) ?? plan.steps.find((step) => step.status === "fazendo") ?? plan.steps.find((step) => step.status !== "concluida");
  const next = plan.steps.find((step) => step.status !== "concluida" && step.id !== current?.id);
  const entries: Array<{ prefix: string; value: string; essential: boolean }> = [];
  entries.push({ prefix: "", value: `${plan.title} (${plan.status})`, essential: true });
  if (plan.goal) entries.push({ prefix: "Objetivo: ", value: plan.goal.slice(0, 400), essential: true });
  if (current) {
    entries.push({ prefix: "Etapa atual: ", value: `[${current.status}] ${current.title} (${current.id})`, essential: true });
    if (current.acceptance) entries.push({ prefix: "Aceite da etapa: ", value: current.acceptance.slice(0, 240), essential: true });
    if (current.doneWhen.length) {
      entries.push({
        prefix: "Critérios: ",
        value: current.doneWhen.map((c) => `${c.kind}:${c.description}`).join(" | ").slice(0, 300),
        essential: true,
      });
    }
    const pointers: string[] = [];
    if (current.noteIDs.length) pointers.push(`notas: ${current.noteIDs.join(", ")}`);
    if (current.files.length) pointers.push(`arquivos: ${current.files.join(", ")}`);
    if (current.modulePaths.length) pointers.push(`módulos: ${current.modulePaths.join(", ")}`);
    if (current.ledgerEventIDs.length) pointers.push(`eventos: ${current.ledgerEventIDs.join(", ")}`);
    if (current.commitSha) pointers.push(`commit: ${current.commitSha}`);
    if (pointers.length) entries.push({ prefix: "Ponteiros da etapa: ", value: pointers.join(" | "), essential: false });
  }
  if (plan.checkpoint) entries.push({ prefix: "Checkpoint: ", value: plan.checkpoint.slice(0, 500), essential: true });
  if (next) entries.push({ prefix: "Próxima etapa: ", value: `[${next.status}] ${next.title}`, essential: true });
  if (plan.mapID) entries.push({ prefix: "Mapa do plano: ", value: `${plan.mapID} v${plan.mapVersion ?? "?"}`, essential: false });
  const render = (list: typeof entries): string => list.map((entry) => `${entry.prefix}${entry.value}`).join("\n");
  const text = render(entries);
  if (maxChars === undefined || text.length <= maxChars) return text;
  const essential = entries.filter((entry) => entry.essential);
  if (render(essential).length <= maxChars) return render(essential);
  // Even the essential lines do not fit: shorten the longest values while keeping every essential label.
  const compact = essential.map((entry) => ({ ...entry }));
  const fixed = compact.reduce((total, entry) => total + entry.prefix.length, 0) + Math.max(0, compact.length - 1);
  const valueBudget = maxChars - fixed;
  if (valueBudget < compact.length) {
    return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  }
  const totalValues = (): number => compact.reduce((total, entry) => total + entry.value.length, 0);
  while (totalValues() > valueBudget) {
    let target = -1;
    let longest = 1;
    for (let i = 0; i < compact.length; i++) {
      if (compact[i]!.value.length > longest) {
        longest = compact[i]!.value.length;
        target = i;
      }
    }
    if (target < 0) break;
    const excess = totalValues() - valueBudget;
    const second = Math.max(1, ...compact.filter((_, i) => i !== target).map((entry) => entry.value.length));
    const room = Math.max(1, longest - second);
    const cut = Math.max(1, Math.min(excess, room));
    const nextLength = Math.max(1, longest - cut);
    const value = compact[target]!.value;
    compact[target]!.value = nextLength <= 1 ? "…" : `${value.slice(0, Math.max(0, nextLength - 1)).trimEnd()}…`;
  }
  const compactText = render(compact);
  return compactText.length > maxChars ? `${compactText.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…` : compactText;
}

export function restorePlanSnapshot(
  store: Store,
  projectID: string,
  snapshot: Record<string, unknown>,
  expectedPlanID?: string,
): PlanView | undefined {
  const planID = typeof snapshot.planId === "string" ? snapshot.planId : "";
  if (!planID) return undefined;
  // COR-09: valida entityID (quando informado pelo chamador) e impede sobrescrita cross-project.
  if (expectedPlanID !== undefined && planID !== expectedPlanID) return undefined;
  const existingPlan = store.get<{ project_id: string }>("SELECT project_id FROM plans WHERE id = ?", [planID]);
  if (existingPlan && existingPlan.project_id !== projectID) return undefined;
  const ts = now();
  const pointers = (snapshot.pointers && typeof snapshot.pointers === "object" ? snapshot.pointers : {}) as Record<string, unknown>;
  const map = (snapshot.map && typeof snapshot.map === "object" ? snapshot.map : {}) as Record<string, unknown>;
  const status = typeof snapshot.status === "string" && PLAN_STATUSES.has(snapshot.status as PlanStatus) ? snapshot.status : "ativo";
  const rawSteps = Array.isArray(snapshot.steps) ? (snapshot.steps as Array<Record<string, unknown>>) : [];
  const createdAt = typeof snapshot.createdAt === "number" ? snapshot.createdAt : ts;
  const updatedAt = ts;
  store.tx(() => {
    store.run(
      `INSERT INTO plans(id, project_id, session_id, title, goal, scope, acceptance, status, current_step_id, checkpoint, risks,
         map_id, map_version, map_fingerprint, map_commit_sha, git_commit_sha, git_path, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, session_id = excluded.session_id, title = excluded.title,
         goal = excluded.goal, scope = excluded.scope, acceptance = excluded.acceptance, status = excluded.status,
         current_step_id = excluded.current_step_id, checkpoint = excluded.checkpoint, risks = excluded.risks,
         map_id = excluded.map_id, map_version = excluded.map_version, map_fingerprint = excluded.map_fingerprint,
         map_commit_sha = excluded.map_commit_sha, git_commit_sha = excluded.git_commit_sha, git_path = excluded.git_path,
         created_at = excluded.created_at, updated_at = excluded.updated_at`,
      [
        planID,
        projectID,
        typeof snapshot.sessionId === "string" ? snapshot.sessionId : null,
        redactTitle(snapshot.title, 240) || "Plano restaurado",
        redactText(snapshot.goal, 4000),
        redactText(snapshot.scope, 4000),
        redactText(snapshot.acceptance, 4000),
        status,
        typeof snapshot.currentStepId === "string" ? snapshot.currentStepId : null,
        redactText(snapshot.checkpoint, 2000),
        JSON.stringify(normalizeRisks(snapshot.risks as string | string[] | undefined)),
        typeof map.id === "string" ? map.id : null,
        typeof map.version === "number" ? map.version : null,
        typeof map.fingerprint === "string" ? map.fingerprint : null,
        typeof map.commitSha === "string" ? map.commitSha : null,
        typeof pointers.gitCommitSha === "string" ? pointers.gitCommitSha : null,
        typeof pointers.gitPath === "string" ? pointers.gitPath : null,
        createdAt,
        updatedAt,
      ],
    );
    store.run("DELETE FROM plan_steps WHERE plan_id = ?", [planID]);
    let position = 0;
    for (const raw of rawSteps) {
      if (!raw || typeof raw !== "object") continue;
      const stepStatus =
        typeof raw.status === "string" && STEP_STATUSES.has(raw.status as StepStatus) ? raw.status : "pendente";
      const stepPointers = (raw.pointers && typeof raw.pointers === "object" ? raw.pointers : {}) as Record<string, unknown>;
      const stepID = typeof raw.id === "string" && raw.id ? raw.id : randomId("step");
      position++;
      store.run(
        `INSERT INTO plan_steps(id, plan_id, project_id, position, title, description, status, depends_on, acceptance, done_when,
           note_ids, slot_ids, files_json, module_paths, ledger_event_ids, commit_sha, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          stepID,
          planID,
          projectID,
          typeof raw.position === "number" ? raw.position : position,
          redactTitle(raw.title, 200) || `Etapa ${position}`,
          redactText(raw.description, 4000),
          stepStatus,
          JSON.stringify(normalizeIDs(raw.dependsOn)),
          redactText(raw.acceptance, 2000),
          JSON.stringify(normalizeCriteria(raw.doneWhen ?? raw.done_when)),
          JSON.stringify(normalizeIDs(stepPointers.noteIds)),
          JSON.stringify(normalizeIDs(stepPointers.slotIds)),
          JSON.stringify(normalizeIDs(stepPointers.files, 40)),
          JSON.stringify(normalizeIDs(stepPointers.modulePaths, 40)),
          JSON.stringify(normalizeIDs(stepPointers.ledgerEventIds, 40)),
          typeof stepPointers.commitSha === "string" ? stepPointers.commitSha : null,
          typeof raw.createdAt === "number" ? raw.createdAt : ts,
          ts,
        ],
      );
    }
  });
  recordLedgerEvent(store, {
    projectID,
    kind: "plan.restored",
    entityType: "plan",
    entityID: planID,
    payload: { planID, restoredFrom: typeof pointers.gitCommitSha === "string" ? pointers.gitCommitSha : null },
  });
  maybeScheduleSnapshotRefresh(store, projectID);
  return getPlan(store, projectID, planID);
}
