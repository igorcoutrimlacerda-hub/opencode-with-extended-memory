import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import type { Config } from "../config.ts";
import { sensitiveContentReason } from "../core/confidentiality.ts";
import { isExcluded } from "../core/projects.ts";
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

/**
 * Minimal ignore-rule parser covering the common .gitignore/.memdignore cases:
 * - `#` comments (lines starting with `#`), blank lines ignored
 * - trailing `/` means directory-only
 * - `!` basic negation (last matching rule wins, in declaration order)
 * - wildcards `*`, `?` and `**`
 * - patterns without `/` match at any depth; patterns with `/` are relative to the project root
 * Limitations (intentional, documented): nested `.gitignore` files in subdirectories are not loaded;
 * escaped characters (e.g. `\#`, `\!`, trailing `\ `) are not interpreted; negation cannot re-include
 * files inside a directory that was already pruned as ignored.
 */
interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

function parseIgnoreText(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    } else if (line.includes("/")) {
      anchored = true;
    }
    if (!line) continue;
    const source = anchored ? `^${globToRegexSource(line)}$` : `^(?:.*/)?${globToRegexSource(line)}$`;
    try {
      rules.push({ negated, dirOnly, regex: new RegExp(source) });
    } catch {
      // padrão inválido é ignorado
    }
  }
  return rules;
}

function loadIgnoreRules(root: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const name of [".gitignore", ".memdignore"]) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    try {
      rules.push(...parseIgnoreText(readFileSync(file, "utf8")));
    } catch {
      // arquivo ilegível: segue sem regras deste arquivo
    }
  }
  return rules;
}

function isIgnored(rules: IgnoreRule[], relPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPath)) ignored = !rule.negated;
  }
  return ignored;
}

function scan(root: string, maxFiles: number, maxBytes: number, mode: "doc" | "code", config?: Config): Scanned[] {
  const out: Scanned[] = [];
  if (!existsSync(root)) return out;
  const rules = loadIgnoreRules(root);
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
      const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (current.depth >= 12) continue;
        const fullDir = join(current.dir, entry.name);
        if (config?.exclude?.length && isExcluded(fullDir, config.exclude)) continue;
        if (isIgnored(rules, relPath, true)) continue;
        stack.push({ dir: fullDir, rel: relPath, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (isIgnored(rules, relPath, false)) continue;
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

function containsSensitive(parts: Array<string | null | undefined>): boolean {
  return parts.some((part) => sensitiveContentReason(part) !== undefined);
}

export function indexDocuments(
  store: Store,
  config: Config,
  projectID: string,
): { documents: number; chunks: number; skipped: number; removed: number; skippedSensitive?: number } {
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  if (!project) return { documents: 0, chunks: 0, skipped: 0, removed: 0, skippedSensitive: 0 };
  const files = scan(project.directory, config.map.maxFiles, config.map.maxFileBytes, "doc", config);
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
  let skippedSensitive = 0;
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(file.path);
    const hash = sha1(file.content);
    const title = (file.content.split("\n").find((line) => /^#\s+/.test(line)) ?? `# ${posix.basename(file.path)}`).replace(/^#\s+/, "").trim().slice(0, 200);
    const docChunks = chunkDocument(file.content, maxChars).slice(0, maxChunks);
    if (
      containsSensitive([
        file.content,
        title,
        ...docChunks.flatMap((chunk) => [chunk.heading, chunk.content]),
      ])
    ) {
      // Nunca persistir segredos: bloqueia o arquivo inteiro e remove chunks antigos do mesmo path.
      deleteDocPath(store, projectID, file.path);
      skippedSensitive++;
      continue;
    }
    const prior = existing.get(file.path);
    if (prior && prior.hash === hash) {
      skipped++;
      continue;
    }
    deleteDocPath(store, projectID, file.path);
    const docID = `doc_${sha1(`${projectID}:${file.path}`).slice(0, 20)}`;
    const kind = /readme/i.test(file.path) ? "readme" : /docs?\//i.test(file.path) ? "doc" : "document";
    store.run(
      `INSERT INTO documents(id, project_id, path, title, kind, hash, size, mtime, source_commit_sha, indexed_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [docID, projectID, file.path, title, kind, hash, file.size, file.mtime, head, ts, ts],
    );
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
  return { documents, chunks, skipped, removed, skippedSensitive };
}

export function indexCode(
  store: Store,
  config: Config,
  projectID: string,
): { files: number; chunks: number; skipped: number; removed: number; skippedSensitive?: number } {
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  if (!project) return { files: 0, chunks: 0, skipped: 0, removed: 0, skippedSensitive: 0 };
  const files = scan(project.directory, config.map.maxFiles, config.map.maxFileBytes, "code", config);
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
  let skippedSensitive = 0;
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(file.path);
    const ext = posix.extname(file.path).toLowerCase();
    const language = CODE_EXT[ext] ?? "text";
    const hash = sha1(file.content);
    const fileChunks = chunkCodeFile(file.content, file.path, language, maxCodeChars).slice(0, maxChunks);
    if (
      containsSensitive([
        file.content,
        ...fileChunks.flatMap((chunk) => [chunk.symbol, chunk.content]),
      ])
    ) {
      // Nunca persistir segredos: bloqueia o arquivo inteiro e remove chunks antigos do mesmo path.
      deleteCodePath(store, projectID, file.path);
      skippedSensitive++;
      continue;
    }
    if (existing.get(file.path) === hash) {
      skipped++;
      continue;
    }
    deleteCodePath(store, projectID, file.path);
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
  return { files: changedFiles, chunks, skipped, removed, skippedSensitive };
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
