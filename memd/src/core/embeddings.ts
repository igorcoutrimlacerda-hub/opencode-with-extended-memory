import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import type { NoteRow } from "../db.ts";
import { canonicalTerm, contentTerms, now, sha1 } from "../util.ts";
import { isExternalProcessingAllowed } from "./privacy.ts";

const MODEL = "hash-v2";
export type EmbeddingMode = "off" | "hash" | "semantic-local";

function fnv1a(text: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function hashEmbedding(text: string, dim: number): Float32Array {
  const vec = new Float32Array(dim);
  const terms = contentTerms(text, 400);
  for (const term of terms) {
    const canonical = canonicalTerm(term);
    const idx = fnv1a(canonical) % dim;
    const sign = (fnv1a(canonical, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * (1 + Math.log(1 + canonical.length / 4));
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < dim; i++) vec[i] = vec[i]! / norm;
  return vec;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(0));
}

function fromBlob(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

export function noteEmbeddingText(note: Pick<NoteRow, "statement" | "evidence">): string {
  return `${note.statement}\n${note.evidence}`;
}

export function ensureEmbedding(store: Store, note: NoteRow, mode: EmbeddingMode, dim: number): void {
  if (mode === "off") return;
  // semantic-local is upgraded asynchronously by the semantic_embed job; hash-v2 is the safe fallback.
  const vec = hashEmbedding(noteEmbeddingText(note), dim);
  store.run(
    "INSERT INTO embeddings(note_id, dim, vec, model, updated_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(note_id) DO UPDATE SET dim = excluded.dim, vec = excluded.vec, model = excluded.model, updated_at = excluded.updated_at",
    [note.id, dim, toBlob(vec), MODEL, Date.now()],
  );
}

export function removeEmbedding(store: Store, noteID: string): void {
  store.run("DELETE FROM embeddings WHERE note_id = ?", [noteID]);
}

export function reembedNotes(store: Store, mode: EmbeddingMode, dim: number): number {
  if (mode !== "hash") return 0;
  const notes = store.all<NoteRow>(
    `SELECT n.* FROM notes n LEFT JOIN embeddings e ON e.note_id = n.id
      WHERE n.valid = 1 AND (e.note_id IS NULL OR e.model != ? OR e.dim != ?)`,
    [MODEL, dim],
  );
  for (const note of notes) ensureEmbedding(store, note, mode, dim);
  return notes.length;
}

export async function embedTextSemantic(config: Config, text: string): Promise<Float32Array | undefined> {
  const emb = config.embeddings;
  if (emb.provider === "ollama") {
    const base = emb.baseURL.replace(/\/+$/, "");
    const post = async (path: string, body: unknown): Promise<Float32Array | undefined> => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(emb.timeoutMs ?? 15_000),
      });
      if (!res.ok) return undefined;
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const vectors = Array.isArray(json.embeddings) ? (json.embeddings as number[][]) : Array.isArray(json.embedding) ? [json.embedding as number[]] : [];
      const vec = vectors[0];
      return Array.isArray(vec) && vec.length > 0 ? new Float32Array(vec) : undefined;
    };
    try {
      return (await post("/api/embed", { model: emb.model, input: text })) ?? (await post("/api/embeddings", { model: emb.model, prompt: text }));
    } catch {
      return undefined;
    }
  }
  try {
    const base = emb.baseURL.replace(/\/+$/, "");
    const res = await fetch(`${base}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: emb.model, input: text }),
      signal: AbortSignal.timeout(emb.timeoutMs ?? 15_000),
    });
    if (!res.ok) return undefined;
    const json = (await res.json().catch(() => ({}))) as { data?: Array<{ embedding?: number[] }> };
    const vec = json.data?.[0]?.embedding;
    return Array.isArray(vec) && vec.length > 0 ? new Float32Array(vec) : undefined;
  } catch {
    return undefined;
  }
}

/** Async query embedding for semantic-local hybrid search (cached in query_embeddings). */
export async function ensureQueryEmbedding(store: Store, config: Config, query: string, projectID?: string | null): Promise<boolean> {
  if (config.embeddings.mode !== "semantic-local" || !query.trim()) return false;
  if (!isExternalProcessingAllowed(config, projectID)) return false;
  const model = config.embeddings.model;
  const hash = sha1(query.trim());
  const existing = store.get<{ vec: Uint8Array }>("SELECT vec FROM query_embeddings WHERE query_hash = ? AND model = ?", [hash, model]);
  if (existing) return true;
  const vec = await embedTextSemantic(config, query);
  if (!vec) return false;
  store.run(
    "INSERT INTO query_embeddings(query_hash, model, dim, vec, created_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(query_hash, model) DO UPDATE SET dim = excluded.dim, vec = excluded.vec, created_at = excluded.created_at",
    [hash, model, vec.length, toBlob(vec), now()],
  );
  return true;
}

export async function embedNotesSemantic(
  store: Store,
  config: Config,
  projectID: string,
  batch = 12,
): Promise<{ embedded: number; failed: number; remaining: number; error?: string }> {
  if (config.embeddings.mode !== "semantic-local") return { embedded: 0, failed: 0, remaining: 0 };
  if (!isExternalProcessingAllowed(config, projectID)) return { embedded: 0, failed: 0, remaining: 0 };
  const model = config.embeddings.model;
  const notes = store.all<NoteRow>(
    `SELECT n.* FROM notes n LEFT JOIN embeddings e ON e.note_id = n.id
      WHERE n.project_id = ? AND n.valid = 1 AND (e.note_id IS NULL OR e.model != ?)
      ORDER BY n.importance DESC, n.updated_at DESC LIMIT ?`,
    [projectID, model, batch],
  );
  let embedded = 0;
  let failed = 0;
  let error: string | undefined;
  for (const note of notes) {
    const vec = await embedTextSemantic(config, noteEmbeddingText(note));
    if (!vec) {
      failed++;
      error = error ?? "falha_embeddings_semanticos";
      continue;
    }
    store.run(
      "INSERT INTO embeddings(note_id, dim, vec, model, updated_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(note_id) DO UPDATE SET dim = excluded.dim, vec = excluded.vec, model = excluded.model, updated_at = excluded.updated_at",
      [note.id, vec.length, toBlob(vec), model, now()],
    );
    embedded++;
  }
  const remaining = store.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM notes n LEFT JOIN embeddings e ON e.note_id = n.id
      WHERE n.project_id = ? AND n.valid = 1 AND (e.note_id IS NULL OR e.model != ?)`,
    [projectID, model],
  )?.n ?? 0;
  return { embedded, failed, remaining, error };
}

export interface VectorHit {
  noteID: string;
  score: number;
}

export function vectorSearch(
  store: Store,
  projectID: string,
  query: string,
  dim: number,
  includeGlobal: boolean,
  limit: number,
): VectorHit[] {
  if (!query.trim()) return [];
  const hashCache = new Map<number, Float32Array>();
  const getHashQuery = (d: number): Float32Array => {
    if (!hashCache.has(d)) hashCache.set(d, hashEmbedding(query, d));
    return hashCache.get(d)!;
  };
  const queryHash = sha1(query.trim());
  const cachedQueries = new Map<string, Float32Array>();
  for (const row of store.all<{ model: string; vec: Uint8Array }>("SELECT model, vec FROM query_embeddings WHERE query_hash = ?", [queryHash])) {
    cachedQueries.set(row.model, fromBlob(row.vec));
  }
  const rows = store.all<{ note_id: string; vec: Uint8Array; model: string; dim: number }>(
    `SELECT e.note_id, e.vec, e.model, e.dim
       FROM embeddings e
       JOIN notes n ON n.id = e.note_id
      WHERE n.valid = 1 AND (n.project_id = ? ${includeGlobal ? "OR n.scope = 'global'" : ""})`,
    [projectID],
  );
  const best = new Map<string, number>();
  for (const row of rows) {
    const q = row.model === MODEL ? getHashQuery(row.dim || dim) : cachedQueries.get(row.model);
    if (!q) continue;
    const score = cosine(q, fromBlob(row.vec));
    if (score > (best.get(row.note_id) ?? -1)) best.set(row.note_id, score);
  }
  return [...best.entries()]
    .map(([noteID, score]) => ({ noteID, score }))
    .filter((hit) => hit.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
