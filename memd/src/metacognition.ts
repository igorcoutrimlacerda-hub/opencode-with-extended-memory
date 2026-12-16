import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { defaultConfig, type Config } from "./config.ts";
import type { ProjectRow, Store } from "./db.ts";
import { currentPlan } from "./core/plans.ts";
import { specializationCandidates } from "./core/specializations.ts";
import { auxUsageToday } from "./llm.ts";
import { listMemoryOutcomes, listMemoryUtility, type MemoryUtilityView } from "./core/outcomes.ts";
import { listStrategies } from "./core/strategies.ts";
import { getAttentionCalibration } from "./core/attention.ts";
import { clip, estimateTokens, gitInfo, now, sha1 } from "./util.ts";

export type MetacognitionSeverity = "high" | "warn" | "info";

export interface MetacognitionRecommendation {
  id: string;
  severity: MetacognitionSeverity;
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
  suggestedAction?: string;
}

export interface MetacognitionReport {
  projectID: string;
  generatedAt: number;
  periodDays: number;
  hash: string;
  signals: {
    plans: Record<string, unknown>;
    attempts: Record<string, unknown>;
    tools: Record<string, unknown>;
    models: Record<string, unknown>;
    rag: Record<string, unknown>;
    memory: Record<string, unknown>;
    tasks: Record<string, unknown>;
    errors: Record<string, unknown>;
    learning: Record<string, unknown>;
    attention: Record<string, unknown>;
  };
  recommendations: MetacognitionRecommendation[];
}

function gitDirty(dir: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  try {
    const out = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=normal"], {
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function evidenceCommand(inputJson: string): string {
  try {
    const parsed = JSON.parse(inputJson) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (typeof record.command === "string") return record.command;
      if (typeof record.cmd === "string") return record.cmd;
    }
  } catch {
    // ignore
  }
  return "";
}

const TEST_COMMAND_RE = /(bun test|npm test|pnpm test|yarn test|pytest|jest|vitest|cargo test|go test|typecheck|tsc\b)/i;

function buildPlans(store: Store, projectID: string): Record<string, unknown> {
  const planCounts = { total: 0, ativo: 0, concluido: 0, abandonado: 0 };
  for (const row of store.all<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM plans WHERE project_id = ? GROUP BY status",
    [projectID],
  )) {
    planCounts.total += row.n;
    if (row.status in planCounts) (planCounts as Record<string, number>)[row.status] = row.n;
  }
  const steps = { total: 0, pendente: 0, fazendo: 0, bloqueada: 0, concluida: 0 };
  for (const row of store.all<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM plan_steps WHERE project_id = ? GROUP BY status",
    [projectID],
  )) {
    steps.total += row.n;
    if (row.status in steps) (steps as Record<string, number>)[row.status] = row.n;
  }
  const runs = { total: 0, planning: 0, executing: 0, blocked: 0, completed: 0, noProgressMax: 0 };
  for (const row of store.all<{ state: string; n: number }>(
    "SELECT state, COUNT(*) AS n FROM plan_runs WHERE project_id = ? GROUP BY state",
    [projectID],
  )) {
    runs.total += row.n;
    if (row.state in runs) (runs as Record<string, number>)[row.state] = row.n;
  }
  runs.noProgressMax =
    store.get<{ max: number | null }>("SELECT MAX(no_progress_cycles) AS max FROM plan_runs WHERE project_id = ?", [projectID])
      ?.max ?? 0;
  const active = currentPlan(store, projectID);
  return {
    counts: planCounts,
    steps,
    runs,
    activePlan: active ? { id: active.id, title: active.title, status: active.status } : null,
  };
}

function buildAttempts(store: Store, projectID: string): Record<string, unknown> {
  const coverage = store.get<{ total: number; distinctSteps: number; completed: number; failed: number; blocked: number; started: number; maxAttempt: number | null }>(
    `SELECT COUNT(*) AS total, COUNT(DISTINCT plan_id || ':' || step_id) AS distinctSteps,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
            SUM(CASE WHEN status = 'started' THEN 1 ELSE 0 END) AS started,
            MAX(attempt) AS maxAttempt
       FROM plan_step_attempts WHERE project_id = ?`,
    [projectID],
  ) ?? { total: 0, distinctSteps: 0, completed: 0, failed: 0, blocked: 0, started: 0, maxAttempt: 0 };
  const failedByStep = store.all<{ plan_id: string; step_id: string; failed: number }>(
    "SELECT plan_id, step_id, COUNT(*) AS failed FROM plan_step_attempts WHERE project_id = ? AND status = 'failed' GROUP BY plan_id, step_id",
    [projectID],
  );
  const stepsWithFailure = failedByStep.length;
  const stepsAtLimit = failedByStep.filter((row) => row.failed >= 3).length;
  const finished = coverage.completed + coverage.failed + coverage.blocked;
  return {
    total: coverage.total,
    completed: coverage.completed,
    failed: coverage.failed,
    blocked: coverage.blocked,
    started: coverage.started,
    distinctSteps: coverage.distinctSteps,
    avgPerStep: coverage.distinctSteps > 0 ? Number((coverage.total / coverage.distinctSteps).toFixed(2)) : 0,
    maxAttempt: coverage.maxAttempt ?? 0,
    successRate: finished > 0 ? Number((coverage.completed / finished).toFixed(3)) : 0,
    failureRate: finished > 0 ? Number((coverage.failed / finished).toFixed(3)) : 0,
    stepsWithFailure,
    stepsAtLimit,
  };
}

