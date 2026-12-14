import { basename } from "node:path";
import type { ProjectRow, SessionRow, Store } from "../db.ts";
import { now } from "../util.ts";

export interface ProjectInput {
  id: string;
  directory: string;
  remote?: string;
}

export function ensureProject(store: Store, input: ProjectInput): ProjectRow {
  const existing = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [input.id]);
  if (existing) {
    if (existing.directory !== input.directory || (input.remote && existing.remote !== input.remote)) {
      store.run("UPDATE projects SET directory = ?, remote = ? WHERE id = ?", [
        input.directory,
        input.remote ?? existing.remote,
        input.id,
      ]);
      return { ...existing, directory: input.directory, remote: input.remote ?? existing.remote };
    }
    return existing;
  }
  store.run(
    "INSERT INTO projects(id, directory, remote, name, excluded, created_at) VALUES(?, ?, ?, ?, 0, ?)",
    [input.id, input.directory, input.remote ?? "", basename(input.directory), now()],
  );
  return store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [input.id])!;
}

export function getProject(store: Store, id: string): ProjectRow | undefined {
  return store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [id]);
}

export function ensureSession(store: Store, input: { sessionID: string; projectID: string; directory: string }): SessionRow {
  const existing = store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [input.sessionID]);
  if (existing) return existing;
  store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [
    input.sessionID,
    input.projectID,
    input.directory,
    now(),
  ]);
  return store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [input.sessionID])!;
}

export function getSession(store: Store, id: string): SessionRow | undefined {
  return store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [id]);
}

/** A frozen stable block is the cache anchor; any explicit memory change rebuilds it next call. */
export function invalidateStable(store: Store, projectID: string): void {
  store.run("UPDATE sessions SET stable_text = NULL, stable_hash = NULL, stable_tokens = NULL WHERE project_id = ?", [
    projectID,
  ]);
}

export function isExcluded(directory: string, exclude: string[]): boolean {
  const normalized = directory.replace(/\/+$/, "");
  return exclude.some((entry) => {
    const cleaned = entry.replace(/\/+$/, "");
    return cleaned.length > 0 && (normalized === cleaned || normalized.startsWith(cleaned + "/"));
  });
}

export function touchSessionTurn(store: Store, sessionID: string, ts = now()): void {
  store.run("UPDATE sessions SET last_turn_at = ? WHERE id = ?", [ts, sessionID]);
}
