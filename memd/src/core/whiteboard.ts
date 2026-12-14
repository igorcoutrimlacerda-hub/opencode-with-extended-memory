import type { Store } from "../db.ts";
import { now } from "../util.ts";

export interface BoardRow {
  content: string;
  version: number;
  updated_at: number;
}

export function getBoard(store: Store, projectID: string, sessionID: string): BoardRow | undefined {
  return store.get<BoardRow>(
    "SELECT content, version, updated_at FROM whiteboard WHERE project_id = ? AND session_id = ?",
    [projectID, sessionID],
  );
}

export function putBoard(store: Store, projectID: string, sessionID: string, content: string): BoardRow {
  const ts = now();
  const current = getBoard(store, projectID, sessionID);
  const version = (current?.version ?? 0) + 1;
  store.run(
    `INSERT INTO whiteboard(project_id, session_id, version, content, updated_at) VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(project_id, session_id) DO UPDATE SET version = excluded.version, content = excluded.content, updated_at = excluded.updated_at`,
    [projectID, sessionID, version, content.slice(0, 12_000), ts],
  );
  return { content, version, updated_at: ts };
}

export function clearBoard(store: Store, projectID: string, sessionID: string): void {
  store.run("DELETE FROM whiteboard WHERE project_id = ? AND session_id = ?", [projectID, sessionID]);
}