function buildTools(
  store: Store,
  project: ProjectRow,
  sinceTs: number,
): Record<string, unknown> {
  const rows = store.all<{ tool: string; status: string; input_json: string; commit_sha: string; created_at: number }>(
    "SELECT tool, status, input_json, commit_sha, created_at FROM tool_evidence WHERE project_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1000",
    [project.id, sinceTs],
  );
  const errors = rows.filter((row) => row.status === "error").length;
  const byTool = new Map<string, number>();
  for (const row of rows) byTool.set(row.tool, (byTool.get(row.tool) ?? 0) + 1);
  const execution = rows.filter((row) => /(bash|shell|run|test|exec|terminal|command)/i.test(row.tool));
  const testRows = execution.filter((row) => TEST_COMMAND_RE.test(evidenceCommand(row.input_json)));
  const failedTests = testRows.filter((row) => row.status === "error").length;
  const lastTest = testRows[0];
  const info = gitInfo(project.directory);
  const dirty = gitDirty(project.directory);
  let testStatus = "unknown";
  if (lastTest) {
    const raw = lastTest.status === "completed" ? "passed" : lastTest.status === "error" ? "failed" : "unknown";
    if (raw === "passed" || raw === "failed") {
      if (dirty) testStatus = "stale";
      else if (info.commit && lastTest.commit_sha && lastTest.commit_sha !== info.commit) testStatus = "stale";
      else if (info.commit && !lastTest.commit_sha) testStatus = "unverified";
      else testStatus = raw;
    }
  }
  return {
    total: rows.length,
    completed: rows.filter((row) => row.status === "completed").length,
    errors,
    errorRate: rows.length > 0 ? Number((errors / rows.length).toFixed(3)) : 0,
    testRuns: testRows.length,
    failedTests,
    testStatus,
    lastTest: lastTest
      ? {
          command: clip(evidenceCommand(lastTest.input_json), 140),
          status: testStatus,
          rawStatus: lastTest.status,
          commit: lastTest.commit_sha,
          at: lastTest.created_at,
        }
      : null,
    byTool: [...byTool.entries()]
      .map(([tool, calls]) => ({ tool, calls }))
      .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
      .slice(0, 5),
    source: { branch: info.branch, commit: info.commit, dirty },
  };
}

function buildModels(store: Store, projectID: string, sinceTs: number, config?: Config, ts = now()): Record<string, unknown> {
  const row = store.get<{
    calls: number;
    primaryCalls: number;
    auxCalls: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheRead: number;
    cacheWrite: number;
    costUsd: number;
    avgLatency: number | null;
  }>(
    `SELECT COUNT(*) AS calls,
            SUM(CASE WHEN kind = 'primary' THEN 1 ELSE 0 END) AS primaryCalls,
            SUM(CASE WHEN kind = 'aux' THEN 1 ELSE 0 END) AS auxCalls,
            COALESCE(SUM(input_tokens), 0) AS inputTokens,
            COALESCE(SUM(output_tokens), 0) AS outputTokens,
            COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
            COALESCE(SUM(cache_read), 0) AS cacheRead,
            COALESCE(SUM(cache_write), 0) AS cacheWrite,
            COALESCE(SUM(cost_usd), 0) AS costUsd,
            AVG(latency_ms) AS avgLatency
       FROM model_calls WHERE project_id = ? AND ts >= ?`,
    [projectID, sinceTs],
  ) ?? {
    calls: 0,
    primaryCalls: 0,
    auxCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    avgLatency: null,
  };
  const bySource = store.all<{ source: string; calls: number; inputTokens: number; outputTokens: number }>(
    `SELECT source, COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM model_calls WHERE project_id = ? AND ts >= ? GROUP BY source ORDER BY calls DESC, source LIMIT 6`,
    [projectID, sinceTs],
  );
  const totalInput = row.inputTokens + row.cacheRead;
  const usage = config?.llm ? auxUsageToday(store, config, ts) : null;
  return {
    calls: row.calls,
    primaryCalls: row.primaryCalls,
    auxCalls: row.auxCalls,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    cacheHitRate: totalInput > 0 ? Number((row.cacheRead / totalInput).toFixed(3)) : 0,
    costUsd: Number(row.costUsd.toFixed(6)),
    avgLatencyMs: row.avgLatency !== null ? Math.round(row.avgLatency) : null,
    bySource,
    auxBudget: usage
      ? {
          tokens: usage.tokens,
          tokenLimit: usage.tokenLimit,
          calls: usage.calls,
          callLimit: usage.callLimit,
          exceeded: usage.exceeded,
          tokenRatio: usage.tokenLimit > 0 ? Number((usage.tokens / usage.tokenLimit).toFixed(3)) : 0,
          callRatio: usage.callLimit > 0 ? Number((usage.calls / usage.callLimit).toFixed(3)) : 0,
        }
      : null,
  };
}

