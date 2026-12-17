import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { now } from "./util.ts";

/** Coalesces snapshot refresh requests into a single debounced job per project. */
export function maybeScheduleSnapshotRefresh(
  store: Store,
  projectID: string,
  config?: Config,
  delayOverride?: number,
): boolean {
  if (config?.snapshot?.enabled === false) return false;
  const ts = now();
  const delay = Math.max(0, delayOverride ?? config?.snapshot?.refreshDebounceMs ?? 2000);
  const runAfter = ts + delay;
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente' LIMIT 1",
    [projectID],
  );
  if (pending) {
    store.run("UPDATE jobs SET run_after = ?, updated_at = ? WHERE id = ?", [runAfter, ts, pending.id]);
    return true;
  }
  const running = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'rodando' LIMIT 1",
    [projectID],
  );
  if (running) {
    // COR-07: execução em andamento não descarta o pedido; agenda um rerun pendente coalescido.
    store.enqueue({ kind: "snapshot_refresh", projectID, payload: { rerun: true }, runAfter });
    return true;
  }
  store.enqueue({ kind: "snapshot_refresh", projectID, payload: {}, runAfter });
  return true;
}
