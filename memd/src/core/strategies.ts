import type { NoteRow, Store } from "../db.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { normalizeWs, now, randomId, redact } from "../util.ts";

export type StrategyStatus = "candidata" | "validada" | "aposentada";
export type StrategyScope = "projeto" | "agente" | "global";
const SCOPES = new Set<StrategyScope>(["projeto", "agente", "global"]);
const STATUSES = new Set<StrategyStatus>(["candidata", "validada", "aposentada"]);
const ROLES = new Set(["planner", "builder", "software-engineer"]);

export interface StrategyRow {
  id: string;
  project_id: string;
  role: string;
  scope: string;
  title: string;
  description: string;
  context_tags: string;
  source_note_ids: string;
  status: string;
  helpful: number;
  harmful: number;
  neutral: number;
  distinct_projects: number;
  confidence: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StrategyView {
  id: string;
  projectID: string;
  role: string;
  scope: StrategyScope;
  title: string;
  description: string;
  contextTags: string[];
  sourceNoteIDs: string[];
  status: StrategyStatus;
  helpful: number;
  harmful: number;
  neutral: number;
  total: number;
  successRate: number;
  distinctProjects: number;
  confidence: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function normalizeRole(raw: string | undefined): string {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "plan" || value === "planner") return "planner";
  if (value === "build" || value === "builder") return "builder";
  if (value === "software-engineer") return "software-engineer";
  return value && ROLES.has(value) ? value : "";
}

function confidenceOf(helpful: number, harmful: number, neutral: number, distinctProjects: number): number {
  const total = helpful + harmful + neutral;
  if (total === 0) return 0;
  const balance = (helpful - harmful) / total;
  const evidenceWeight = Math.min(1, (helpful + harmful + neutral) / 5) * (distinctProjects >= 2 ? 1 : 0.6);
  return Number((balance * evidenceWeight).toFixed(3));
}

function view(row: StrategyRow): StrategyView {
  const helpful = row.helpful;
  const harmful = row.harmful;
  const neutral = row.neutral;
  const total = helpful + harmful + neutral;
  return {
    id: row.id,
    projectID: row.project_id,
    role: row.role,
    scope: (SCOPES.has(row.scope as StrategyScope) ? row.scope : "agente") as StrategyScope,
    title: row.title,
    description: row.description,
    contextTags: parseList(row.context_tags),
    sourceNoteIDs: parseList(row.source_note_ids),
    status: (STATUSES.has(row.status as StrategyStatus) ? row.status : "candidata") as StrategyStatus,
    helpful,
    harmful,
    neutral,
    total,
    successRate: total > 0 ? Number((helpful / total).toFixed(3)) : 0,
    distinctProjects: row.distinct_projects,
    confidence: row.confidence,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateStrategyInput {
  projectID: string;
  role?: string;
  scope?: string;
  title: string;
  description?: string;
  contextTags?: string[];
  sourceNoteIDs?: string[];
  confirm?: boolean;
}

export function createStrategy(
  store: Store,
  input: CreateStrategyInput,
): { ok: true; strategy: StrategyView } | { ok: false; error: string } {
  const title = normalizeWs(redact(input.title ?? "")).slice(0, 200);
  if (!title) return { ok: false, error: "titulo_obrigatorio" };
  const description = normalizeWs(redact(input.description ?? "")).slice(0, 2000);
  const scope = (SCOPES.has(input.scope as StrategyScope) ? input.scope : "agente") as StrategyScope;
  if (scope === "global" && input.confirm !== true) return { ok: false, error: "confirmacao_obrigatoria" };
  const role = normalizeRole(input.role);
  const contextTags = [...new Set((input.contextTags ?? []).map((tag) => normalizeWs(String(tag)).toLowerCase()).filter(Boolean))].slice(0, 20);
  const sourceNoteIDs = [...new Set((input.sourceNoteIDs ?? []).filter((id) => typeof id === "string" && id))].slice(0, 30);
  const ts = now();
  const id = randomId("strat");
  store.run(
    `INSERT INTO agent_strategies(id, project_id, role, scope, title, description, context_tags, source_note_ids, status, helpful, harmful, neutral, distinct_projects, confidence, last_used_at, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'candidata', 0, 0, 0, 0, 0, NULL, ?, ?)`,
    [id, input.projectID, role, scope, title, description, JSON.stringify(contextTags), JSON.stringify(sourceNoteIDs), ts, ts],
  );
  recordLedgerEvent(store, {
    projectID: input.projectID,
    kind: "strategy.created",
    entityType: "strategy",
    entityID: id,
    payload: { strategyID: id, title, scope, role },
  });
  return { ok: true, strategy: view(store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [id])!) };
}

export function listStrategies(
  store: Store,
  projectID: string,
  options: { role?: string; status?: string; query?: string; limit?: number } = {},
): StrategyView[] {
  const role = normalizeRole(options.role);
  const rows = store.all<StrategyRow>(
    `SELECT * FROM agent_strategies
      WHERE (project_id = ? OR scope IN ('agente', 'global'))
        AND status != 'aposentada'
      ORDER BY confidence DESC, helpful DESC, updated_at DESC LIMIT 200`,
    [projectID],
  );
  const terms = normalizeWs(options.query ?? "").toLowerCase().split(/\s+/).filter((term) => term.length >= 3);
  const wantedStatus = options.status && STATUSES.has(options.status as StrategyStatus) ? options.status : undefined;
  const out: StrategyView[] = [];
  for (const row of rows) {
    const item = view(row);
    if (role && item.role && item.role !== role) continue;
    if (wantedStatus && item.status !== wantedStatus) continue;
    if (terms.length > 0) {
      const haystack = `${item.title} ${item.description} ${item.contextTags.join(" ")}`.toLowerCase();
      if (!terms.some((term) => haystack.includes(term))) continue;
    }
    out.push(item);
    if (out.length >= Math.max(1, Math.min(100, options.limit ?? 50))) break;
  }
  return out;
}

export interface ApplyStrategyOutcomeInput {
  strategyID: string;
  projectID: string;
  planID?: string | null;
  stepID?: string | null;
  attemptID?: string | null;
  outcome: "completed" | "failed" | "blocked";
  evidence?: string;
  /** Verdadeiro somente quando chamado pela atribuição de resultado real do plano. */
  measured?: boolean;
}

export type ApplyStrategyOutcomeResult =
  | { ok: true; strategy: StrategyView; applicationID?: string; idempotent?: boolean }
  | { ok: false; error: string };

/**
 * LEARN-01: registra uma aplicação *medida* de estratégia, vinculada a plano/etapa/tentativa
 * coerentes no projeto (ou evidência persistida). Idempotente por
 * (strategy_id, project_id, plan_id, step_id, attempt_id, outcome).
 * Promoção automática só ocorre quando `measured === true` (via attributeStepOutcome/recordPlanResult).
 */
export function applyStrategyOutcome(store: Store, input: ApplyStrategyOutcomeInput): ApplyStrategyOutcomeResult {
  const row = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID]);
  if (!row) return { ok: false, error: "estrategia_inexistente" };
  if (row.status === "aposentada") return { ok: false, error: "estrategia_aposentada" };
  if (row.scope === "projeto" && row.project_id !== input.projectID) {
    return { ok: false, error: "estrategia_fora_do_escopo" };
  }
  const outcome = input.outcome;
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "blocked") {
    return { ok: false, error: "outcome_invalido" };
  }
  const planID = (input.planID ?? "").trim();
  const stepID = (input.stepID ?? "").trim();
  let attemptID = (input.attemptID ?? "").trim();
  const evidenceText = normalizeWs(redact(input.evidence ?? "")).slice(0, 500);

  if (planID || stepID) {
    if (!planID || !stepID) return { ok: false, error: "plano_e_etapa_obrigatorios" };
    const plan = store.get<{ id: string }>("SELECT id FROM plans WHERE id = ? AND project_id = ?", [planID, input.projectID]);
    if (!plan) return { ok: false, error: "plano_inexistente_no_projeto" };
    const step = store.get<{ id: string; created_at: number }>(
      "SELECT id, created_at FROM plan_steps WHERE id = ? AND plan_id = ? AND project_id = ?",
      [stepID, planID, input.projectID],
    );
    if (!step) return { ok: false, error: "etapa_inexistente_no_plano" };
    if (attemptID) {
      const attempt = store.get<{ id: string }>(
        "SELECT id FROM plan_step_attempts WHERE id = ? AND project_id = ? AND plan_id = ? AND step_id = ?",
        [attemptID, input.projectID, planID, stepID],
      );
      if (!attempt) return { ok: false, error: "tentativa_inexistente_ou_incoerente" };
    } else {
      const attempt = store.get<{ id: string }>(
        "SELECT id FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
        [input.projectID, planID, stepID],
      );
      if (attempt) attemptID = attempt.id;
    }
    if (!attemptID) {
      const applied = store.get<{ attempt_id: string | null }>(
        "SELECT attempt_id FROM plan_result_applications WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        [input.projectID, planID, stepID],
      );
      if (applied?.attempt_id) {
        attemptID = applied.attempt_id;
      } else {
        const evidenceRow = store.get<{ id: string }>(
          "SELECT id FROM tool_evidence WHERE project_id = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          [input.projectID, step.created_at],
        );
        if (!evidenceRow) return { ok: false, error: "execucao_nao_demonstrada" };
      }
    }
  } else {
    // Sem plano/etapa: exige que a evidência textual referencie um registro persistido do projeto.
    if (!evidenceText) return { ok: false, error: "execucao_nao_demonstrada" };
    const evidenceRow =
      store.get<{ id: string }>("SELECT id FROM tool_evidence WHERE id = ? AND project_id = ?", [evidenceText, input.projectID]) ??
      store.get<{ id: string }>("SELECT id FROM memory_outcomes WHERE id = ? AND project_id = ?", [evidenceText, input.projectID]);
    if (!evidenceRow) return { ok: false, error: "execucao_nao_demonstrada" };
  }

  const replay = (): ApplyStrategyOutcomeResult => {
    const existing = store.get<{ id: string }>(
      `SELECT id FROM strategy_applications
        WHERE strategy_id = ? AND project_id = ? AND plan_id = ? AND step_id = ? AND attempt_id = ? AND outcome = ?
        ORDER BY rowid LIMIT 1`,
      [input.strategyID, input.projectID, planID, stepID, attemptID, outcome],
    );
    if (!existing) return { ok: false, error: "aplicacao_inexistente" };
    const current = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID]) ?? row;
    return { ok: true, strategy: view(current), applicationID: existing.id, idempotent: true };
  };

  const existingApplication = store.get<{ id: string }>(
    `SELECT id FROM strategy_applications
      WHERE strategy_id = ? AND project_id = ? AND plan_id = ? AND step_id = ? AND attempt_id = ? AND outcome = ?
      ORDER BY rowid LIMIT 1`,
    [input.strategyID, input.projectID, planID, stepID, attemptID, outcome],
  );
  if (existingApplication) return replay();

  const ts = now();
  const helpful = row.helpful + (outcome === "completed" ? 1 : 0);
  const harmful = row.harmful + (outcome === "failed" ? 1 : 0);
  const neutral = row.neutral + (outcome === "blocked" ? 1 : 0);
  const applicationID = randomId("sapp");
  try {
    store.tx(() => {
      store.run(
        `INSERT INTO strategy_applications(id, strategy_id, project_id, plan_id, step_id, attempt_id, outcome, evidence, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [applicationID, input.strategyID, input.projectID, planID, stepID, attemptID, outcome, evidenceText, ts],
      );
      const distinct =
        store.get<{ n: number }>("SELECT COUNT(DISTINCT project_id) AS n FROM strategy_applications WHERE strategy_id = ?", [
          input.strategyID,
        ])?.n ?? 0;
      const confidence = confidenceOf(helpful, harmful, neutral, distinct);
      let status = row.status;
      let promoted = false;
      if (
        input.measured === true &&
        row.status === "candidata" &&
        row.scope !== "global" &&
        helpful >= 2 &&
        helpful > harmful &&
        distinct >= 2
      ) {
        status = "validada";
        promoted = true;
      }
      store.run(
        `UPDATE agent_strategies SET helpful = ?, harmful = ?, neutral = ?, distinct_projects = ?, confidence = ?,
           status = ?, last_used_at = ?, updated_at = ? WHERE id = ?`,
        [helpful, harmful, neutral, distinct, confidence, status, ts, ts, input.strategyID],
      );
      if (promoted) {
        recordLedgerEvent(store, {
          projectID: input.projectID,
          kind: "strategy.validated",
          entityType: "strategy",
          entityID: input.strategyID,
          payload: { strategyID: input.strategyID, helpful, harmful, distinctProjects: distinct, confidence },
        });
      }
      recordLedgerEvent(store, {
        projectID: input.projectID,
        kind: "strategy.applied",
        entityType: "strategy",
        entityID: input.strategyID,
        payload: {
          strategyID: input.strategyID,
          outcome,
          applicationID,
          planID,
          stepID,
          attemptID,
          measured: input.measured === true,
        },
      });
    });
  } catch (error) {
    // Conflito de UNIQUE por corrida/DB legado: se a aplicação já existe, devolve replay sem mutar.
    const conflicted =
      store.get<{ id: string }>(
        `SELECT id FROM strategy_applications
          WHERE strategy_id = ? AND project_id = ? AND plan_id = ? AND step_id = ? AND attempt_id = ? AND outcome = ?
          ORDER BY rowid LIMIT 1`,
        [input.strategyID, input.projectID, planID, stepID, attemptID, outcome],
      ) ?? null;
    if (conflicted) return replay();
    throw error;
  }
  recordStrategyState(
    store,
    {
      strategyID: input.strategyID,
      projectID: input.projectID,
      planID,
      stepID,
      state: "applied",
      outcome,
      evidence: input.evidence,
    },
    { recordLedger: false },
  );
  recordStrategyState(store, {
    strategyID: input.strategyID,
    projectID: input.projectID,
    planID,
    stepID,
    state: "verified",
    outcome,
    evidence: input.evidence,
  });
  return {
    ok: true,
    strategy: view(store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID])!),
    applicationID,
  };
}

/**
 * LEARN-01: declaração de uso/resultado (endpoint HTTP /v1/strategies/apply e tool `memory_strategy apply`).
 * Registra apenas a timeline (strategy_tracking) — NUNCA altera contadores, NUNCA cria
 * strategy_applications e NUNCA valida/promove a estratégia. Crédito medido vem exclusivamente
 * de recordPlanResult → attributeStepOutcome.
 */
export function declareStrategyApplication(
  store: Store,
  input: {
    strategyID: string;
    projectID: string;
    planID?: string | null;
    stepID?: string | null;
    sessionID?: string | null;
    outcome: "completed" | "failed" | "blocked";
    evidence?: string;
  },
): { ok: true; strategy: StrategyView; tracking?: StrategyTrackingView; declared: true } | { ok: false; error: string } {
  const row = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID]);
  if (!row) return { ok: false, error: "estrategia_inexistente" };
  if (row.status === "aposentada") return { ok: false, error: "estrategia_aposentada" };
  if (row.scope === "projeto" && row.project_id !== input.projectID) {
    return { ok: false, error: "estrategia_fora_do_escopo" };
  }
  const outcome = input.outcome;
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "blocked") {
    return { ok: false, error: "outcome_invalido" };
  }
  let planID = (input.planID ?? "").trim();
  let stepID = (input.stepID ?? "").trim();
  if (planID || stepID) {
    if (!planID || !stepID) return { ok: false, error: "plano_e_etapa_obrigatorios" };
    const plan = store.get<{ id: string }>("SELECT id FROM plans WHERE id = ? AND project_id = ?", [planID, input.projectID]);
    if (!plan) return { ok: false, error: "plano_inexistente_no_projeto" };
    const step = store.get<{ id: string }>(
      "SELECT id FROM plan_steps WHERE id = ? AND plan_id = ? AND project_id = ?",
      [stepID, planID, input.projectID],
    );
    if (!step) return { ok: false, error: "etapa_inexistente_no_plano" };
  } else {
    const active = store.get<{ id: string; current_step_id: string | null }>(
      "SELECT id, current_step_id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
      [input.projectID],
    );
    if (active) {
      planID = active.id;
      stepID = active.current_step_id ?? "";
    }
  }
  const evidenceText = normalizeWs(redact(input.evidence ?? "")).slice(0, 500);
  const existing = store.get<StrategyTrackingRow>(
    "SELECT * FROM strategy_tracking WHERE strategy_id = ? AND project_id = ? AND step_id = ?",
    [input.strategyID, input.projectID, stepID],
  );
  if (
    existing &&
    existing.applied_at !== null &&
    existing.outcome === outcome &&
    existing.evidence === evidenceText &&
    existing.plan_id === planID
  ) {
    const current = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID]) ?? row;
    return { ok: true, strategy: view(current), tracking: trackingView(existing), declared: true };
  }
  const tracking = recordStrategyState(store, {
    strategyID: input.strategyID,
    projectID: input.projectID,
    planID,
    stepID,
    sessionID: input.sessionID,
    state: "applied",
    outcome,
    evidence: input.evidence,
  });
  const current = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID]) ?? row;
  return { ok: true, strategy: view(current), ...(tracking ? { tracking } : {}), declared: true };
}

export function validateStrategy(
  store: Store,
  strategyID: string,
  input: { confirm?: boolean; reason?: string } = {},
): { ok: true; strategy: StrategyView } | { ok: false; error: string } {
  const row = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [strategyID]);
  if (!row) return { ok: false, error: "estrategia_inexistente" };
  if (row.scope === "global" && input.confirm !== true) return { ok: false, error: "confirmacao_obrigatoria" };
  const ts = now();
  store.run("UPDATE agent_strategies SET status = 'validada', updated_at = ? WHERE id = ?", [ts, strategyID]);
  recordLedgerEvent(store, {
    projectID: row.project_id,
    kind: "strategy.validated",
    entityType: "strategy",
    entityID: strategyID,
    payload: { strategyID, reason: normalizeWs(input.reason ?? "").slice(0, 300), explicit: true },
  });
  return { ok: true, strategy: view(store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [strategyID])!) };
}

export function retireStrategy(
  store: Store,
  strategyID: string,
  input: { reason?: string } = {},
): { ok: true; strategy: StrategyView } | { ok: false; error: string } {
  const row = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [strategyID]);
  if (!row) return { ok: false, error: "estrategia_inexistente" };
  const ts = now();
  store.run("UPDATE agent_strategies SET status = 'aposentada', updated_at = ? WHERE id = ?", [ts, strategyID]);
  recordLedgerEvent(store, {
    projectID: row.project_id,
    kind: "strategy.retired",
    entityType: "strategy",
    entityID: strategyID,
    payload: { strategyID, reason: normalizeWs(input.reason ?? "").slice(0, 300) },
  });
  return { ok: true, strategy: view(store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [strategyID])!) };
}

export interface RecommendedStrategy extends StrategyView {
  matchScore: number;
  reason: string;
}

export function recommendStrategies(
  store: Store,
  projectID: string,
  options: { role?: string; query?: string; limit?: number } = {},
): RecommendedStrategy[] {
  const strategies = listStrategies(store, projectID, {
    role: options.role,
    status: "validada",
    limit: 100,
  });
  const queryWords = new Set(
    normalizeWs(options.query ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3),
  );
  const scored = strategies.map((strategy) => {
    const tags = strategy.contextTags;
    const matched = tags.filter((tag) => queryWords.has(tag) || (options.query ?? "").toLowerCase().includes(tag));
    const matchScore = tags.length > 0 ? matched.length / tags.length : 0;
    const score = Number((strategy.confidence * 0.45 + matchScore * 0.45 + strategy.successRate * 0.1).toFixed(3));
    const reason = `${strategy.helpful}/${strategy.total || strategy.helpful + strategy.harmful + strategy.neutral} sucessos em ${strategy.distinctProjects} projeto(s)${matched.length ? `; tags: ${matched.join(", ")}` : ""}`;
    return { ...strategy, matchScore, reason, _score: score };
  });
  // Quando há estratégias que casam com o contexto da consulta, não recomendar estratégias sem match
  // apenas porque têm confiança alta de outro domínio.
  const matchedOnly = scored.filter((item) => item.matchScore > 0);
  const candidates = matchedOnly.length > 0 ? matchedOnly : scored;
  candidates.sort((a, b) => b._score - a._score || b.confidence - a.confidence || a.id.localeCompare(b.id));
  return candidates.slice(0, Math.max(1, Math.min(10, options.limit ?? 3))).map(({ _score, ...rest }) => rest);
}


export type StrategyTrackingState = "recommended" | "selected" | "applied" | "verified";

export interface StrategyTrackingView {
  id: string;
  strategyID: string;
  projectID: string;
  planID: string;
  stepID: string;
  sessionID: string;
  recommendedAt: number | null;
  selectedAt: number | null;
  appliedAt: number | null;
  verifiedAt: number | null;
  outcome: string;
  evidence: string;
  createdAt: number;
  updatedAt: number;
}

interface StrategyTrackingRow {
  id: string;
  strategy_id: string;
  project_id: string;
  plan_id: string;
  step_id: string;
  session_id: string;
  recommended_at: number | null;
  selected_at: number | null;
  applied_at: number | null;
  verified_at: number | null;
  outcome: string;
  evidence: string;
  created_at: number;
  updated_at: number;
}

function trackingView(row: StrategyTrackingRow): StrategyTrackingView {
  return {
    id: row.id,
    strategyID: row.strategy_id,
    projectID: row.project_id,
    planID: row.plan_id,
    stepID: row.step_id,
    sessionID: row.session_id,
    recommendedAt: row.recommended_at,
    selectedAt: row.selected_at,
    appliedAt: row.applied_at,
    verifiedAt: row.verified_at,
    outcome: row.outcome,
    evidence: row.evidence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function recordStrategyState(
  store: Store,
  input: {
    strategyID: string;
    projectID: string;
    planID?: string | null;
    stepID?: string | null;
    sessionID?: string | null;
    state: StrategyTrackingState;
    outcome?: string;
    evidence?: string;
  },
  options: { recordLedger?: boolean } = {},
): StrategyTrackingView | undefined {
  const strategy = store.get<{ id: string }>("SELECT id FROM agent_strategies WHERE id = ?", [input.strategyID]);
  if (!strategy) return undefined;
  const planID = input.planID ?? "";
  const stepID = input.stepID ?? "";
  const ts = now();
  const existing = store.get<StrategyTrackingRow>(
    "SELECT * FROM strategy_tracking WHERE strategy_id = ? AND project_id = ? AND step_id = ?",
    [input.strategyID, input.projectID, stepID],
  );
  const column =
    input.state === "recommended"
      ? "recommended_at"
      : input.state === "selected"
        ? "selected_at"
        : input.state === "applied"
          ? "applied_at"
          : "verified_at";
  if (existing) {
    const fillTs = existing[column] === null ? ts : existing[column];
    store.run(
      `UPDATE strategy_tracking SET plan_id = COALESCE(NULLIF(?, ''), plan_id), session_id = COALESCE(NULLIF(?, ''), session_id),
         ${column} = ?, outcome = COALESCE(NULLIF(?, ''), outcome), evidence = COALESCE(NULLIF(?, ''), evidence), updated_at = ?
       WHERE id = ?`,
      [planID, input.sessionID ?? "", fillTs, input.outcome ?? "", input.evidence ?? "", ts, existing.id],
    );
  } else {
    store.run(
      `INSERT INTO strategy_tracking(id, strategy_id, project_id, plan_id, step_id, session_id, recommended_at, selected_at, applied_at, verified_at, outcome, evidence, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomId("strk"),
        input.strategyID,
        input.projectID,
        planID,
        stepID,
        input.sessionID ?? "",
        input.state === "recommended" ? ts : null,
        input.state === "selected" ? ts : null,
        input.state === "applied" ? ts : null,
        input.state === "verified" ? ts : null,
        input.outcome ?? "",
        normalizeWs(redact(input.evidence ?? "")).slice(0, 500),
        ts,
        ts,
      ],
    );
  }
  if (
    options.recordLedger !== false &&
    (input.state === "selected" || input.state === "applied" || input.state === "verified")
  ) {
    recordLedgerEvent(store, {
      projectID: input.projectID,
      kind: `strategy.${input.state}`,
      entityType: "strategy",
      entityID: input.strategyID,
      payload: { strategyID: input.strategyID, planID, stepID, outcome: input.outcome ?? "" },
    });
  }
  const row = store.get<StrategyTrackingRow>(
    "SELECT * FROM strategy_tracking WHERE strategy_id = ? AND project_id = ? AND step_id = ?",
    [input.strategyID, input.projectID, stepID],
  );
  return row ? trackingView(row) : undefined;
}

export function recordStrategyRecommendations(
  store: Store,
  input: { projectID: string; sessionID: string; planID?: string | null; stepID?: string | null; strategyIDs: string[] },
): void {
  if (input.strategyIDs.length === 0) return;
  let planID = input.planID ?? "";
  let stepID = input.stepID ?? "";
  if (!planID || !stepID) {
    const active = store.get<{ id: string; current_step_id: string | null }>(
      "SELECT id, current_step_id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
      [input.projectID],
    );
    if (active) {
      if (!planID) planID = active.id;
      if (!stepID) stepID = active.current_step_id ?? "";
    }
  }
  for (const strategyID of [...new Set(input.strategyIDs)]) {
    recordStrategyState(store, {
      strategyID,
      projectID: input.projectID,
      planID,
      stepID,
      sessionID: input.sessionID,
      state: "recommended",
    });
  }
}

export function selectStrategyForStep(
  store: Store,
  input: { strategyID: string; projectID: string; planID?: string | null; stepID?: string | null; sessionID?: string | null },
): { ok: true; tracking: StrategyTrackingView } | { ok: false; error: string } {
  const row = store.get<StrategyRow>("SELECT * FROM agent_strategies WHERE id = ?", [input.strategyID]);
  if (!row) return { ok: false, error: "estrategia_inexistente" };
  if (row.status === "aposentada") return { ok: false, error: "estrategia_aposentada" };
  const tracking = recordStrategyState(store, {
    strategyID: input.strategyID,
    projectID: input.projectID,
    planID: input.planID,
    stepID: input.stepID,
    sessionID: input.sessionID,
    state: "selected",
  });
  if (!tracking) return { ok: false, error: "estrategia_inexistente" };
  return { ok: true, tracking };
}

export function listStrategyTracking(
  store: Store,
  projectID: string,
  options: { stepID?: string; strategyID?: string; limit?: number } = {},
): StrategyTrackingView[] {
  const rows = store.all<StrategyTrackingRow>(
    `SELECT * FROM strategy_tracking
      WHERE project_id = ? ${options.stepID ? "AND step_id = ?" : ""} ${options.strategyID ? "AND strategy_id = ?" : ""}
      ORDER BY updated_at DESC LIMIT ?`,
    [
      projectID,
      ...(options.stepID ? [options.stepID] : []),
      ...(options.strategyID ? [options.strategyID] : []),
      Math.max(1, Math.min(200, options.limit ?? 100)),
    ],
  );
  return rows.map(trackingView);
}