function buildRag(store: Store, projectID: string, sinceTs: number): Record<string, unknown> {
  const channels = store.all<{ channel: string; calls: number; selected_items: number; tokens_total: number; last_used_at: number | null }>(
    "SELECT channel, calls, selected_items, tokens_total, last_used_at FROM rag_channel_stats WHERE project_id = ? ORDER BY calls DESC, channel",
    [projectID],
  );
  const feedback = store.all<{ channel: string; total: number; useful: number }>(
    "SELECT channel, COUNT(*) AS total, COALESCE(SUM(useful), 0) AS useful FROM rag_feedback WHERE project_id = ? AND created_at >= ? GROUP BY channel ORDER BY channel",
    [projectID, sinceTs],
  );
  const byChannel = feedback.map((row) => ({
    channel: row.channel,
    total: row.total,
    useful: row.useful,
    usefulRate: row.total > 0 ? Number((row.useful / row.total).toFixed(3)) : 0,
  }));
  const feedbackTotal = feedback.reduce((sum, row) => sum + row.total, 0);
  const feedbackUseful = feedback.reduce((sum, row) => sum + row.useful, 0);
  const lowUsefulChannels = byChannel.filter((item) => item.total >= 3 && item.usefulRate < 0.5);
  return {
    channels: channels.map((row) => ({
      channel: row.channel,
      calls: row.calls,
      selectedItems: row.selected_items,
      tokensTotal: row.tokens_total,
      lastUsedAt: row.last_used_at,
    })),
    feedback: {
      total: feedbackTotal,
      useful: feedbackUseful,
      usefulRate: feedbackTotal > 0 ? Number((feedbackUseful / feedbackTotal).toFixed(3)) : 0,
      byChannel,
      lowUsefulChannels: lowUsefulChannels.map((item) => item.channel),
    },
  };
}

function buildMemory(store: Store, projectID: string, ts: number): Record<string, unknown> {
  const notes = store.get<{ total: number; confirmed: number; hypotheses: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'confirmada' THEN 1 ELSE 0 END) AS confirmed,
            SUM(CASE WHEN status = 'hipotese' THEN 1 ELSE 0 END) AS hypotheses
       FROM notes WHERE project_id = ? AND valid = 1`,
    [projectID],
  ) ?? { total: 0, confirmed: 0, hypotheses: 0 };
  const episodes = store.get<{ total: number; consolidated: number; open: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN state = 'consolidado' THEN 1 ELSE 0 END) AS consolidated,
            SUM(CASE WHEN state != 'consolidado' THEN 1 ELSE 0 END) AS open
       FROM episodes WHERE project_id = ?`,
    [projectID],
  ) ?? { total: 0, consolidated: 0, open: 0 };
  const checklist = { ativa: 0, candidata: 0, aposentada: 0 };
  for (const row of store.all<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM checklist WHERE project_id = ? GROUP BY status",
    [projectID],
  )) {
    if (row.status in checklist) (checklist as Record<string, number>)[row.status] = row.n;
  }
  const specializationsCount =
    store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM agent_specializations s JOIN notes n ON n.id = s.note_id WHERE n.project_id = ? AND n.valid = 1",
      [projectID],
    )?.n ?? 0;
  const candidates = specializationCandidates(store, { projectID, eligibleOnly: true, limit: 100 });
  const eligibleCandidates = "candidates" in candidates ? candidates.candidates.length : 0;
  void ts;
  return {
    notes,
    episodes,
    checklist,
    specializations: specializationsCount,
    specializationCandidatesEligible: eligibleCandidates,
  };
}

function buildTasks(store: Store, projectID: string): Record<string, unknown> {
  const counts = { aberta: 0, concluida: 0, descartada: 0 };
  for (const row of store.all<{ state: string; n: number }>(
    "SELECT state, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY state",
    [projectID],
  )) {
    if (row.state in counts) (counts as Record<string, number>)[row.state] = row.n;
  }
  const oldest = store.get<{ created_at: number | null }>(
    "SELECT MIN(created_at) AS created_at FROM tasks WHERE project_id = ? AND state = 'aberta'",
    [projectID],
  )?.created_at;
  return {
    counts,
    oldestOpenAt: oldest ?? null,
  };
}

function buildErrors(store: Store, projectID: string, sinceTs: number): Record<string, unknown> {
  const rows = store.all<{ errors_json: string; ts: number }>(
    "SELECT errors_json, ts FROM slots WHERE project_id = ? AND ts >= ? AND errors_json != '[]' ORDER BY ts DESC LIMIT 200",
    [projectID, sinceTs],
  );
  const counts = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.errors_json) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (typeof item !== "string" || !item.trim()) continue;
        total++;
        const key = clip(item.trim().replace(/\s+/g, " "), 160);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    } catch {
      // ignore malformed
    }
  }
  const recurring = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([error, count]) => ({ error, count }))
    .sort((a, b) => b.count - a.count || a.error.localeCompare(b.error))
    .slice(0, 5);
  return { total, distinct: counts.size, recurring };
}

