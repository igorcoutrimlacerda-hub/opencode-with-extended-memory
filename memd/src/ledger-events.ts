import type { Store } from "./db.ts";
import { now, randomId, redact } from "./util.ts";

export interface LedgerEventInput {
  projectID: string;
  sessionID?: string | null;
  kind: string;
  entityType?: string;
  entityID?: string;
  payload?: unknown;
  delayMs?: number;
}

export function recordLedgerEvent(store: Store, input: LedgerEventInput): string {
  const id = randomId("evt");
  const ts = now();
  let payload = "{}";
  try {
    payload = redact(JSON.stringify(input.payload ?? {}));
  } catch {
    payload = "{}";
  }
  store.run(
    `INSERT INTO ledger_events(id, project_id, session_id, ts, kind, entity_type, entity_id, payload, status, attempts, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pendente', 0, ?, ?)`,
    [
      id,
      input.projectID,
      input.sessionID ?? null,
      ts,
      input.kind,
      input.entityType ?? "",
      input.entityID ?? "",
      payload,
      ts,
      ts,
    ],
  );
  scheduleLedgerCommit(store, input.projectID, input.delayMs);
  return id;
}

/** Coalesces events into a single pending ledger_commit job per project. */
export function scheduleLedgerCommit(store: Store, projectID: string, delayMs = 2000): void {
  const ts = now();
  const runAfter = ts + Math.max(0, delayMs);
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'ledger_commit' AND project_id = ? AND state = 'pendente' LIMIT 1",
    [projectID],
  );
  if (pending) {
    store.run("UPDATE jobs SET run_after = ?, updated_at = ? WHERE id = ?", [runAfter, ts, pending.id]);
    return;
  }
  const running = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'ledger_commit' AND project_id = ? AND state = 'rodando' LIMIT 1",
    [projectID],
  );
  if (running) return;
  store.enqueue({ kind: "ledger_commit", projectID, payload: {}, runAfter });
}
