import type { NoteRow } from "../db.ts";
import { searchNotes } from "../core/search.ts";
import { checkStale } from "../core/revalidate.ts";
import { estimateTokens } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

function shorten(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function formatNoteLine(store: RagContext["store"], note: NoteRow, stale: boolean): string {
  // SEC-06: tool-origin notes render as hypotheses requiring revalidation.
  const toolOrigin = note.evidence_type === "ferramenta";
  const prefix = note.status === "hipotese" || toolOrigin ? `[hipótese|${note.type}] ` : `[${note.type}] `;
  const files = store.all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ? ORDER BY path LIMIT 2", [note.id]).map((r) => r.path);
  const extra = (store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_files WHERE note_id = ?", [note.id])?.n ?? 0) - files.length;
  const filesPart = files.length ? ` (${files.join(", ")}${extra > 0 ? ` +${extra}` : ""})` : "";
  const flag = stale ? " [revalidar]" : toolOrigin ? " [revalidar: origem ferramenta]" : "";
  return `- ${prefix}${shorten(note.statement)}${filesPart}${flag}`;
}

export function retrieveSemantic(ctx: RagContext): RetrievedItem[] {
  const { store, config, projectID, projectDir, query } = ctx;
  let notes: NoteRow[] = [];
  if (ctx.reflexNoteIDs && ctx.reflexNoteIDs.length > 0) {
    notes = ctx.reflexNoteIDs
      .map((id) => store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]))
      .filter((note): note is NoteRow => Boolean(note));
  }
  if (notes.length === 0 && query) {
    notes = searchNotes(store, {
      projectID,
      query,
      includeHypotheses: true,
      includeGlobal: true,
      limit: 12,
      hybrid: ctx.hybrid ?? false,
    }).map((hit) => hit.note);
  }
  const maxHypotheses = Math.max(0, config.injection.maxHypotheses ?? 2);
  const staleBudget = { remaining: 10 };
  const items: RetrievedItem[] = [];
  let hypotheses = 0;
  for (const note of notes.slice(0, 12)) {
    if (ctx.stableText?.includes(note.statement)) continue;
    if (note.status === "hipotese" && hypotheses >= maxHypotheses) continue;
    const stale = checkStale(store, note, projectDir, ctx.head ?? "", staleBudget).stale;
    const line = formatNoteLine(store, note, stale);
    items.push({
      channel: "semantic",
      entityType: "note",
      entityID: note.id,
      title: note.statement.slice(0, 120),
      text: line,
      score: 1 / (items.length + 1),
      pointers: { noteIDs: [note.id] },
      authority: note.authority,
      validation: note.validation,
      status: note.status,
      stale,
      estimatedTokens: estimateTokens(line) + 6,
      metadata: { type: note.type },
    });
    if (note.status === "hipotese") hypotheses++;
  }
  return items;
}