function buildLearning(store: Store, projectID: string, sinceTs: number): Record<string, unknown> {
  const outcomes = listMemoryOutcomes(store, projectID, 200).filter(
    (item) => Number(item.createdAt ?? 0) >= sinceTs,
  );
  const completed = outcomes.filter((item) => item.outcome === "completed").length;
  const failed = outcomes.filter((item) => item.outcome === "failed").length;
  const blocked = outcomes.filter((item) => item.outcome === "blocked").length;
  const attributedNotes = new Set<string>();
  for (const item of outcomes) {
    for (const id of (item.noteIDs as string[]) ?? []) attributedNotes.add(id);
  }
  const utility = listMemoryUtility(store, projectID, 200);
  const noteUtility = utility.filter((item) => item.entityType === "note" && item.statement);
  const topHelpful: MemoryUtilityView[] = noteUtility
    .filter((item) => item.helpful > 0)
    .sort((a, b) => b.helpful - a.helpful || b.score - a.score || a.entityID.localeCompare(b.entityID))
    .slice(0, 5);
  const topHarmful: MemoryUtilityView[] = noteUtility
    .filter((item) => item.harmful > 0)
    .sort((a, b) => b.harmful - a.harmful || a.score - b.score || a.entityID.localeCompare(b.entityID))
    .slice(0, 5);
  const harmfulCandidates = noteUtility.filter((item) => item.harmful >= 2 && item.harmful > item.helpful);
  const usefulCandidates = noteUtility.filter((item) => item.helpful >= 2 && item.helpful > item.harmful);
  const strategies = listStrategies(store, projectID, { limit: 100 });
  const validatedStrategies = strategies.filter((item) => item.status === "validada");
  const candidateStrategies = strategies.filter((item) => item.status === "candidata");
  const weakStrategies = strategies.filter((item) => item.harmful >= 2 && item.harmful >= item.helpful);
  return {
    outcomes: {
      total: outcomes.length,
      completed,
      failed,
      blocked,
      attributedNoteIDs: [...attributedNotes],
    },
    utilityNoteCount: noteUtility.length,
    topHelpful: topHelpful.map((item) => ({
      noteID: item.entityID,
      statement: clip(item.statement ?? "", 160),
      helpful: item.helpful,
      harmful: item.harmful,
      neutral: item.neutral,
      score: item.score,
    })),
    topHarmful: topHarmful.map((item) => ({
      noteID: item.entityID,
      statement: clip(item.statement ?? "", 160),
      helpful: item.helpful,
      harmful: item.harmful,
      neutral: item.neutral,
      score: item.score,
    })),
    harmfulCandidates: harmfulCandidates.map((item) => item.entityID),
    usefulCandidates: usefulCandidates.map((item) => item.entityID),
    strategies: {
      total: strategies.length,
      validated: validatedStrategies.length,
      candidates: candidateStrategies.length,
      topValidated: validatedStrategies.slice(0, 5).map((item) => ({
        id: item.id,
        title: item.title,
        helpful: item.helpful,
        harmful: item.harmful,
        neutral: item.neutral,
        distinctProjects: item.distinctProjects,
        confidence: item.confidence,
      })),
      weakCandidates: weakStrategies.map((item) => item.id),
    },
  };
}

function buildAttention(store: Store, projectID: string, sinceTs: number): Record<string, unknown> {
  const stateCounts: Record<string, number> = {
    OBSERVE: 0,
    SELECT: 0,
    FOCUS: 0,
    REASSESS: 0,
    SUSPEND: 0,
    RESUME: 0,
    EXPLORE: 0,
  };
  let activeWork = 0;
  let reassessWithoutProgressMax = 0;
  for (const row of store.all<{ state: string; active_work_id: string | null; reassess_without_progress: number }>(
    "SELECT state, active_work_id, reassess_without_progress FROM attention_states WHERE project_id = ?",
    [projectID],
  )) {
    if (row.state in stateCounts) stateCounts[row.state] = (stateCounts[row.state] ?? 0) + 1;
    if (row.active_work_id) activeWork++;
    reassessWithoutProgressMax = Math.max(reassessWithoutProgressMax, row.reassess_without_progress ?? 0);
  }
  const snapshotCounts = { suspenso: 0, retomado: 0 };
  for (const row of store.all<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM task_snapshots WHERE project_id = ? GROUP BY status",
    [projectID],
  )) {
    if (row.status in snapshotCounts) (snapshotCounts as Record<string, number>)[row.status] = row.n;
  }
  const byAction: Record<string, number> = {};
  let staleResumptions = 0;
  let progressDeltaSum = 0;
  let progressDeltaSamples = 0;
  let switches = 0;
  for (const row of store.all<{ action: string; meta_json: string; progress_delta: number }>(
    "SELECT action, meta_json, progress_delta FROM attention_decisions WHERE project_id = ? AND created_at >= ?",
    [projectID, sinceTs],
  )) {
    byAction[row.action] = (byAction[row.action] ?? 0) + 1;
    if (row.action === "switch") switches++;
    if (row.action === "resume" && row.meta_json.includes('"stale":true')) staleResumptions++;
    if (row.action === "continue" || row.action === "reconsider") {
      progressDeltaSum += row.progress_delta ?? 0;
      progressDeltaSamples++;
    }
  }
  const pendingSignals = store.all<{ kind: string; severity: string; n: number }>(
    "SELECT kind, severity, COUNT(*) AS n FROM attention_signals WHERE project_id = ? AND status = 'pendente' GROUP BY kind, severity",
    [projectID],
  );
  const signalByKind: Record<string, number> = {};
  const severity = { high: 0, warn: 0, info: 0 };
  for (const row of pendingSignals) {
    signalByKind[row.kind] = (signalByKind[row.kind] ?? 0) + row.n;
    if (row.severity === "high" || row.severity === "warn" || row.severity === "info") severity[row.severity] += row.n;
  }
  const decisionsTotal = Object.values(byAction).reduce((sum, n) => sum + n, 0);
  return {
    states: stateCounts,
    activeWork,
    reassessWithoutProgressMax,
    taskSnapshots: snapshotCounts,
    decisions: {
      total: decisionsTotal,
      byAction,
      switches,
      suspendCount: byAction.suspend ?? 0,
      resumeCount: byAction.resume ?? 0,
      exploreCount: byAction.explore ?? 0,
      reconsiderCount: byAction.reconsider ?? 0,
      staleResumptions,
      avgProgressDelta: progressDeltaSamples > 0 ? Number((progressDeltaSum / progressDeltaSamples).toFixed(3)) : 0,
    },
    pendingSignals: {
      total: severity.high + severity.warn + severity.info,
      high: severity.high,
      warn: severity.warn,
      info: severity.info,
      byKind: signalByKind,
    },
  };
}

