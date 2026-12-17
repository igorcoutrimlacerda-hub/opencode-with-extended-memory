import type { Store } from "../db.ts";
import { applyStrategyOutcome } from "./strategies.ts";
import { now, randomId } from "../util.ts";

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
}

export interface RetrievalUsageInput {
  projectID: string;
  sessionID: string;
  slotID?: string | null;
  stepID?: string | null;
  noteIDs: string[];
  checklistIDs: string[];
  strategyIDs?: string[];
}

/** Records which memories were actually put into the prompt for a session/turn (dedup by session+slot). */
export function recordRetrievalUsage(store: Store, input: RetrievalUsageInput): string | undefined {
  const noteIDs = [...new Set(input.noteIDs.filter((id) => typeof id === "string" && id))];
  const checklistIDs = [...new Set(input.checklistIDs.filter((id) => typeof id === "string" && id))];
  const strategyIDs = [...new Set((input.strategyIDs ?? []).filter((id) => typeof id === "string" && id))];
  if (noteIDs.length === 0 && checklistIDs.length === 0 && strategyIDs.length === 0) return undefined;
  const ts = now();
  let stepID = (input.stepID ?? "").trim();
  if (!stepID) {
    const active = store.get<{ current_step_id: string | null }>(
      "SELECT current_step_id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
      [input.projectID],
    );
    stepID = active?.current_step_id ?? "";
  }
  const slotID = input.slotID ?? "";
  const existing = store.get<{ id: string; note_ids: string; checklist_ids: string; strategy_ids: string }>(
    "SELECT id, note_ids, checklist_ids, strategy_ids FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
    [input.projectID, input.sessionID, slotID],
  );
  if (existing) {
    const mergedNotes = [...new Set([...parseList(existing.note_ids), ...noteIDs])];
    const mergedChecklist = [...new Set([...parseList(existing.checklist_ids), ...checklistIDs])];
    const mergedStrategies = [...new Set([...parseList(existing.strategy_ids), ...strategyIDs])];
    store.run("UPDATE retrieval_usage SET step_id = ?, note_ids = ?, checklist_ids = ?, strategy_ids = ?, updated_at = ? WHERE id = ?", [
      stepID || (existing as { step_id?: string }).step_id || "",
      JSON.stringify(mergedNotes),
      JSON.stringify(mergedChecklist),
      JSON.stringify(mergedStrategies),
      ts,
      existing.id,
    ]);
    return existing.id;
  }
  const id = randomId("ret");
  store.run(
    `INSERT INTO retrieval_usage(id, project_id, session_id, slot_id, step_id, note_ids, checklist_ids, strategy_ids, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.projectID,
      input.sessionID,
      slotID,
      stepID,
      JSON.stringify(noteIDs),
      JSON.stringify(checklistIDs),
      JSON.stringify(strategyIDs),
      ts,
      ts,
    ],
  );
  return id;
}

export interface OutcomeAttributionInput {
  projectID: string;
  planID: string;
  stepID: string;
  outcome: "completed" | "failed" | "blocked";
  sessionID?: string | null;
  attemptID?: string | null;
  strategyIDs?: string[];
  /** Chave de idempotência: evita creditar duas vezes o mesmo reenvio. */
  dedupeKey?: string;
}

export interface OutcomeAttributionResult {
  outcomeID: string;
  noteIDs: string[];
  checklistIDs: string[];
  strategyIDs: string[];
  retrievalEvents: number;
}

function utilityValue(helpful: number, harmful: number, neutral: number): number {
  const total = helpful + harmful + neutral;
  if (total <= 0) return 0;
  return Number(((helpful - harmful) / total).toFixed(3));
}

/**
 * Links memories retrieved during the latest attempt window of a step to its outcome
 * and updates bounded utility counters (completed=helpful, failed=harmful, blocked=neutral).
 * It records correlation evidence only; it never promotes/edits memories or canonical state.
 */
export function attributeStepOutcome(store: Store, input: OutcomeAttributionInput): OutcomeAttributionResult {
  const ts = now();
  // Reenvio idempotente: o crédito já foi concedido, apenas restitui a atribuição anterior.
  if (input.dedupeKey) {
    const prior = store.get<{
      id: string;
      note_ids: string;
      checklist_ids: string;
      strategy_ids: string;
    }>(
      "SELECT id, note_ids, checklist_ids, strategy_ids FROM memory_outcomes WHERE project_id = ? AND plan_id = ? AND step_id = ? AND dedupe_key = ? LIMIT 1",
      [input.projectID, input.planID, input.stepID, input.dedupeKey],
    );
    if (prior) {
      return {
        outcomeID: prior.id,
        noteIDs: parseList(prior.note_ids),
        checklistIDs: parseList(prior.checklist_ids),
        strategyIDs: parseList(prior.strategy_ids),
        retrievalEvents: 0,
      };
    }
  }
  const step = store.get<{ created_at: number }>("SELECT created_at FROM plan_steps WHERE id = ? AND project_id = ?", [
    input.stepID,
    input.projectID,
  ]);
  const attempt = store.get<{ id: string; started_at: number }>(
    "SELECT id, started_at FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    [input.projectID, input.planID, input.stepID],
  );
  const attemptID = (input.attemptID ?? attempt?.id ?? "").trim();
  const minTs = Math.max(0, attempt?.started_at ?? step?.created_at ?? 0);
  const events = store.all<{ note_ids: string; checklist_ids: string }>(
    `SELECT note_ids, checklist_ids FROM retrieval_usage
      WHERE project_id = ? AND created_at >= ? AND (step_id = ? OR step_id = '' OR step_id IS NULL)
      ORDER BY created_at DESC LIMIT 200`,
    [input.projectID, minTs, input.stepID],
  );
  const noteIDs = new Set<string>();
  const checklistIDs = new Set<string>();
  for (const event of events) {
    for (const id of parseList(event.note_ids)) noteIDs.add(id);
    for (const id of parseList(event.checklist_ids)) checklistIDs.add(id);
  }
  const outcomeID = randomId("out");
  const noteList = [...noteIDs];
  const checklistList = [...checklistIDs];
  // Apenas estratégias declaradas como efetivamente aplicadas recebem crédito (nunca recomendações por si sós).
  const strategyList = [...new Set((input.strategyIDs ?? []).filter((id) => typeof id === "string" && id))];
  store.tx(() => {
    store.run(
      `INSERT INTO memory_outcomes(id, project_id, plan_id, step_id, session_id, outcome, note_ids, checklist_ids, strategy_ids, dedupe_key, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        outcomeID,
        input.projectID,
        input.planID,
        input.stepID,
        input.sessionID ?? null,
        input.outcome,
        JSON.stringify(noteList),
        JSON.stringify(checklistList),
        JSON.stringify(strategyList),
        input.dedupeKey ?? null,
        ts,
      ],
    );
    const bump = (entityType: string, entityID: string) => {
      const existing = store.get<{ helpful: number; harmful: number; neutral: number }>(
        "SELECT helpful, harmful, neutral FROM memory_utility WHERE project_id = ? AND entity_type = ? AND entity_id = ?",
        [input.projectID, entityType, entityID],
      );
      const helpful = (existing?.helpful ?? 0) + (input.outcome === "completed" ? 1 : 0);
      const harmful = (existing?.harmful ?? 0) + (input.outcome === "failed" ? 1 : 0);
      const neutral = (existing?.neutral ?? 0) + (input.outcome === "blocked" ? 1 : 0);
      const score = utilityValue(helpful, harmful, neutral);
      store.run(
        `INSERT INTO memory_utility(project_id, entity_type, entity_id, helpful, harmful, neutral, score, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, entity_type, entity_id) DO UPDATE SET
           helpful = excluded.helpful, harmful = excluded.harmful, neutral = excluded.neutral,
           score = excluded.score, updated_at = excluded.updated_at`,
        [input.projectID, entityType, entityID, helpful, harmful, neutral, score, ts],
      );
    };
    for (const id of noteList) bump("note", id);
    for (const id of checklistList) bump("checklist", id);
  });
  for (const strategyID of strategyList) {
    applyStrategyOutcome(store, {
      strategyID,
      projectID: input.projectID,
      planID: input.planID,
      stepID: input.stepID,
      attemptID: attemptID || null,
      outcome: input.outcome,
      evidence: `${input.outcome}:${outcomeID}`,
      measured: true,
    });
  }
  return { outcomeID, noteIDs: noteList, checklistIDs: checklistList, strategyIDs: strategyList, retrievalEvents: events.length };
}

