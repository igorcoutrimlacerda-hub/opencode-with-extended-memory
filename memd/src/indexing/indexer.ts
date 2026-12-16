import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { gitInfo, now, sha1 } from "../util.ts";
import { chunkCodeFile, chunkDocument } from "./chunker.ts";

const IGNORED_DIRS = new Set([
  ".git", "node_modules", ".memd", "dist", "build", "out", "coverage", ".next", ".nuxt", ".cache", "target", "vendor",
  "bin", "obj", ".venv", "venv", "__pycache__", ".idea", ".vscode", "tmp", "temp",
]);
const CODE_EXT: Record<string, string> = {
  ".ts": "ts", ".tsx": "ts", ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js", ".py": "py", ".go": "go",
  ".rs": "rs", ".java": "java", ".kt": "kotlin", ".rb": "ruby", ".php": "php", ".cs": "csharp", ".c": "c",
  ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".swift": "swift", ".sql": "sql",
};
const DOC_EXT = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);

interface Scanned {
  path: string;
  content: string;
  size: number;
  mtime: number;
}

function scan(root: string, maxFiles: number, maxBytes: number, mode: "doc" | "code"): Scanned[] {
  const out: Scanned[] = [];
  if (!existsSync(root)) return out;
  const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
  while (stack.length > 0 && out.length < maxFiles) {
    const current = stack.pop()!;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isDirectory()) {
        if (current.depth >= 12) continue;
        stack.push({ dir: join(current.dir, entry.name), rel: current.rel ? `${current.rel}/${entry.name}` : entry.name, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = posix.extname(entry.name).toLowerCase();
      if (mode === "code" && !CODE_EXT[ext]) continue;
      if (mode === "doc" && !DOC_EXT.has(ext)) continue;
      const full = join(current.dir, entry.name);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.size > maxBytes) continue;
      let content = "";
      try {
        content = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      out.push({
        path: current.rel ? `${current.rel}/${entry.name}` : entry.name,
        content,
        size: stat.size,
        mtime: Math.round(stat.mtimeMs),
      });
    }
  }
  return out;
}

function deleteDocPath(store: Store, projectID: string, path: string): void {
  const chunks = store.all<{ id: string }>("SELECT id FROM document_chunks WHERE project_id = ? AND path = ?", [projectID, path]);
  for (const chunk of chunks) store.run("DELETE FROM document_chunks_fts WHERE chunk_id = ?", [chunk.id]);
  store.run("DELETE FROM document_chunks WHERE project_id = ? AND path = ?", [projectID, path]);
  store.run("DELETE FROM documents WHERE project_id = ? AND path = ?", [projectID, path]);
}

function deleteCodePath(store: Store, projectID: string, path: string): void {
  const chunks = store.all<{ id: string }>("SELECT id FROM code_chunks WHERE project_id = ? AND path = ?", [projectID, path]);
  for (const chunk of chunks) store.run("DELETE FROM code_chunks_fts WHERE chunk_id = ?", [chunk.id]);
  store.run("DELETE FROM code_chunks WHERE project_id = ? AND path = ?", [projectID, path]);
}

export function indexDocuments(store: Store, config: Config, projectID: string): { documents: number; chunks: number; skipped: number; removed: number } {
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  if (!project) return { documents: 0, chunks: 0, skipped: 0, removed: 0 };
  const files = scan(project.directory, config.map.maxFiles, config.map.maxFileBytes, "doc");
  const existing = new Map<string, { id: string; hash: string }>();
  for (const row of store.all<{ id: string; path: string; hash: string }>("SELECT id, path, hash FROM documents WHERE project_id = ?", [projectID])) {
    existing.set(row.path, { id: row.id, hash: row.hash });
  }
  const head = gitInfo(project.directory).commit;
  const ts = now();
  const maxChars = Math.max(300, config.rag.chunkChars ?? 1200);
  const maxChunks = Math.max(10, config.rag.maxChunksPerFile ?? 200);
  let documents = 0;
  let chunks = 0;
  let skipped = 0;
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(file.path);
    const hash = sha1(file.content);
    const prior = existing.get(file.path);
    if (prior && prior.hash === hash) {
      skipped++;
      continue;
    }
    deleteDocPath(store, projectID, file.path);
    const docID = `doc_${sha1(`${projectID}:${file.path}`).slice(0, 20)}`;
    const title = (file.content.split("\n").find((line) => /^#\s+/.test(line)) ?? `# ${posix.basename(file.path)}`).replace(/^#\s+/, "").trim().slice(0, 200);
    const kind = /readme/i.test(file.path) ? "readme" : /docs?\//i.test(file.path) ? "doc" : "document";
    store.run(
      `INSERT INTO documents(id, project_id, path, title, kind, hash, size, mtime, source_commit_sha, indexed_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [docID, projectID, file.path, title, kind, hash, file.size, file.mtime, head, ts, ts],
    );
    const docChunks = chunkDocument(file.content, maxChars).slice(0, maxChunks);
    docChunks.forEach((chunk, index) => {
      const chunkID = `dch_${sha1(`${projectID}:${file.path}:${index}:${hash}`).slice(0, 20)}`;
      store.run(
        `INSERT INTO document_chunks(id, project_id, document_id, path, position, heading, content, char_count, indexed_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [chunkID, projectID, docID, file.path, chunk.position, chunk.heading, chunk.content, chunk.content.length, ts],
      );
      store.run("INSERT INTO document_chunks_fts(chunk_id, path, heading, content) VALUES(?, ?, ?, ?)", [
        chunkID,
        file.path,
        chunk.heading,
        chunk.content,
      ]);
      chunks++;
    });
    documents++;
  }
  let removed = 0;
  for (const path of existing.keys()) {
    if (!seen.has(path)) {
      deleteDocPath(store, projectID, path);
      removed++;
    }
  }
  return { documents, chunks, skipped, removed };
}

export function indexCode(store: Store, config: Config, projectID: string): { files: number; chunks: number; skipped: number; removed: number } {
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  if (!project) return { files: 0, chunks: 0, skipped: 0, removed: 0 };
  const files = scan(project.directory, config.map.maxFiles, config.map.maxFileBytes, "code");
  const existing = new Map<string, string>();
  for (const row of store.all<{ path: string; file_hash: string }>("SELECT path, file_hash FROM code_chunks WHERE project_id = ? GROUP BY path", [projectID])) {
    existing.set(row.path, row.file_hash);
  }
  const head = gitInfo(project.directory).commit;
  const ts = now();
  const maxCodeChars = Math.max(800, (config.rag.chunkChars ?? 1200) * 2);
  const maxChunks = Math.max(10, config.rag.maxChunksPerFile ?? 200);
  let changedFiles = 0;
  let chunks = 0;
  let skipped = 0;
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(file.path);
    const ext = posix.extname(file.path).toLowerCase();
    const language = CODE_EXT[ext] ?? "text";
    const hash = sha1(file.content);
    if (existing.get(file.path) === hash) {
      skipped++;
      continue;
    }
    deleteCodePath(store, projectID, file.path);
    const fileChunks = chunkCodeFile(file.content, file.path, language, maxCodeChars).slice(0, maxChunks);
    fileChunks.forEach((chunk, index) => {
      const chunkID = `cch_${sha1(`${projectID}:${file.path}:${index}:${hash}`).slice(0, 20)}`;
      store.run(
        `INSERT INTO code_chunks(id, project_id, path, symbol, kind, language, start_line, end_line, content, file_hash, source_commit_sha, indexed_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [chunkID, projectID, file.path, chunk.symbol, chunk.kind, language, chunk.startLine, chunk.endLine, chunk.content, hash, head, ts],
      );
      store.run("INSERT INTO code_chunks_fts(chunk_id, path, symbol, content) VALUES(?, ?, ?, ?)", [
        chunkID,
        file.path,
        chunk.symbol,
        chunk.content,
      ]);
      chunks++;
    });
    changedFiles++;
  }
  let removed = 0;
  for (const path of existing.keys()) {
    if (!seen.has(path)) {
      deleteCodePath(store, projectID, path);
      removed++;
    }
  }
  return { files: changedFiles, chunks, skipped, removed };
}

export function indexProjectRag(
  store: Store,
  config: Config,
  projectID: string,
): { documents: ReturnType<typeof indexDocuments>; code: ReturnType<typeof indexCode> } {
  const documents =
    config.rag?.enabled !== false && config.rag?.indexDocuments !== false
      ? indexDocuments(store, config, projectID)
      : { documents: 0, chunks: 0, skipped: 0, removed: 0 };
  const code =
    config.rag?.enabled !== false && config.rag?.indexCode !== false
      ? indexCode(store, config, projectID)
      : { files: 0, chunks: 0, skipped: 0, removed: 0 };
  return { documents, code };
}

export function maybeScheduleRagIndex(store: Store, config: Config, projectID: string, delayMs?: number): boolean {
  if (!config.rag?.enabled) return false;
  if (config.rag.indexCode === false && config.rag.indexDocuments === false) return false;
  const ts = now();
  const delay = Math.max(0, delayMs ?? config.map.refreshDelayMs ?? 3000);
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'rag_index' AND project_id = ? AND state = 'pendente' LIMIT 1",
    [projectID],
  );
  if (pending) {
    store.run("UPDATE jobs SET run_after = ?, updated_at = ? WHERE id = ?", [ts + delay, ts, pending.id]);
    return true;
  }
  const running = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'rag_index' AND project_id = ? AND state = 'rodando' LIMIT 1",
    [projectID],
  );
  if (running) return false;
  store.enqueue({ kind: "rag_index", projectID, payload: {}, runAfter: ts + delay });
  return true;
}
