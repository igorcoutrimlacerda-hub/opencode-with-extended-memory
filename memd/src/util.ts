import { createHash, randomUUID } from "node:crypto";
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const VERSION = "0.3.0";

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function memdHome(): string {
  return expandHome(process.env.MEMD_HOME ?? "~/.memd");
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

export function now(): number {
  return Date.now();
}

/** Conservative estimate used only for budgets; the real token counts come from telemetry. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Whitespace normalization used by the verified-evidence check. */
export function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Search normalization: lowercase, no diacritics. FTS5 uses remove_diacritics as well. */
export function norm(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const STOPWORDS = new Set(
  (
    "a o e é de da do das dos em no na nos nas um uma uns umas para por com sem que se " +
    "ao aos à às as os meu minha seu sua isso isto aquilo aqui ali onde quando como qual quais " +
    "mais menos muito pouco já nao não sim mas ou entao então tambem também sobre entre depois antes " +
    "the and for with from this that these those you your our its it is are was were be been " +
    "to of in on at as by or if then than so we i me my he she they them their there here what " +
    "how when where which who whom will would can could should do does did done have has had " +
    "not no yes but also into about over under after before between"
  ).split(/\s+/),
);

export function wordTokens(text: string): string[] {
  return norm(text)
    .replace(/[^a-z0-9_.:/-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && t.length <= 60);
}

export function contentTerms(text: string, max = 12): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of wordTokens(text)) {
    for (const part of token.split(/[./:_-]+/)) {
      if (part.length < 3 || STOPWORDS.has(part) || seen.has(part)) continue;
      seen.add(part);
      out.push(part);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * Small domain lexicon for PT/EN coding vocabulary. It is intentionally
 * conservative: only near-equivalents that should retrieve the same memory.
 * Used both for FTS query expansion and for local hash embeddings.
 */
const SYNONYM_GROUPS: string[][] = [
  ["teste", "testes", "test", "tests", "testing", "testar", "testando"],
  ["erro", "erros", "error", "errors", "falha", "falhas", "failure", "fail"],
  ["arquivo", "arquivos", "file", "files"],
  ["comando", "comandos", "command", "commands"],
  ["dependencia", "dependencias", "dependency", "dependencies"],
  ["banco", "bancos", "database", "databases", "db"],
  ["projeto", "projetos", "project", "projects"],
  ["usuario", "usuarios", "user", "users"],
  ["mensagem", "mensagens", "message", "messages"],
  ["memoria", "memorias", "memory"],
  ["sessao", "sessoes", "session", "sessions"],
  ["configuracao", "configuracoes", "config", "configuration", "configurations"],
  ["decisao", "decisoes", "decision", "decisions"],
  ["preferencia", "preferencias", "preference", "preferences"],
  ["restricao", "restricoes", "restriction", "restrictions"],
  ["tarefa", "tarefas", "task", "tasks"],
  ["episodio", "episodios", "episode", "episodes"],
  ["modelo", "modelos", "model", "models"],
  ["agente", "agentes", "agent", "agents"],
  ["funcao", "funcoes", "function", "functions"],
  ["variavel", "variaveis", "variable", "variables"],
  ["componente", "componentes", "component", "components"],
  ["requisicao", "requisicoes", "request", "requests"],
  ["resposta", "respostas", "response", "responses"],
  ["seguranca", "security"],
  ["documentacao", "documentacoes", "documentation", "docs"],
  ["instalar", "instalacao", "install", "installation"],
  ["rodar", "run", "executar", "execucao", "execute", "execution"],
  ["buscar", "busca", "search"],
  ["salvar", "salve", "save", "saving"],
  ["esquecer", "forget"],
  ["lembrar", "remember"],
  ["fila", "filas", "queue", "queues"],
  ["atualizar", "atualizacao", "update", "updates"],
  ["remover", "remova", "removido", "removida", "remocao", "remove", "removal"],
  ["confirmar", "confirme", "confirm", "confirmation"],
  ["integrar", "integracao", "integration", "integrations"],
  ["puro", "pura", "puros", "puras", "pure"],
  ["estado", "estados", "state", "states"],
  ["seguro", "segura", "seguros", "seguras", "secure", "safe"],
];

const SYNONYM_INDEX = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) SYNONYM_INDEX.set(term, group);
}

export function synonymsOf(term: string): string[] {
  return SYNONYM_INDEX.get(term) ?? [term];
}

/** Canonical representative used to align equivalents in local hash embeddings. */
export function canonicalTerm(term: string): string {
  return SYNONYM_INDEX.get(term)?.[0] ?? term;
}

/** Original terms first, then their domain synonyms, deduplicated and capped. */
export function expandTerms(terms: string[], max = terms.length * 2 + 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  let added = true;
  for (let round = 0; added && out.length < max; round++) {
    added = false;
    for (const term of terms) {
      const group = synonymsOf(term);
      const synonym = group[round];
      if (!synonym || seen.has(synonym)) continue;
      seen.add(synonym);
      out.push(synonym);
      added = true;
      if (out.length >= max) return out;
    }
  }
  return out;
}

export function buildFtsQuery(text: string, max = 12): string {
  const base = contentTerms(text, max);
  if (base.length === 0) return "";
  const terms = expandTerms(base, Math.max(max * 2, base.length + 4));
  return terms
    .map((t) => {
      const safe = t.replace(/["*]/g, "");
      return safe.length >= 4 ? `"${safe}"*` : `"${safe}"`;
    })
    .join(" OR ");
}

export function jaccard(a: string, b: string): number {
  const A = new Set(contentTerms(a, 100));
  const B = new Set(contentTerms(b, 100));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + "\n…[truncado]";
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[chave-privada-redigida]"],
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "sk-[redigido]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "gh-[redigido]"],
  [/\b(AKIA[0-9A-Z]{16})\b/g, "AKIA[redigido]"],
  [/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "xox-[redigido]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "Bearer [redigido]"],
  [
    /\b((?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|secret|password|passwd|senha)\s*[:=]\s*["']?)([^\s"',;]{6,})/gi,
    "$1[redigido]",
  ],
];

/** Removes common credential shapes before storage and before any auxiliary model call. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function containsSecret(text: string): boolean {
  return redact(text) !== text;
}

export interface GitInfo {
  branch: string;
  commit: string;
  remote: string;
  root: string;
}

export function gitInfo(dir: string): GitInfo {
  const empty: GitInfo = { branch: "", commit: "", remote: "", root: "" };
  if (!dir || !existsSync(dir)) return empty;
  const opts: ExecFileSyncOptionsWithStringEncoding = { timeout: 500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
  const run = (args: string[]): string => {
    try {
      return execFileSync("git", ["-C", dir, ...args], opts).trim();
    } catch {
      return "";
    }
  };
  const root = run(["rev-parse", "--show-toplevel"]);
  if (!root) return empty;
  return {
    branch: run(["rev-parse", "--abbrev-ref", "HEAD"]),
    commit: run(["rev-parse", "HEAD"]),
    remote: run(["config", "--get", "remote.origin.url"]),
    root,
  };
}

export function workspaceIdentity(projectID: string, directory: string): string {
  const abs = resolve(expandHome(directory || "."));
  return `ws_${sha1(`${projectID}:${abs}`).slice(0, 24)}`;
}

/** Fingerprint da versão observada: HEAD + conteúdo dos arquivos relevantes (inclui dirty tree). */
export function worktreeFingerprint(directory: string, files: string[] = []): string {
  if (!directory) return "";
  const abs = resolve(expandHome(directory));
  const info = gitInfo(abs);
  const parts = [info.commit || "nohead", info.branch || ""];
  if (files.length > 0) {
    for (const rel of [...new Set(files)].sort()) {
      const full = resolve(abs, rel);
      if (full !== abs && !full.startsWith(abs + sep)) {
        parts.push(`${rel}:invalid`);
        continue;
      }
      try {
        const content = readFileSync(full);
        parts.push(`${rel}:${sha1(content.toString("base64"))}`);
      } catch {
        parts.push(`${rel}:missing`);
      }
    }
  } else {
    try {
      const status = execFileSync("git", ["-C", abs, "status", "--porcelain"], {
        timeout: 300,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      parts.push(status);
    } catch {
      // sem git: fingerprint depende só do cabeçalho vazio
    }
  }
  return sha1(parts.join("|"));
}

export function projectIdentity(directory: string, remote?: string): { id: string; directory: string; remote: string } {
  const abs = resolve(expandHome(directory || "."));
  const remoteUrl = (remote ?? gitInfo(abs).remote).trim();
  return { id: `prj_${sha1(remoteUrl || abs).slice(0, 24)}`, directory: abs, remote: remoteUrl };
}

/**
 * Files changed between the recorded commit and HEAD (plus uncommitted changes).
 * Returns undefined when git cannot answer, so callers never mark a note stale by accident.
 */
export function gitChangedFiles(dir: string, fromCommit: string, files: string[]): boolean | undefined {
  if (!dir || files.length === 0) return undefined;
  const opts: ExecFileSyncOptionsWithStringEncoding = { timeout: 150, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
  try {
    const diff = execFileSync("git", ["-C", dir, "diff", "--name-only", `${fromCommit || "HEAD"}..HEAD`, "--", ...files], opts);
    if (diff.trim().length > 0) return true;
    const status = execFileSync("git", ["-C", dir, "status", "--porcelain", "--", ...files], opts);
    return status.trim().length > 0;
  } catch {
    return undefined;
  }
}

export function gitWorkingTreeDirty(dir: string, files: string[]): boolean {
  if (!dir || files.length === 0) return false;
  try {
    const out = execFileSync("git", ["-C", dir, "status", "--porcelain", "--", ...files], {
      timeout: 150,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

export function parseJsonLoose<T>(text: string): T | undefined {
  const cleanup = text.replace(/```(?:json)?/gi, "");
  const start = cleanup.indexOf("{");
  const end = cleanup.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(cleanup.slice(start, end + 1)) as T;
  } catch {
    return undefined;
  }
}

export function fmtDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function shortHash(text: string, n = 12): string {
  return sha1(text).slice(0, n);
}

export function ensureToken(path: string): string {
  const full = expandHome(path);
  try {
    const existing = readFileSync(full, "utf8").trim();
    if (existing.length >= 32 && statModeSafe(full)) return existing;
  } catch {
    // create below
  }
  ensureDir(dirname(full));
  const token = createHash("sha256")
    .update(`${randomUUID()}:${Date.now()}:${Math.random()}`)
    .digest("hex");
  writeFileSync(full, token + "\n", { mode: 0o600 });
  chmodSync(full, 0o600);
  return token;
}

function statModeSafe(path: string): boolean {
  try {
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // ignore
  }
}

export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  return "…[início omitido]\n" + text.slice(text.length - max);
}
