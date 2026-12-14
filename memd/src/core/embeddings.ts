import type { Store } from "../db.ts";
import type { NoteRow } from "../db.ts";
import { contentTerms } from "../util.ts";

const MODEL = "hash-v1";

function fnv1a(text: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic local embedding. No external model, no network, no key.
 * It is intentionally simple: phase 3 only survives the benchmark if it earns its place.
 */
export function hashEmbedding(text: string, dim: number): Float32Array {
  const vec = new Float32Array(dim);
  const terms = contentTerms(text, 400);
  for (const term of terms) {
    const idx = fnv1a(term) % dim;
    const sign = (fnv1a(term, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * (1 + Math.log(1 + term.length / 4));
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

export function ensureEmbedding(store: Store, note: NoteRow, mode: "off" | "hash", dim: number): void {
  if (mode === "off") return;
  const vec = hashEmbedding(noteEmbeddingText(note), dim);
  store.run(
    "INSERT INTO embeddings(note_id, dim, vec, model, updated_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(note_id) DO UPDATE SET dim = excluded.dim, vec = excluded.vec, model = excluded.model, updated_at = excluded.updated_at",
    [note.id, dim, toBlob(vec), MODEL, Date.now()],
  );
}

export function removeEmbedding(store: Store, noteID: string): void {
  store.run("DELETE FROM embeddings WHERE note_id = ?", [noteID]);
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
  const q = hashEmbedding(query, dim);
  const rows = store.all<{ note_id: string; vec: Uint8Array }>(
    `SELECT e.note_id, e.vec
       FROM embeddings e
       JOIN notes n ON n.id = e.note_id
      WHERE n.valid = 1 AND (n.project_id = ? ${includeGlobal ? "OR n.scope = 'global'" : ""})`,
    includeGlobal ? [projectID] : [projectID],
  );
  const hits: VectorHit[] = [];
  for (const row of rows) {
    hits.push({ noteID: row.note_id, score: cosine(q, fromBlob(row.vec)) });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.filter((h) => h.score > 0.05).slice(0, limit);
}