export function buildMetacognitionReport(
  store: Store,
  projectID: string,
  options: { days?: number; now?: number; config?: Config } = {},
): MetacognitionReport {
  const ts = options.now ?? now();
  const periodDays = Math.max(1, Math.min(365, Math.round(options.days ?? 30)));
  const sinceTs = ts - periodDays * 24 * 60 * 60 * 1000;
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  const plans = buildPlans(store, projectID);
  const attempts = buildAttempts(store, projectID);
  const tools = project ? buildTools(store, project, sinceTs) : {};
  const models = buildModels(store, projectID, sinceTs, options.config, ts);
  const rag = buildRag(store, projectID, sinceTs);
  const memory = buildMemory(store, projectID, ts);
  const tasks = buildTasks(store, projectID);
  const errors = buildErrors(store, projectID, sinceTs);
  const learning = buildLearning(store, projectID, sinceTs);
  const calibration = getAttentionCalibration(store, options.config ?? defaultConfig(), { projectID, minSamples: 2 });
  const attention = {
    ...buildAttention(store, projectID, sinceTs),
    calibration: {
      metrics: calibration.metrics,
      suggestions: calibration.suggestions,
      advice: calibration.advice,
      applied: calibration.applied,
    },
  };
  const recommendations: MetacognitionRecommendation[] = [];

  const planSteps = plans.steps as Record<string, number>;
  const planRuns = plans.runs as Record<string, number>;
  const planCounts = plans.counts as Record<string, number>;
  const blockedSteps = planSteps.bloqueada ?? 0;
  const blockedRuns = planRuns.blocked ?? 0;
  const noProgressMax = planRuns.noProgressMax ?? 0;
  if (blockedSteps > 0 || blockedRuns > 0 || noProgressMax >= 5) {
    recommendations.push({
      id: "replanejar_bloqueio",
      severity: "high",
      title: "Replanejar bloqueios antes de continuar",
      detail: `${blockedSteps} etapa(s) bloqueada(s), ${blockedRuns} run(s) bloqueado(s), ciclos sem progresso máx=${noProgressMax}.`,
      evidence: { blockedSteps, blockedRuns, noProgressMax },
      suggestedAction: "Usar o Planner e memory_plan next para revisar a etapa bloqueada antes de delegar ao Builder.",
    });
  }
  const attemptsFailed = attempts.failed as number;
  const attemptsAtLimit = attempts.stepsAtLimit as number;
  const attemptsTotal = attempts.total as number;
  if (attemptsAtLimit > 0 || (attemptsFailed >= 2 && (attempts.failureRate as number) >= 0.4)) {
    recommendations.push({
      id: "revisar_tentativas",
      severity: attemptsAtLimit > 0 ? "high" : "warn",
      title: "Revisar etapas com muitas tentativas",
      detail: `${attemptsFailed} tentativa(s) falharam em ${attemptsTotal} (${attempts.stepsWithFailure} etapa(s) com falha; ${attemptsAtLimit} no limite de 3).`,
      evidence: { failed: attemptsFailed, total: attemptsTotal, stepsAtLimit: attemptsAtLimit, failureRate: attempts.failureRate },
      suggestedAction: "Decompor a etapa ou atualizar o plano; evite novas tentativas sem mudar a estratégia.",
    });
  }
  const testStatus = tools.testStatus as string | undefined;
  if (testStatus && testStatus !== "passed") {
    const lastTest = tools.lastTest as { command?: string; rawStatus?: string; commit?: string } | null;
    recommendations.push({
      id: "reexecutar_testes",
      severity: testStatus === "failed" ? "high" : "warn",
      title: testStatus === "failed" ? "Corrigir falha nos testes" : "Reexecutar testes no commit atual",
      detail: `Status dos testes: ${testStatus}${lastTest?.command ? ` (último: ${lastTest.command})` : ""}.`,
      evidence: { testStatus, lastTest, source: tools.source },
      suggestedAction: "Executar a suíte no estado atual e registrar evidência via ferramenta antes de concluir etapas.",
    });
  }
  const auxBudget = models.auxBudget as { tokenRatio: number; callRatio: number; tokens: number; tokenLimit: number; calls: number; callLimit: number; exceeded: boolean } | null;
  if (auxBudget && (auxBudget.exceeded || auxBudget.tokenRatio >= 0.8 || auxBudget.callRatio >= 0.8)) {
    recommendations.push({
      id: "orcamento_auxiliar",
      severity: auxBudget.exceeded ? "high" : "warn",
      title: "Orçamento auxiliar próximo do limite",
      detail: `${auxBudget.tokens}/${auxBudget.tokenLimit} tokens (${Math.round(auxBudget.tokenRatio * 100)}%) e ${auxBudget.calls}/${auxBudget.callLimit} chamadas (${Math.round(auxBudget.callRatio * 100)}%).`,
      evidence: auxBudget,
      suggestedAction: "Priorizar extração determinística e reduzir chamadas auxiliares até o próximo dia.",
    });
  }
  const modelCalls = models.calls as number;
  const cacheHitRate = models.cacheHitRate as number;
  if (modelCalls >= 5 && cacheHitRate < 0.2) {
    recommendations.push({
      id: "cache_baixo",
      severity: "info",
      title: "Baixa taxa de cache do modelo",
      detail: `${Math.round(cacheHitRate * 100)}% de cache em ${modelCalls} chamadas no período.`,
      evidence: { cacheHitRate, calls: modelCalls, cacheRead: models.cacheRead, inputTokens: models.inputTokens },
      suggestedAction: "Revisar tamanho/estabilidade do prefixo e evitar mudanças desnecessárias no bloco estável.",
    });
  }
  const ragFeedback = rag.feedback as { total: number; usefulRate: number; lowUsefulChannels: string[] };
  const ragChannels = rag.channels as Array<{ calls: number }>;
  const ragCalls = ragChannels.reduce((sum, item) => sum + item.calls, 0);
  if (ragFeedback.lowUsefulChannels.length > 0 || (ragCalls >= 10 && ragFeedback.total < 3)) {
    recommendations.push({
      id: "revisar_rag",
      severity: "info",
      title: "Revisar utilidade do Multi-RAG",
      detail:
        ragFeedback.lowUsefulChannels.length > 0
          ? `Canais com baixa utilidade: ${ragFeedback.lowUsefulChannels.join(", ")} (${Math.round(ragFeedback.usefulRate * 100)}% útil).`
          : `${ragCalls} seleções RAG e apenas ${ragFeedback.total} feedback(s); avaliar canais usados.`,
      evidence: { ragCalls, feedbackTotal: ragFeedback.total, usefulRate: ragFeedback.usefulRate, lowUsefulChannels: ragFeedback.lowUsefulChannels },
      suggestedAction: "Registrar feedback de utilidade por canal e ajustar pesos/roteamento se necessário.",
    });
  }
  const memoryTyped = memory as Record<string, unknown>;
  const eligible = memoryTyped.specializationCandidatesEligible as number;
  if (eligible > 0) {
    recommendations.push({
      id: "revisar_especializacoes",
      severity: "info",
      title: "Revisar candidatos a especialização",
      detail: `${eligible} nota(s) confirmada(s) elegível(is) para especialização cross-project.`,
      evidence: { eligibleCandidates: eligible, activeSpecializations: memoryTyped.specializations },
      suggestedAction: "Revisar com memory_specialization candidates; promoção exige validação explícita.",
    });
  }
  const errorTyped = errors as { total: number; recurring: Array<{ error: string; count: number }> };
  if (errorTyped.recurring.length > 0) {
    const top = errorTyped.recurring[0]!;
    recommendations.push({
      id: "erro_recorrente",
      severity: "warn",
      title: "Erro recorrente detectado",
      detail: `“${clip(top.error, 140)}” ocorreu ${top.count} vezes no período (${errorTyped.total} ocorrências no total).`,
      evidence: { topError: top.error, count: top.count, recurring: errorTyped.recurring, totalErrors: errorTyped.total },
      suggestedAction: "Buscar nota/episódio relacionado ou consolidar lição para evitar repetição.",
    });
  }
  const learningTyped = learning as {
    harmfulCandidates?: string[];
    topHarmful?: Array<{ noteID: string; statement: string; harmful: number; helpful: number }>;
    topHelpful?: Array<{ noteID: string; statement: string; helpful: number; harmful: number }>;
  };
  if ((learningTyped.harmfulCandidates?.length ?? 0) > 0) {
    const top = learningTyped.topHarmful?.[0];
    recommendations.push({
      id: "revisar_memoria_utilidade",
      severity: "warn",
      title: "Revisar memórias associadas a falhas",
      detail: `${learningTyped.harmfulCandidates!.length} nota(s) apareceram em mais falhas que sucessos${top ? `; principal: “${clip(top.statement, 120)}” (${top.harmful} falhas / ${top.helpful} sucessos)` : ""}.`,
      evidence: { harmfulCandidates: learningTyped.harmfulCandidates, topHarmful: learningTyped.topHarmful },
      suggestedAction: "Revisar/expirar a nota se ela estiver induzindo erro; correlação não prova causalidade — valide antes de alterar.",
    });
  }
  const learningStrategies = (learning as { strategies?: { weakCandidates?: string[]; validated?: number; total?: number } }).strategies;
  if ((learningStrategies?.weakCandidates?.length ?? 0) > 0) {
    recommendations.push({
      id: "revisar_estrategias",
      severity: "warn",
      title: "Revisar estratégias com mais falhas que sucessos",
      detail: `${learningStrategies!.weakCandidates!.length} estratégia(s) com >= 2 falhas e mais falhas que sucessos.`,
      evidence: { weakCandidates: learningStrategies!.weakCandidates, validated: learningStrategies?.validated, total: learningStrategies?.total },
      suggestedAction: "Revisar ou aposentar a estratégia com memory_strategy retire; valide antes de alterar decisões.",
    });
  }
  const attentionTyped = attention as {
    decisions?: { switches?: number; resumeCount?: number; reconsiderCount?: number; staleResumptions?: number; total?: number };
    taskSnapshots?: { suspenso?: number; retomado?: number };
    pendingSignals?: { total?: number; high?: number; warn?: number; byKind?: Record<string, number> };
    calibration?: { suggestions?: Array<{ parameter: string; current?: number; suggested?: number }>; metrics?: { focusSamples?: number; focusSuccessRate?: number } };
  };
  if ((attentionTyped.pendingSignals?.high ?? 0) > 0 || (attentionTyped.pendingSignals?.warn ?? 0) >= 2) {
    recommendations.push({
      id: "revisar_sinais_atencao",
      severity: (attentionTyped.pendingSignals?.high ?? 0) > 0 ? "high" : "warn",
      title: "Revisar sinais de atenção periférica",
      detail: `${attentionTyped.pendingSignals?.total ?? 0} sinal(is) pendente(s) (${attentionTyped.pendingSignals?.high ?? 0} alto(s), ${attentionTyped.pendingSignals?.warn ?? 0} alerta(s)).`,
      evidence: { pendingSignals: attentionTyped.pendingSignals },
      suggestedAction: "Usar memory_focus signals e reassess/suspend/resume conforme o sinal antes de insistir no foco atual.",
    });
  }
  if ((attentionTyped.decisions?.switches ?? 0) >= 3 && (attentionTyped.decisions?.resumeCount ?? 0) === 0) {
    recommendations.push({
      id: "troca_de_foco_excessiva",
      severity: "warn",
      title: "Trocas de foco frequentes sem retomada",
      detail: `${attentionTyped.decisions?.switches} troca(s) de foco e nenhuma retomada no período.`,
      evidence: { decisions: attentionTyped.decisions, taskSnapshots: attentionTyped.taskSnapshots },
      suggestedAction: "Revisar prioridades e histerese; retomar ou encerrar tarefas suspensas com memory_focus resume/snapshots.",
    });
  }
  if ((attentionTyped.decisions?.staleResumptions ?? 0) > 0) {
    recommendations.push({
      id: "revisar_snapshot_stale",
      severity: "warn",
      title: "Retomada com snapshot de código desatualizado",
      detail: `${attentionTyped.decisions?.staleResumptions} retomada(s) ocorreram após mudança de commit desde a suspensão.`,
      evidence: { staleResumptions: attentionTyped.decisions?.staleResumptions },
      suggestedAction: "Revalidar arquivos/evidências da tarefa suspensa antes de continuar; atualizar o Task Snapshot.",
    });
  }
  if ((attentionTyped.calibration?.suggestions?.length ?? 0) > 0) {
    const params = (attentionTyped.calibration?.suggestions ?? []).map((item) => item.parameter).join(", ");
    recommendations.push({
      id: "calibrar_atencao",
      severity: "info",
      title: "Calibrar política de atenção com base no histórico",
      detail: `${attentionTyped.calibration!.suggestions!.length} ajuste(s) sugerido(s) para ${params} (${attentionTyped.calibration?.metrics?.focusSamples ?? 0} amostra(s), ${Math.round((attentionTyped.calibration?.metrics?.focusSuccessRate ?? 0) * 100)}% produtivas).`,
      evidence: { calibration: attentionTyped.calibration },
      suggestedAction: "Revisar com memory_focus calibration ou GET /v1/focus/calibration; a sugestão é apenas consultiva e nunca altera a config automaticamente.",
    });
  }
  if ((attentionTyped.taskSnapshots?.suspenso ?? 0) > 0 && (attentionTyped.decisions?.resumeCount ?? 0) === 0) {
    recommendations.push({
      id: "tarefas_suspensas_abertas",
      severity: "info",
      title: "Tarefas suspensas aguardando retomada",
      detail: `${attentionTyped.taskSnapshots?.suspenso} tarefa(s) suspensa(s) sem retomada no período.`,
      evidence: { suspended: attentionTyped.taskSnapshots?.suspenso, reconsiderCount: attentionTyped.decisions?.reconsiderCount },
      suggestedAction: "Revisar Task Snapshots pendentes e decidir retomar, repriorizar ou descartar.",
    });
  }
  const taskCounts = tasks.counts as { aberta: number };
  if (!plans.activePlan && (taskCounts.aberta > 0 || planCounts.total === 0)) {
    recommendations.push({
      id: "definir_plano",
      severity: "info",
      title: "Definir próximo plano/etapa",
      detail: `${taskCounts.aberta} tarefa(s) aberta(s) e nenhum plano ativo.`,
      evidence: { openTasks: taskCounts.aberta, planCounts },
      suggestedAction: "Usar o Planner para transformar tarefas/objetivos em um plano com critérios de aceite.",
    });
  }

  const severityOrder: Record<MetacognitionSeverity, number> = { high: 0, warn: 1, info: 2 };
  recommendations.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity] || a.id.localeCompare(b.id));

  const signals = { plans, attempts, tools, models, rag, memory, tasks, errors, learning, attention };
  const hash = sha1(JSON.stringify({ projectID, periodDays, signals, recommendations }));
  return {
    projectID,
    generatedAt: ts,
    periodDays,
    hash,
    signals,
    recommendations,
  };
}