export interface MemoryUtilityView {
  entityType: string;
  entityID: string;
  helpful: number;
  harmful: number;
  neutral: number;
  score: number;
  updatedAt: number;
  statement?: string;
  type?: string;
  status?: string;
}

export function listMemoryUtility(store: Store, projectID: string, limit = 50): MemoryUtilityView[] {
  const rows = store.all<{
    entity_type: string;
    entity_id: string;
    helpful: number;
    harmful: number;
    neutral: number;
    score: number;
    updated_at: number;
    statement: string | null;
    type: string | null;
    status: string | null;
  }>(
    `SELECT u.entity_type, u.entity_id, u.helpful, u.harmful, u.neutral, u.score, u.updated_at,
            n.statement AS statement, n.type AS type, n.status AS status
       FROM memory_utility u LEFT JOIN notes n ON n.id = u.entity_id AND u.entity_type = 'note' AND n.valid = 1
      WHERE u.project_id = ?
      ORDER BY ABS(u.score) DESC, u.helpful DESC, u.harmful DESC, u.entity_id
      LIMIT ?`,
    [projectID, Math.max(1, Math.min(200, limit))],
  );
  return rows.map((row) => ({
    entityType: row.entity_type,
    entityID: row.entity_id,
    helpful: row.helpful,
    harmful: row.harmful,
    neutral: row.neutral,
    score: row.score,
    updatedAt: row.updated_at,
    ...(row.statement ? { statement: row.statement } : {}),
    ...(row.type ? { type: row.type } : {}),
    ...(row.status ? { status: row.status } : {}),
  }));
}

export function listMemoryOutcomes(store: Store, projectID: string, limit = 50): Array<Record<string, unknown>> {
  return store
    .all<{
      id: string;
      plan_id: string;
      step_id: string;
      session_id: string | null;
      outcome: string;
      note_ids: string;
      checklist_ids: string;
      strategy_ids: string;
      created_at: number;
    }>(
      "SELECT id, plan_id, step_id, session_id, outcome, note_ids, checklist_ids, strategy_ids, created_at FROM memory_outcomes WHERE project_id = ? ORDER BY created_at DESC LIMIT ?",
      [projectID, Math.max(1, Math.min(200, limit))],
    )
    .map((row) => ({
      id: row.id,
      planID: row.plan_id,
      stepID: row.step_id,
      sessionID: row.session_id,
      outcome: row.outcome,
      noteIDs: parseList(row.note_ids),
      checklistIDs: parseList(row.checklist_ids),
      strategyIDs: parseList(row.strategy_ids),
      createdAt: row.created_at,
    }));
}
