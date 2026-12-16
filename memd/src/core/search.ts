import type { NoteRow, SlotRow, Store } from "../db.ts";
import { buildFtsQuery, now } from "../util.ts";
import { vectorSearch } from "./embeddings.ts";
import type { NoteType, SearchHit, SearchOptions } from "./types.ts";

function boost(note: NoteRow, projectID: string, ts: number): number {
  let value = 1;
  value *= note.status === "confirmada" ? 1.35 : 0.55;
  value *= note.project_id === projectID ? 1.15 : 1;
  value *= 1 + (0.25 * Math.min(note.confirmations, 3)) / 3;
  value *= 1 + (0.15 * Math.min(note.use_count, 5)) / 5;
  value *= 0.7 + 0.6 * note.importance;
  const ageDays = Math.max(0, (ts - note.updated_at) / 86_400_000);
  value *= 0.9 + 0.3 * Math.exp(-ageDays / 120);
  return value;
}

function ftsNotes(
  store: Store,
  options: Required<Pick<SearchOptions, "projectID" | "query" | "includeHypotheses" | "includeGlobal" | "limit">> &
    Pick<SearchOptions, "type">,
): Array<{ note: NoteRow; rank: number }> {
  const match = buildFtsQuery(options.query);
  if (!match) return [];
  const where: string[] = ["n.valid = 1"];
  const params: Array<string | number> = [match];
  if (options.includeGlobal) where.push("(n.project_id = ? OR n.scope = 'global')");
  else where.push("n.project_id = ?");
  params.push(options.projectID);
  if (!options.includeHypotheses) where.push("n.status = 'confirmada'");
  if (options.type) {
    where.push("n.type = ?");
    params.push(options.type);
  }
  params.push(options.limit * 4);
  const sql = `
    SELECT n.*, bm25(notes_fts, 0.0, 4.0, 1.0) AS fts_rank
      FROM notes_fts
      JOIN notes n ON n.id = notes_fts.note_id
     WHERE notes_fts MATCH ? AND ${where.join(" AND ")}
     ORDER BY fts_rank
     LIMIT ?`;
  try {
    return store.all<NoteRow & { fts_rank: number }>(sql, params).map((row) => ({ note: row, rank: row.fts_rank }));
  } catch {
    return likeNotes(store, options);
  }
}

function likeNotes(
  store: Store,
  options: Required<Pick<SearchOptions, "projectID" | "query" | "includeHypotheses" | "includeGlobal" | "limit">> &
    Pick<SearchOptions, "type">,
): Array<{ note: NoteRow; rank: number }> {
  const terms = buildFtsQuery(options.query)
    .replaceAll('"', "")
    .replaceAll("*", "")
    .split(" OR ")
    .filter(Boolean);
  if (terms.length === 0) return [];
  const where: string[] = ["n.valid = 1"];
  const params: Array<string | number> = [];
  if (options.includeGlobal) where.push("(n.project_id = ? OR n.scope = 'global')");
  else where.push("n.project_id = ?");
  params.push(options.projectID);
  if (!options.includeHypotheses) where.push("n.status = 'confirmada'");
  if (options.type) {
    where.push("n.type = ?");
    params.push(options.type);
  }
  for (const term of terms) {
    where.push("(n.statement LIKE ? OR n.evidence LIKE ? OR COALESCE(a.aliases, '') LIKE ?)");
    params.push(`%${term}%`, `%${term}%`, `%${term}%`);
  }
  params.push(options.limit * 2);
  return store
    .all<NoteRow>(
      `SELECT n.* FROM notes n LEFT JOIN note_aliases a ON a.note_id = n.id WHERE ${where.join(" AND ")} LIMIT ?`,
      params,
    )
    .map((note, index) => ({ note, rank: index }));
}

export function searchNotes(store: Store, options: SearchOptions): SearchHit[] {
  const limit = options.limit ?? 12;
  const includeGlobal = options.includeGlobal ?? true;
  const includeHypotheses = options.includeHypotheses ?? true;
  const base = ftsNotes(store, {
    projectID: options.projectID,
    query: options.query,
    includeHypotheses,
    includeGlobal,
    limit,
    type: options.type,
  });
  const ts = now();
  const scores = new Map<string, number>();
  base.forEach((hit, index) => {
    // Reciprocal-rank fusion with a smooth decay: a confirmed note ranked a few
    // positions below a competing hypothesis should still beat it.
    scores.set(hit.note.id, (1 / (60 + index)) * boost(hit.note, options.projectID, ts));
  });

  if (options.hybrid) {
    const vec = vectorSearch(store, options.projectID, options.query, 512, includeGlobal, limit * 3);
    vec.forEach((hit, index) => {
      const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [hit.noteID]);
      if (!note) return;
      if (!includeHypotheses && note.status !== "confirmada") return;
      if (options.type && note.type !== options.type) return;
      const rrf = 1 / (60 + index + 1);
      const current = scores.get(hit.noteID) ?? 0;
      scores.set(hit.noteID, current + rrf * boost(note, options.projectID, ts));

    });
  }

  const notes: SearchHit[] = [];
  for (const [id, score] of scores) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id]);
    if (note) notes.push({ note, score });
  }
  notes.sort((a, b) => b.score - a.score);
  return notes.slice(0, limit);
}

export function searchSlots(store: Store, projectID: string, query: string, limit = 5): SlotRow[] {
  const match = buildFtsQuery(query);
  if (!match) return [];
  try {
    return store.all<SlotRow>(
      `SELECT s.* FROM slots_fts JOIN slots s ON s.id = slots_fts.slot_id
        WHERE slots_fts MATCH ? AND s.project_id = ?
        ORDER BY bm25(slots_fts, 0.0, 3.0, 1.0, 1.0)
        LIMIT ?`,
      [match, projectID, limit],
    );
  } catch {
    return [];
  }
}

export interface ReflexResult {
  notes: SearchHit[];
  slots: SlotRow[];
}

/** Fast local search at prompt admission. Deterministic, no model, target < 100 ms. */
export function reflex(store: Store, projectID: string, text: string, hybrid = false): ReflexResult {
  const notes = searchNotes(store, {
    projectID,
    query: text,
    limit: 10,
    includeHypotheses: true,
    includeGlobal: true,
    hybrid,
  });
  const slots = searchSlots(store, projectID, text, 4);
  return { notes, slots };
}

export function markNotesUsed(store: Store, ids: string[], ts = now()): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  store.run(`UPDATE notes SET use_count = use_count + 1, last_used_at = ? WHERE id IN (${placeholders})`, [ts, ...ids]);
}