export function renderMetacognitionText(report: MetacognitionReport, tokensBudget = 260): string {
  const plans = report.signals.plans as {
    counts?: { total?: number };
    steps?: { total?: number; concluida?: number; bloqueada?: number };
    activePlan?: { title?: string } | null;
  };
  const attempts = report.signals.attempts as { total?: number; failed?: number; successRate?: number; stepsAtLimit?: number };
  const tools = report.signals.tools as { testStatus?: string; errors?: number; total?: number };
  const models = report.signals.models as {
    calls?: number;
    cacheHitRate?: number;
    costUsd?: number;
    auxBudget?: { tokenRatio?: number; callRatio?: number; tokens?: number; calls?: number } | null;
  };
  const rag = report.signals.rag as { feedback?: { total?: number; usefulRate?: number; lowUsefulChannels?: string[] } };
  const errors = report.signals.errors as { total?: number; recurring?: Array<{ count?: number }> };
  const memory = report.signals.memory as { specializationCandidatesEligible?: number };

  const lines: string[] = [];
  lines.push(`Metacognição (${report.periodDays}d) · hash ${report.hash.slice(0, 8)}`);
  const steps = plans.steps ?? {};
  lines.push(
    `Planos: ${plans.activePlan ? `ativo "${clip(plans.activePlan.title ?? "", 60)}"` : "nenhum"} · etapas ${String(steps.concluida ?? 0)}/${String(steps.total ?? 0)}${steps.bloqueada ? ` · bloqueadas ${steps.bloqueada}` : ""}`,
  );
  lines.push(
    `Tentativas: ${String(attempts.total ?? 0)} (${String(attempts.failed ?? 0)} falhas; sucesso ${Math.round((attempts.successRate ?? 0) * 100)}%${attempts.stepsAtLimit ? `; ${attempts.stepsAtLimit} no limite` : ""})`,
  );
  lines.push(
    `Ferramentas: ${String(tools.total ?? 0)} eventos · ${String(tools.errors ?? 0)} erros · testes ${String(tools.testStatus ?? "unknown")}`,
  );
  const aux = models.auxBudget;
  lines.push(
    `Modelo: ${String(models.calls ?? 0)} chamadas · cache ${Math.round((models.cacheHitRate ?? 0) * 100)}% · $${String(models.costUsd ?? 0)}${aux ? ` · aux ${Math.round((aux.tokenRatio ?? 0) * 100)}% tokens / ${Math.round((aux.callRatio ?? 0) * 100)}% chamadas` : ""}`,
  );
  const feedback = rag.feedback ?? {};
  lines.push(
    `RAG: feedback ${String(feedback.total ?? 0)} (${Math.round((feedback.usefulRate ?? 0) * 100)}% útil)${feedback.lowUsefulChannels?.length ? ` · baixa utilidade: ${feedback.lowUsefulChannels.join(",")}` : ""}`,
  );
  const learning = report.signals.learning as {
    outcomes?: { total?: number; completed?: number; failed?: number };
    topHelpful?: Array<{ helpful?: number }>;
    topHarmful?: Array<{ harmful?: number }>;
  };
  const helpfulTotal = (learning.topHelpful ?? []).reduce((sum, item) => sum + (item.helpful ?? 0), 0);
  const harmfulTotal = (learning.topHarmful ?? []).reduce((sum, item) => sum + (item.harmful ?? 0), 0);
  lines.push(
    `Aprendizado: erros recorrentes ${String(errors.recurring?.length ?? 0)} (${String(errors.total ?? 0)} ocorrências) · especialização ${String(memory.specializationCandidatesEligible ?? 0)} · memória +${helpfulTotal}/-${harmfulTotal} · estratégias ${String((learning as { strategies?: { validated?: number; total?: number } }).strategies?.validated ?? 0)}/${String((learning as { strategies?: { validated?: number; total?: number } }).strategies?.total ?? 0)}`,
  );
  const attention = report.signals.attention as {
    decisions?: { switches?: number; suspendCount?: number; resumeCount?: number; staleResumptions?: number };
    taskSnapshots?: { suspenso?: number };
    pendingSignals?: { total?: number; high?: number };
  };
  lines.push(
    `Atenção: ${String(attention.pendingSignals?.total ?? 0)} sinal(is) pendente(s)${attention.pendingSignals?.high ? ` (${attention.pendingSignals.high} alto)` : ""} · trocas ${String(attention.decisions?.switches ?? 0)} · suspensas ${String(attention.taskSnapshots?.suspenso ?? 0)} · retomadas ${String(attention.decisions?.resumeCount ?? 0)} (stale ${String(attention.decisions?.staleResumptions ?? 0)})`,
  );
  if (report.recommendations.length > 0) {
    lines.push("Recomendações:");
    for (const rec of report.recommendations.slice(0, 5)) {
      lines.push(`- [${rec.severity}] ${rec.title}: ${clip(rec.detail, 180)}`);
    }
  } else {
    lines.push("Recomendações: nenhuma ação corretiva detectada.");
  }
  const maxChars = Math.max(160, tokensBudget * 4);
  let text = lines.join("\n");
  if (estimateTokens(text) > tokensBudget || text.length > maxChars) {
    const out: string[] = [];
    for (const line of lines) {
      const next = [...out, line].join("\n");
      if (out.length > 0 && (estimateTokens(next) > tokensBudget || next.length > maxChars)) break;
      out.push(line);
    }
    text = out.join("\n");
    if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return text;
}
