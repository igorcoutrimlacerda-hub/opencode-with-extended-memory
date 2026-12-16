import { buildFtsQuery, estimateTokens } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

function compact(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function retrieveDocument(ctx: RagContext): RetrievedItem[] {
  const match = buildFtsQuery(ctx.query, 12);
  if (!match) return [];
  try {
    const rows = ctx.store.all<{
      id: string;
      path: string;
      heading: string;
      content: string;
      position: number;
      rank: number;
    }>(
      `SELECT c.id, c.path, c.heading, c.content, c.position,
              bm25(document_chunks_fts, 0.0, 3.0, 4.0, 2.0) AS rank
         FROM document_chunks_fts
         JOIN document_chunks c ON c.id = document_chunks_fts.chunk_id
        WHERE document_chunks_fts MATCH ? AND c.project_id = ?
        ORDER BY rank LIMIT 6`,
      [match, ctx.projectID],
    );
    return rows.map((row, index) => {
      const source = row.heading ? `${row.path}#${row.heading}` : row.path;
      const text = `- ${source}: ${compact(row.content, 360)}`;
      return {
        channel: "document",
        entityType: "document_chunk",
        entityID: row.id,
        title: `${source} (${row.position})`,
        text,
        score: 1 / (index + 1),
        pointers: { files: [row.path] },
        authority: "observado",
        validation: "suportada",
        status: "confirmada",
        estimatedTokens: estimateTokens(text) + 6,
      };
    });
  } catch {
    return [];
  }
}
