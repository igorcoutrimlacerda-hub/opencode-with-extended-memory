import type { Store, TaskRow } from "../db.ts";
import { jaccard, normalizeWs, now, randomId } from "../util.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { maybeScheduleSnapshotRefresh } from "../snapshot-scheduler.ts";
import type { TaskProposal } from "./types.ts";

const STATES = new Set(["aberta", "concluida", "descartada"]);

export function openTasks(store: Store, projectID: string, limit = 12): TaskRow[] {
  return store.all<TaskRow>(
    "SELECT * FROM tasks WHERE project_id = ? AND state = 'aberta' ORDER BY updated_at DESC LIMIT ?",
    [projectID, limit],
  );
}

export function upsertTask(store: Store, projectID: string, proposal: TaskProposal, slotID?: string | null): TaskRow {
  const title = normalizeWs(proposal.title).slice(0, 200);
  if (!title) throw new Error("titulo_vazio");
  const state = proposal.state && STATES.has(proposal.state) ? proposal.state : "aberta";
  const ts = now();
  let created = false;
  let task = proposal.id ? store.get<TaskRow>("SELECT * FROM tasks WHERE id = ? AND project_id = ?", [proposal.id, projectID]) : undefined;
  if (!task) {
    const existing = store.all<TaskRow>(
      "SELECT * FROM tasks WHERE project_id = ? AND state = 'aberta' ORDER BY updated_at DESC LIMIT 100",
      [projectID],
    );
    task = existing.find((row) => jaccard(row.title, title) >= 0.8);
  }
  if (task) {
    store.run("UPDATE tasks SET title = ?, state = ?, next_steps = COALESCE(?, next_steps), detail = COALESCE(?, detail), updated_at = ?, closed_at = ? WHERE id = ?", [
      title || task.title,
      state,
      proposal.next_steps ?? null,
      proposal.detail ?? null,
      ts,
      state === "aberta" ? null : ts,
      task.id,
    ]);
    task = store.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", [task.id])!;
  } else {
    created = true;
    const id = randomId("task");
    store.run(
      "INSERT INTO tasks(id, project_id, title, state, next_steps, detail, source, created_at, updated_at, closed_at) VALUES(?, ?, ?, ?, ?, ?, 'extrator', ?, ?, ?)",
      [id, projectID, title, state, proposal.next_steps ?? null, proposal.detail ?? null, ts, ts, state === "aberta" ? null : ts],
    );
    task = store.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", [id])!;
  }
  if (slotID) store.run("INSERT OR IGNORE INTO task_slots(task_id, slot_id) VALUES(?, ?)", [task.id, slotID]);
  recordLedgerEvent(store, {
    projectID,
    kind: created ? "task.created" : "task.updated",
    entityType: "task",
    entityID: task.id,
    payload: { taskID: task.id, title: task.title, state: task.state, nextSteps: task.next_steps },
  });
  maybeScheduleSnapshotRefresh(store, projectID);
  return task;
}

export function updateTask(
  store: Store,
  projectID: string,
  input: { id?: string; title?: string; state?: string; next_steps?: string },
  slotID?: string | null,
): TaskRow | undefined {
  if (input.id) {
    const task = store.get<TaskRow>("SELECT * FROM tasks WHERE id = ? AND project_id = ?", [input.id, projectID]);
    if (!task) return undefined;
    const state = input.state && STATES.has(input.state) ? input.state : task.state;
    store.run("UPDATE tasks SET title = ?, state = ?, next_steps = ?, updated_at = ?, closed_at = ? WHERE id = ?", [
      input.title ? normalizeWs(input.title).slice(0, 200) : task.title,
      state,
      input.next_steps ?? task.next_steps,
      now(),
      state === "aberta" ? null : (task.closed_at ?? now()),
      task.id,
    ]);
    const updated = store.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", [task.id])!;
    recordLedgerEvent(store, {
      projectID,
      kind: "task.updated",
      entityType: "task",
      entityID: updated.id,
      payload: { taskID: updated.id, title: updated.title, state: updated.state, nextSteps: updated.next_steps },
    });
    maybeScheduleSnapshotRefresh(store, projectID);
    return updated;
  }
  if (!input.title) return undefined;
  return upsertTask(
    store,
    projectID,
    { title: input.title, state: (input.state as TaskProposal["state"]) ?? "aberta", next_steps: input.next_steps },
    slotID,
  );
}
