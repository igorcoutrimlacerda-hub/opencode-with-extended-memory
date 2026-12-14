import type { ChecklistRow, Store } from "../db.ts";
import { jaccard, normalizeWs, now, randomId } from "../util.ts";

export interface CheckBlock {
  id: string;
  trigger: string;
  instruction: string;
}

export function activeChecklist(store: Store, projectID: string, limit = 7): CheckBlock[] {
  return store
    .all<ChecklistRow>(
      "SELECT * FROM checklist WHERE project_id = ? AND status = 'ativa' ORDER BY confirmations DESC, applications DESC, updated_at DESC LIMIT ?",
      [projectID, limit],
    )
    .map((row) => ({ id: row.id, trigger: row.trigger, instruction: row.instruction }));
}

export function listChecklist(store: Store, projectID: string): ChecklistRow[] {
  return store.all<ChecklistRow>(
    "SELECT * FROM checklist WHERE project_id = ? ORDER BY status, confirmations DESC, updated_at DESC",
    [projectID],
  );
}

export interface ChecklistCandidate {
  trigger: string;
  instruction: string;
  evidence?: string;
  evidenceSlot?: string;
  conditions?: string;
}

export function candidateFromEpisode(
  store: Store,
  projectID: string,
  episodeID: string,
  candidate: ChecklistCandidate,
): ChecklistRow | undefined {
  const trigger = normalizeWs(candidate.trigger).slice(0, 240);
  const instruction = normalizeWs(candidate.instruction).slice(0, 300);
  if (trigger.length < 6 || instruction.length < 8) return undefined;
  const existing = store.all<ChecklistRow>("SELECT * FROM checklist WHERE project_id = ?", [projectID]);
  const found = existing.find(
    (row) =>
      jaccard(row.trigger, trigger) >= 0.7 ||
      jaccard(row.instruction, instruction) >= 0.7 ||
      (row.trigger.toLowerCase().includes(trigger.toLowerCase()) && trigger.length > 12),
  );
  const ts = now();
  if (found) {
    store.run("UPDATE checklist SET confirmations = confirmations + 1, updated_at = ? WHERE id = ?", [ts, found.id]);
    store.run("INSERT OR IGNORE INTO checklist_episodes(checklist_id, episode_id) VALUES(?, ?)", [found.id, episodeID]);
    if (found.status === "candidata" && found.confirmations + 1 >= 2) approveChecklist(store, found.id);
    return store.get<ChecklistRow>("SELECT * FROM checklist WHERE id = ?", [found.id]);
  }
  const id = randomId("chk");
  store.run(
    `INSERT INTO checklist(id, project_id, trigger, instruction, status, evidence, evidence_slot, conditions,
                           confirmations, applications, failures_before, failures_after, created_at, updated_at)
     VALUES(?, ?, ?, ?, 'candidata', ?, ?, ?, 0, 0, 0, 0, ?, ?)`,
    [id, projectID, trigger, instruction, candidate.evidence ?? null, candidate.evidenceSlot ?? null, candidate.conditions ?? null, ts, ts],
  );
  store.run("INSERT OR IGNORE INTO checklist_episodes(checklist_id, episode_id) VALUES(?, ?)", [id, episodeID]);
  return store.get<ChecklistRow>("SELECT * FROM checklist WHERE id = ?", [id]);
}

function score(row: ChecklistRow): number {
  const before = row.failures_before || 0;
  const after = row.failures_after || 0;
  return row.confirmations * 2 + row.applications / 10 - (before > 0 && after >= before ? 1 : 0);
}

export function approveChecklist(store: Store, id: string): ChecklistRow | undefined {
  const row = store.get<ChecklistRow>("SELECT * FROM checklist WHERE id = ?", [id]);
  if (!row) return undefined;
  store.run("UPDATE checklist SET status = 'ativa', updated_at = ? WHERE id = ?", [now(), id]);
  const active = store.all<ChecklistRow>(
    "SELECT * FROM checklist WHERE project_id = ? AND status = 'ativa' ORDER BY updated_at DESC",
    [row.project_id],
  );
  if (active.length > 7) {
    const weakest = active.sort((a, b) => score(a) - score(b))[0];
    if (weakest) store.run("UPDATE checklist SET status = 'aposentada', updated_at = ? WHERE id = ?", [now(), weakest.id]);
  }
  return store.get<ChecklistRow>("SELECT * FROM checklist WHERE id = ?", [id]);
}

export function retireChecklist(store: Store, id: string): boolean {
  const result = store.run("UPDATE checklist SET status = 'aposentada', updated_at = ? WHERE id = ?", [now(), id]);
  return result.changes > 0;
}

export function recordApplication(store: Store, ids: string[]): void {
  for (const id of ids) {
    store.run("UPDATE checklist SET applications = applications + 1, updated_at = ? WHERE id = ?", [now(), id]);
  }
}

export function recordOutcome(store: Store, projectID: string, ids: string[], failed: boolean): void {
  for (const id of ids) {
    if (failed) {
      store.run("UPDATE checklist SET failures_after = failures_after + 1, updated_at = ? WHERE id = ?", [now(), id]);
    }
    const row = store.get<ChecklistRow>("SELECT * FROM checklist WHERE id = ? AND project_id = ?", [id, projectID]);
    if (!row) continue;
    // Retire a rule that was applied often and did not reduce the original failure.
    if (row.applications >= 5 && row.failures_after >= row.applications * 0.6) {
      retireChecklist(store, id);
    }
  }
}
