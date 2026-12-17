import { basename, resolve } from "node:path";
import type { ProjectRow, SessionRow, Store } from "../db.ts";
import { expandHome, now, workspaceIdentity } from "../util.ts";

export interface WorkspaceRow {
  id: string;
  project_id: string;
  directory: string;
  remote: string;
  created_at: number;
  updated_at: number;
}

export function ensureWorkspace(store: Store, projectID: string, directory: string, remote = ""): WorkspaceRow {
  const abs = resolve(expandHome(directory || "."));
  const id = workspaceIdentity(projectID, abs);
  const existing = store.get<WorkspaceRow>("SELECT * FROM project_workspaces WHERE id = ?", [id]);
  if (existing) {
    if (remote && existing.remote !== remote) {
      store.run("UPDATE project_workspaces SET remote = ?, updated_at = ? WHERE id = ?", [remote, now(), id]);
      return { ...existing, remote };
    }
    return existing;
  }
  const ts = now();
  store.run(
    "INSERT OR IGNORE INTO project_workspaces(id, project_id, directory, remote, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
    [id, projectID, abs, remote, ts, ts],
  );
  return store.get<WorkspaceRow>("SELECT * FROM project_workspaces WHERE id = ?", [id])!;
}

/** Resolve a cópia de trabalho efetiva para uma operação (sessão > workspace > diretório do projeto). */
export function resolveWorkspace(
  store: Store,
  projectID: string,
  input: { sessionID?: string | null; directory?: string; workspaceID?: string } = {},
): WorkspaceRow {
  if (input.workspaceID) {
    const row = store.get<WorkspaceRow>("SELECT * FROM project_workspaces WHERE id = ? AND project_id = ?", [input.workspaceID, projectID]);
    if (row) return row;
  }
  let directory = input.directory;
  if (!directory && input.sessionID) {
    const session = store.get<SessionRow>("SELECT * FROM sessions WHERE id = ? AND project_id = ?", [input.sessionID, projectID]);
    if (session?.directory) directory = session.directory;
    else if (session?.workspace_id) {
      const ws = store.get<WorkspaceRow>("SELECT * FROM project_workspaces WHERE id = ?", [session.workspace_id]);
      if (ws) directory = ws.directory;
    }
  }
  if (!directory) {
    const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
    directory = project?.directory ?? ".";
  }
  return ensureWorkspace(store, projectID, directory, store.get<ProjectRow>("SELECT remote FROM projects WHERE id = ?", [projectID])?.remote ?? "");
}

export interface ProjectInput {
  id: string;
  directory: string;
  remote?: string;
}

export function ensureProject(store: Store, input: ProjectInput): ProjectRow {
  const existing = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [input.id]);
  if (existing) {
    ensureWorkspace(store, input.id, input.directory, input.remote ?? existing.remote);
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
  ensureWorkspace(store, input.id, input.directory, input.remote ?? "");
  return store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [input.id])!;
}

export function getProject(store: Store, id: string): ProjectRow | undefined {
  return store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [id]);
}

/** Rejeita sessão já existente vinculada a outro projeto (fronteira de sessão/projeto — SEC-03). */
export function assertSessionProject(store: Store, sessionID: string | null | undefined, projectID: string): void {
  if (!sessionID) return;
  const row = store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", [sessionID]);
  if (row && row.project_id !== projectID) {
    throw new Error("session_projeto_divergente");
  }
}

export function ensureSession(store: Store, input: { sessionID: string; projectID: string; directory: string }): SessionRow {
  const existing = store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [input.sessionID]);
  if (existing) {
    if (existing.project_id !== input.projectID) {
      throw new Error("session_projeto_divergente");
    }
    if (!existing.workspace_id) {
      const ws = ensureWorkspace(store, input.projectID, existing.directory || input.directory);
      store.run("UPDATE sessions SET workspace_id = ? WHERE id = ?", [ws.id, existing.id]);
      return { ...existing, workspace_id: ws.id };
    }
    return existing;
  }
  const ws = ensureWorkspace(store, input.projectID, input.directory);
  store.run("INSERT INTO sessions(id, project_id, directory, workspace_id, created_at) VALUES(?, ?, ?, ?, ?)", [
    input.sessionID,
    input.projectID,
    input.directory,
    ws.id,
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
