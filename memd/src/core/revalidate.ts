import type { NoteRow, Store } from "../db.ts";
import { gitChangedFiles, gitWorkingTreeDirty, now } from "../util.ts";

export interface Staleness {
  stale: boolean;
  checked: boolean;
}

export function checkStale(
  store: Store,
  note: NoteRow,
  directory: string,
  head: string,
  budget: { remaining: number },
): Staleness {
  if (budget.remaining <= 0) return { stale: false, checked: false };
  const files = store.all<{ path: string; commit_sha: string }>("SELECT path, commit_sha FROM note_files WHERE note_id = ?", [
    note.id,
  ]);
  if (files.length === 0) return { stale: false, checked: false };
  const paths = files.map((file) => file.path);
  // Working-tree changes are not tied to HEAD; never trust a HEAD-only cache while files are dirty.
  if (gitWorkingTreeDirty(directory, paths)) return { stale: true, checked: true };
  const cached = store.get<{ changed: number | null }>(
    "SELECT changed FROM revalidate_cache WHERE note_id = ? AND head_sha = ?",
    [note.id, head],
  );
  if (cached) return { stale: cached.changed === 1, checked: true };
  budget.remaining--;
  const commit = files.find((file) => file.commit_sha)?.commit_sha ?? "";
  const changed = gitChangedFiles(directory, commit, paths);
  if (changed === undefined) return { stale: false, checked: false };
  store.run(
    "INSERT INTO revalidate_cache(note_id, head_sha, changed, checked_at) VALUES(?, ?, ?, ?) ON CONFLICT(note_id, head_sha) DO UPDATE SET changed = excluded.changed, checked_at = excluded.checked_at",
    [note.id, head, changed ? 1 : 0, now()],
  );
  return { stale: changed, checked: true };
}

export function revalidateProject(store: Store, projectID: string, directory: string, head: string): { checked: number; stale: number } {
  const notes = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND id IN (SELECT note_id FROM note_files)",
    [projectID],
  );
  let checked = 0;
  let stale = 0;
  for (const note of notes) {
    const result = checkStale(store, note, directory, head, { remaining: 1 });
    if (result.checked) checked++;
    if (result.stale) stale++;
  }
  return { checked, stale };
}

export function staleFromCache(store: Store, noteID: string, head: string): boolean {
  if (!head) return false;
  const row = store.get<{ changed: number | null }>(
    "SELECT changed FROM revalidate_cache WHERE note_id = ? AND head_sha = ?",
    [noteID, head],
  );
  return row?.changed === 1;
}
