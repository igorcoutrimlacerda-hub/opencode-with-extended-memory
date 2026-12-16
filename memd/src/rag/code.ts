import { posix } from "node:path";
import { buildFtsQuery, estimateTokens } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

function compact(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function retrieveCode(ctx: RagContext): RetrievedItem[] {
  const match = buildFtsQuery(ctx.query, 12);
  if (!match) return [];
  try {
    const rows = ctx.store.all<{
      id: string;
      path: string;
      symbol: string;
      kind: string;
      language: string;
      start_line: number;
      end_line: number;
      content: string;
      rank: number;
    }>(
      `SELECT c.id, c.path, c.symbol, c.kind, c.language, c.start_line, c.end_line, c.content,
              bm25(code_chunks_fts, 0.0, 2.0, 4.0, 3.0) AS rank
         FROM code_chunks_fts
         JOIN code_chunks c ON c.id = code_chunks_fts.chunk_id
        WHERE code_chunks_fts MATCH ? AND c.project_id = ?
        ORDER BY rank LIMIT 6`,
      [match, ctx.projectID],
    );
    return rows.map((row, index) => {
      const text = `- ${row.path}:${row.start_line}-${row.end_line} [${row.kind}${row.symbol && row.symbol !== "(arquivo)" ? ` ${row.symbol}` : ""}] ${compact(row.content, 420)}`;
      const dir = posix.dirname(row.path);
      return {
        channel: "code",
        entityType: "code_chunk",
        entityID: row.id,
        title: `${row.path}:${row.start_line} ${row.symbol}`,
        text,
        score: 1 / (index + 1),
        pointers: { files: [row.path], modulePaths: [dir === "." ? "." : dir] },
        authority: "observado",
        validation: "suportada",
        status: "confirmada",
        estimatedTokens: estimateTokens(text) + 6,
        metadata: { language: row.language },
      };
    });
  } catch {
    return [];
  }
}
