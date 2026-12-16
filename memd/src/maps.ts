import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import * as ts from "typescript";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { recordLedgerEvent } from "./ledger-events.ts";
import { maybeScheduleSnapshotRefresh } from "./snapshot-scheduler.ts";
import { maybeScheduleGraphRebuild } from "./graph.ts";
import { maybeScheduleRagIndex } from "./indexing/indexer.ts";
import { contentTerms, gitInfo, now, randomId, sha1 } from "./util.ts";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".memd",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  "target",
  "vendor",
  "bin",
  "obj",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".vscode",
  "tmp",
  "temp",
]);

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "py",
  ".go": "go",
  ".rs": "rs",
  ".java": "java",
  ".kt": "kotlin",
  ".rb": "ruby",
  ".php": "php",
  ".cs": "csharp",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".swift": "swift",
  ".sql": "sql",
};

const TEST_RE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[a-z0-9]+$/i;
const MANIFEST_NAMES = new Set(["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Makefile", "pom.xml"]);

export interface MapFile {
  path: string;
  lines: number;
  language: string;
  test: boolean;
  modulePath: string;
}

export interface ModuleSymbol {
  name: string;
  kind: string;
  file: string;
}

export interface ModuleSummary {
  modulePath: string;
  parentPath: string;
  title: string;
  summary: string;
  filesCount: number;
  testsCount: number;
  imports: string[];
  external: string[];
  dependents: string[];
}

export interface ProjectMapView {
  id: string;
  projectID: string;
  version: number;
  summary: string;
  sourceCommitSha: string;
  gitDirty: boolean;
  status: string;
  modules: ModuleSummary[];
  edges: Array<{ from: string; to: string }>;
  commands: string[];
  tests: string[];
  files: MapFile[];
  fingerprint: string;
  gitCommitSha: string | null;
  gitPath: string | null;
  generatedAt: number;
  updatedAt: number;
}

export interface ModuleMapView {
  id: string;
  projectID: string;
  modulePath: string;
  parentPath: string;
  title: string;
  summary: string;
  files: Array<{ path: string; lines: number; language: string }>;
  symbols: ModuleSymbol[];
  imports: string[];
  external: string[];
  dependents: string[];
  tests: string[];
  commands: string[];
  sourceCommitSha: string;
  gitCommitSha: string | null;
  gitPath: string | null;
  generatedAt: number;
  updatedAt: number;
}

interface ProjectMapRow {
  id: string;
  project_id: string;
  version: number;
  summary: string;
  source_commit_sha: string;
  git_dirty: number;
  status: string;
  modules_json: string;
  edges_json: string;
  commands_json: string;
  tests_json: string;
  files_json: string;
  fingerprint: string;
  git_commit_sha: string | null;
  git_path: string | null;
  generated_at: number;
  updated_at: number;
}

interface ModuleMapRow {
  id: string;
  project_id: string;
  module_path: string;
  parent_path: string;
  title: string;
  summary: string;
  files_json: string;
  symbols_json: string;
  imports_json: string;
  external_json: string;
  dependents_json: string;
  tests_json: string;
  commands_json: string;
  source_commit_sha: string;
  git_commit_sha: string | null;
  git_path: string | null;
  generated_at: number;
  updated_at: number;
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    return JSON.parse(text ?? "") as T;
  } catch {
    return fallback;
  }
}

function gitDirty(dir: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  try {
    const out = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=normal"], {
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function extractSymbols(content: string, language: string): Array<{ name: string; kind: string }> {
  const out: Array<{ name: string; kind: string }> = [];
  const seen = new Set<string>();
  const push = (name: string, kind: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, kind });
  };
  if (language === "ts" || language === "js") {
    const re =
      /(?:^|\n)\s*export\s+(?:default\s+)?(?:async\s+)?(function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 60) push(match[2]!, match[1]!);
    const listRe = /export\s*\{([^}]+)\}/g;
    while ((match = listRe.exec(content)) && out.length < 60) {
      for (const part of match[1]!.split(",")) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim() ?? "";
        if (/^[A-Za-z_$][\w$]*$/.test(name)) push(name, "export");
      }
    }
  } else if (language === "py") {
    const re = /^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/gm;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 60) push(match[2]!, match[1]!);
  } else if (language === "go") {
    const re = /^(?:func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 60) push(match[1]!, "func/type");
  } else if (language === "rs") {
    const re = /^\s*(?:pub\s+)?(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_]\w*)/gm;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 60) push(match[2]!, match[1]!);
  } else if (language === "java" || language === "kotlin" || language === "csharp" || language === "swift") {
    const re = /\b(class|interface|enum|struct|fun|function)\s+([A-Za-z_]\w*)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 60) push(match[2]!, match[1]!);
  }
  return out;
}

function extractImports(content: string, language: string): string[] {
  const out: string[] = [];
  const add = (spec: string | undefined) => {
    const clean = (spec ?? "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  if (language === "ts" || language === "js") {
    const patterns = [
      /import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
      /export\s+[\s\S]*?\s+from\s+["']([^"']+)["']/g,
      /require\(\s*["']([^"']+)["']\s*\)/g,
      /import\(\s*["']([^"']+)["']\s*\)/g,
    ];
    for (const re of patterns) {
      let match: RegExpExecArray | null;
      while ((match = re.exec(content)) && out.length < 200) add(match[1]);
    }
  } else if (language === "py") {
    const re = /^\s*(?:from\s+([.\w]+)\s+import|import\s+([\w.]+))/gm;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 200) add(match[1] ?? match[2]);
  } else if (language === "go") {
    const re = /import\s+(?:\(([\s\S]*?)\)|"([^"]+)")/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 200) {
      if (match[2]) add(match[2]);
      else for (const m of match[1]!.matchAll(/"([^"]+)"/g)) add(m[1]);
    }
  } else if (language === "rs") {
    const re = /^\s*use\s+([\w:]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) && out.length < 200) add(match[1]);
  }
  return out;
}

interface ScannedFile {
  path: string;
  lines: number;
  language: string;
  test: boolean;
  size: number;
  mtime: number;
  content: string;
}

interface ManifestInfo {
  path: string;
  dir: string;
  commands: string[];
  packageName?: string;
  mtime: number;
  size: number;
}

interface TsAliasConfig {
  baseUrl: string;
  paths: Array<{ pattern: string; targets: string[] }>;
}

function loadTsAliasConfig(root: string): TsAliasConfig {
  for (const file of ["tsconfig.json", "jsconfig.json"]) {
    const full = join(root, file);
    if (!existsSync(full)) continue;
    try {
      const read = ts.readConfigFile(full, ts.sys.readFile);
      const options = (read.config?.compilerOptions ?? {}) as { baseUrl?: string; paths?: Record<string, string[]> };
      const baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : ".";
      const paths: Array<{ pattern: string; targets: string[] }> = [];
      for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
        if (!Array.isArray(targets)) continue;
        paths.push({ pattern, targets: targets.filter((target): target is string => typeof target === "string") });
      }
      return { baseUrl, paths };
    } catch {
      return { baseUrl: ".", paths: [] };
    }
  }
  return { baseUrl: ".", paths: [] };
}

function scriptKindOf(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parseTsSource(filePath: string, content: string): { symbols: Array<{ name: string; kind: string }>; imports: string[] } {
  const symbols: Array<{ name: string; kind: string }> = [];
  const imports: string[] = [];
  const seen = new Set<string>();
  const pushSymbol = (name: string, kind: string) => {
    const clean = name.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    symbols.push({ name: clean, kind });
  };
  const pushImport = (spec: string | undefined) => {
    const clean = (spec ?? "").trim();
    if (clean && !imports.includes(clean)) imports.push(clean);
  };
  let sourceFile: ts.SourceFile;
  try {
    sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKindOf(filePath));
  } catch {
    return { symbols, imports };
  }
  const hasExport = (node: ts.Node): boolean =>
    Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec && ts.isStringLiteral(spec)) pushImport(spec.text);
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && node.arguments.length > 0) {
        const first = node.arguments[0]!;
        if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) pushImport(first.text);
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name && hasExport(node)) pushSymbol(node.name.text, "function");
    else if (ts.isClassDeclaration(node) && node.name && hasExport(node)) pushSymbol(node.name.text, "class");
    else if (ts.isInterfaceDeclaration(node) && hasExport(node)) pushSymbol(node.name.text, "interface");
    else if (ts.isTypeAliasDeclaration(node) && hasExport(node)) pushSymbol(node.name.text, "type");
    else if (ts.isEnumDeclaration(node) && hasExport(node)) pushSymbol(node.name.text, "enum");
    else if (ts.isVariableStatement(node) && hasExport(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) pushSymbol(declaration.name.text, "const");
      }
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const element of node.exportClause.elements) pushSymbol(element.name.text, "export");
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { symbols: symbols.slice(0, 80), imports: imports.slice(0, 200) };
}

function packageManager(root: string): string {
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "package-lock.json"))) return "npm";
  return "bun";
}

function manifestCommands(root: string, rel: string, content: string): string[] {
  const base = posix.basename(rel);
  const dir = posix.dirname(rel) === "." ? "" : `${posix.dirname(rel)}: `;
  const out: string[] = [];
  if (base === "package.json") {
    try {
      const pkg = JSON.parse(content) as { scripts?: Record<string, unknown> };
      const pm = packageManager(root);
      if (pkg.scripts && typeof pkg.scripts === "object") {
        for (const [name, value] of Object.entries(pkg.scripts)) {
          if (typeof value !== "string") continue;
          out.push(`${dir}${pm} run ${name} — ${value}`.trim());
        }
      }
    } catch {
      // ignore invalid package.json
    }
  } else if (base === "Makefile") {
    for (const line of content.split(/\r?\n/)) {
      const match = /^([A-Za-z0-9_.-]+)\s*:/.exec(line);
      if (match && !match[1]!.startsWith(".")) out.push(`${dir}make ${match[1]}`.trim());
    }
  } else if (base === "Cargo.toml") {
    out.push(`${dir}cargo test`.trim(), `${dir}cargo build`.trim());
  } else if (base === "go.mod") {
    out.push(`${dir}go test ./...`.trim());
  } else if (base === "pyproject.toml") {
    out.push(`${dir}pytest`.trim());
  } else if (base === "pom.xml") {
    out.push(`${dir}mvn test`.trim());
  }
  return out;
}

function scanProject(root: string, maxFiles: number, maxBytes: number): { files: ScannedFile[]; manifests: ManifestInfo[] } {
  const files: ScannedFile[] = [];
  const manifests: ManifestInfo[] = [];
  if (!existsSync(root)) return { files, manifests };
  const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
  while (stack.length > 0 && files.length < maxFiles) {
    const current = stack.pop()!;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || current.depth >= 12) continue;
        stack.push({ dir: join(current.dir, entry.name), rel: current.rel ? `${current.rel}/${entry.name}` : entry.name, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      const full = join(current.dir, entry.name);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (MANIFEST_NAMES.has(entry.name)) {
        let content = "";
        try {
          if (stat.size <= maxBytes) content = readFileSync(full, "utf8");
        } catch {
          content = "";
        }
        let packageName: string | undefined;
        if (entry.name === "package.json") {
          try {
            const parsed = JSON.parse(content) as { name?: unknown };
            if (typeof parsed.name === "string" && parsed.name.trim()) packageName = parsed.name.trim();
          } catch {
            packageName = undefined;
          }
        }
        manifests.push({
          path: rel,
          dir: current.rel || ".",
          commands: manifestCommands(root, rel, content),
          packageName,
          mtime: Math.round(stat.mtimeMs),
          size: stat.size,
        });
        continue;
      }
      const ext = posix.extname(entry.name).toLowerCase();
      const language = LANGUAGE_BY_EXT[ext];
      if (!language) continue;
      let content = "";
      try {
        if (stat.size <= maxBytes) content = readFileSync(full, "utf8");
      } catch {
        content = "";
      }
      files.push({
        path: rel,
        lines: content ? content.split("\n").length : 0,
        language,
        test: TEST_RE.test(rel),
        size: stat.size,
        mtime: Math.round(stat.mtimeMs),
        content,
      });
    }
  }
  return { files, manifests };
}

function resolveBaseToModule(base: string, fileToModule: Map<string, string>, modulePaths: Set<string>): string | undefined {
  const clean = base.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean) return undefined;
  const direct = fileToModule.get(clean);
  if (direct) return direct;
  if (modulePaths.has(clean)) return clean;
  const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs"];
  for (const ext of exts) {
    const found = fileToModule.get(`${clean}${ext}`);
    if (found) return found;
    const index = fileToModule.get(`${clean}/index${ext}`);
    if (index) return index;
  }
  for (const ext of exts) {
    const withoutExt = clean.endsWith(ext) ? clean.slice(0, -ext.length) : "";
    if (withoutExt) {
      const found = fileToModule.get(withoutExt) ?? fileToModule.get(`${withoutExt}/index${ext}`);
      if (found) return found;
    }
  }
  return undefined;
}

function resolveTargetModule(
  fromPath: string,
  spec: string,
  fileToModule: Map<string, string>,
  modulePaths: Set<string>,
  aliases: TsAliasConfig,
  workspacePackages: Map<string, string>,
): string | undefined {
  if (spec.startsWith(".")) {
    const base = posix.normalize(posix.join(posix.dirname(fromPath), spec)).replace(/^\.\//, "");
    return resolveBaseToModule(base, fileToModule, modulePaths);
  }
  // Workspace packages (monorepo): import "@app/ui" or "@app/ui/subpath".
  for (const [name, dir] of workspacePackages.entries()) {
    if (spec === name) {
      const found = resolveBaseToModule(dir, fileToModule, modulePaths);
      if (found) return found;
    }
    if (spec.startsWith(`${name}/`)) {
      const sub = spec.slice(name.length + 1);
      const found = resolveBaseToModule(posix.join(dir, sub), fileToModule, modulePaths);
      if (found) return found;
      const srcFound = resolveBaseToModule(posix.join(dir, "src", sub), fileToModule, modulePaths);
      if (srcFound) return srcFound;
    }
  }
  // tsconfig/jsconfig paths aliases (e.g. "@/*": ["src/*"]).
  const baseUrl = aliases.baseUrl && aliases.baseUrl !== "." ? aliases.baseUrl : "";
  for (const alias of aliases.paths) {
    const star = alias.pattern.indexOf("*");
    let capture = "";
    if (star < 0) {
      if (spec !== alias.pattern) continue;
    } else {
      const prefix = alias.pattern.slice(0, star);
      const suffix = alias.pattern.slice(star + 1);
      if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
      capture = spec.slice(prefix.length, suffix.length ? spec.length - suffix.length : undefined);
    }
    for (const target of alias.targets) {
      const substituted = target.includes("*") ? target.replace("*", capture) : target;
      const candidate = posix.normalize(posix.join(baseUrl || ".", substituted)).replace(/^\.\//, "");
      const found = resolveBaseToModule(candidate, fileToModule, modulePaths);
      if (found) return found;
    }
  }
  return undefined;
}

function nearestCommands(modulePath: string, commandsByDir: Map<string, string[]>): string[] {
  let dir = modulePath === "." ? "." : modulePath;
  while (true) {
    const found = commandsByDir.get(dir);
    if (found && found.length > 0) return found;
    if (dir === ".") break;
    const parent = posix.dirname(dir);
    dir = parent === "." ? "." : parent;
    if (dir === modulePath) break;
  }
  return commandsByDir.get(".") ?? [];
}

export function refreshProjectMap(store: Store, config: Config, projectID: string, force = false): ProjectMapView {
  const project = store.get<{ id: string; directory: string; name: string }>(
    "SELECT id, directory, name FROM projects WHERE id = ?",
    [projectID],
  );
  if (!project) throw new Error("projeto_inexistente");
  const maxFiles = Math.max(100, config.map?.maxFiles ?? 5000);
  const maxBytes = Math.max(16_000, config.map?.maxFileBytes ?? 512_000);
  const { files, manifests } = scanProject(project.directory, maxFiles, maxBytes);
  const head = gitInfo(project.directory).commit;
  const dirty = gitDirty(project.directory);
  const nowTs = now();

  const modulePaths = new Set<string>();
  const fileToModule = new Map<string, string>();
  for (const file of files) {
    const dir = posix.dirname(file.path);
    const modulePath = dir === "." ? "." : dir;
    fileToModule.set(file.path, modulePath);
    modulePaths.add(modulePath);
  }
  const tsAliases = loadTsAliasConfig(project.directory);
  const workspacePackages = new Map<string, string>();
  for (const manifest of manifests) {
    if (manifest.packageName) workspacePackages.set(manifest.packageName, manifest.dir === "." ? "." : manifest.dir);
  }
  const astCache = new Map<string, { symbols: Array<{ name: string; kind: string }>; imports: string[] }>();
  for (const file of files) {
    if (file.language === "ts" || file.language === "js") astCache.set(file.path, parseTsSource(file.path, file.content));
  }

  const commandsByDir = new Map<string, string[]>();
  const allCommands: string[] = [];
  for (const manifest of manifests) {
    if (manifest.commands.length === 0) continue;
    const list = commandsByDir.get(manifest.dir) ?? [];
    list.push(...manifest.commands);
    commandsByDir.set(manifest.dir, list);
    for (const command of manifest.commands) if (!allCommands.includes(command)) allCommands.push(command);
  }

  interface ModuleBuild {
    path: string;
    files: Array<{ path: string; lines: number; language: string }>;
    tests: string[];
    symbols: ModuleSymbol[];
    imports: Set<string>;
    external: Set<string>;
    dependents: Set<string>;
  }
  const builds = new Map<string, ModuleBuild>();
  for (const modulePath of [...modulePaths].sort()) {
    builds.set(modulePath, {
      path: modulePath,
      files: [],
      tests: [],
      symbols: [],
      imports: new Set(),
      external: new Set(),
      dependents: new Set(),
    });
  }
  for (const file of files) {
    const modulePath = fileToModule.get(file.path)!;
    const build = builds.get(modulePath)!;
    if (file.test) build.tests.push(file.path);
    build.files.push({ path: file.path, lines: file.lines, language: file.language });
    const symbols = astCache.get(file.path)?.symbols ?? extractSymbols(file.content, file.language);
    for (const symbol of symbols) {
      if (!build.symbols.some((item) => item.name === symbol.name)) {
        build.symbols.push({ ...symbol, file: file.path });
      }
    }
  }
  // Imports need all module paths available first.
  for (const file of files) {
    const fromModule = fileToModule.get(file.path)!;
    const build = builds.get(fromModule)!;
    const imports = astCache.get(file.path)?.imports ?? extractImports(file.content, file.language);
    for (const spec of imports) {
      const target = resolveTargetModule(file.path, spec, fileToModule, modulePaths, tsAliases, workspacePackages);
      if (target && target !== fromModule) build.imports.add(target);
      else if (!target) build.external.add(spec);
    }
  }
  for (const build of builds.values()) {
    for (const target of build.imports) {
      builds.get(target)?.dependents.add(build.path);
    }
  }

  const modules: ModuleSummary[] = [];
  const moduleRows: Array<
    Omit<ModuleMapRow, "id" | "project_id" | "source_commit_sha" | "generated_at" | "updated_at" | "git_commit_sha" | "git_path">
  > = [];
  for (const build of [...builds.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const title = build.path === "." ? "raiz" : build.path;
    const imports = [...build.imports].sort();
    const external = [...build.external].sort();
    const dependents = [...build.dependents].sort();
    const commands = nearestCommands(build.path, commandsByDir);
    const parentPath = build.path === "." ? "" : posix.dirname(build.path) === "." ? "." : posix.dirname(build.path);
    const summary = `${title}: ${build.files.length} arquivo(s), ${build.tests.length} teste(s), ${build.symbols.length} símbolo(s)${imports.length ? `, depende de ${imports.join(", ")}` : ""}${dependents.length ? `, usado por ${dependents.join(", ")}` : ""}`;
    modules.push({
      modulePath: build.path,
      parentPath,
      title,
      summary,
      filesCount: build.files.length,
      testsCount: build.tests.length,
      imports,
      external,
      dependents,
    });
    moduleRows.push({
      module_path: build.path,
      parent_path: parentPath,
      title,
      summary,
      files_json: JSON.stringify(build.files),
      symbols_json: JSON.stringify(build.symbols),
      imports_json: JSON.stringify(imports),
      external_json: JSON.stringify(external),
      dependents_json: JSON.stringify(dependents),
      tests_json: JSON.stringify(build.tests.sort()),
      commands_json: JSON.stringify(commands),
    });
  }

  const edges: Array<{ from: string; to: string }> = [];
  for (const module of modules) for (const target of module.imports) edges.push({ from: module.modulePath, to: target });
  const tests = files.filter((file) => file.test).map((file) => file.path).sort();
  const mapFiles: MapFile[] = files.map((file) => ({
    path: file.path,
    lines: file.lines,
    language: file.language,
    test: file.test,
    modulePath: fileToModule.get(file.path)!,
  }));
  const codeCount = mapFiles.filter((file) => !file.test).length;
  const summary = `${project.name || projectID}: ${modules.length} módulo(s), ${codeCount} arquivo(s) de código, ${tests.length} teste(s)${allCommands.length ? `; comandos: ${allCommands.slice(0, 4).join("; ")}` : ""}`;
  const fingerprint = sha1(
    [
      head,
      dirty ? "dirty" : "clean",
      ...files.map((file) => `${file.path}:${file.size}:${file.mtime}`).sort(),
      ...manifests.map((manifest) => `${manifest.path}:${manifest.size}:${manifest.mtime}`).sort(),
    ].join("\n"),
  );

  const existing = store.get<ProjectMapRow>("SELECT * FROM project_maps WHERE project_id = ?", [projectID]);
  if (
    !force &&
    existing &&
    existing.status === "ok" &&
    existing.fingerprint === fingerprint &&
    existing.source_commit_sha === head &&
    existing.git_dirty === (dirty ? 1 : 0)
  ) {
    return getProjectMap(store, projectID)!;
  }
  const version = (existing?.version ?? 0) + 1;
  const mapID = existing?.id ?? randomId("map");
  store.tx(() => {
    store.run(
      `INSERT INTO project_maps(id, project_id, version, summary, source_commit_sha, git_dirty, status, modules_json, edges_json, commands_json, tests_json, files_json, fingerprint, generated_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         version = excluded.version, summary = excluded.summary, source_commit_sha = excluded.source_commit_sha,
         git_dirty = excluded.git_dirty, status = excluded.status, modules_json = excluded.modules_json,
         edges_json = excluded.edges_json, commands_json = excluded.commands_json, tests_json = excluded.tests_json,
         files_json = excluded.files_json, fingerprint = excluded.fingerprint, generated_at = excluded.generated_at,
         updated_at = excluded.updated_at`,
      [
        mapID,
        projectID,
        version,
        summary,
        head,
        dirty ? 1 : 0,
        JSON.stringify(modules),
        JSON.stringify(edges),
        JSON.stringify(allCommands),
        JSON.stringify(tests),
        JSON.stringify(mapFiles),
        fingerprint,
        nowTs,
        nowTs,
      ],
    );
    store.run("DELETE FROM module_maps WHERE project_id = ?", [projectID]);
    for (const row of moduleRows) {
      store.run(
        `INSERT INTO module_maps(id, project_id, module_path, parent_path, title, summary, files_json, symbols_json, imports_json, external_json, dependents_json, tests_json, commands_json, source_commit_sha, generated_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomId("mod"),
          projectID,
          row.module_path,
          row.parent_path,
          row.title,
          row.summary,
          row.files_json,
          row.symbols_json,
          row.imports_json,
          row.external_json,
          row.dependents_json,
          row.tests_json,
          row.commands_json,
          head,
          nowTs,
          nowTs,
        ],
      );
    }
  });

  recordLedgerEvent(store, {
    projectID,
    kind: "map.updated",
    entityType: "map",
    entityID: projectID,
    payload: { version, modules: modules.length, files: mapFiles.length, tests: tests.length, commit: head, dirty },
  });
  maybeScheduleRagIndex(store, config, projectID);
  maybeScheduleGraphRebuild(store, config, projectID);
  maybeScheduleSnapshotRefresh(store, projectID, config);

  return getProjectMap(store, projectID)!;
}

export function getProjectMap(store: Store, projectID: string): ProjectMapView | undefined {
  const row = store.get<ProjectMapRow>("SELECT * FROM project_maps WHERE project_id = ?", [projectID]);
  if (!row) return undefined;
  return {
    id: row.id,
    projectID: row.project_id,
    version: row.version,
    summary: row.summary,
    sourceCommitSha: row.source_commit_sha,
    gitDirty: row.git_dirty === 1,
    status: row.status,
    modules: parseJson<ModuleSummary[]>(row.modules_json, []),
    edges: parseJson<Array<{ from: string; to: string }>>(row.edges_json, []),
    commands: parseJson<string[]>(row.commands_json, []),
    tests: parseJson<string[]>(row.tests_json, []),
    files: parseJson<MapFile[]>(row.files_json, []),
    fingerprint: row.fingerprint,
    gitCommitSha: row.git_commit_sha,
    gitPath: row.git_path,
    generatedAt: row.generated_at,
    updatedAt: row.updated_at,
  };
}

function moduleView(row: ModuleMapRow): ModuleMapView {
  return {
    id: row.id,
    projectID: row.project_id,
    modulePath: row.module_path,
    parentPath: row.parent_path,
    title: row.title,
    summary: row.summary,
    files: parseJson(row.files_json, []),
    symbols: parseJson(row.symbols_json, []),
    imports: parseJson(row.imports_json, []),
    external: parseJson(row.external_json, []),
    dependents: parseJson(row.dependents_json, []),
    tests: parseJson(row.tests_json, []),
    commands: parseJson(row.commands_json, []),
    sourceCommitSha: row.source_commit_sha,
    gitCommitSha: row.git_commit_sha ?? null,
    gitPath: row.git_path ?? null,
    generatedAt: row.generated_at,
    updatedAt: row.updated_at,
  };
}

export function getModuleMap(store: Store, projectID: string, modulePath: string): ModuleMapView | undefined {
  const row = store.get<ModuleMapRow>("SELECT * FROM module_maps WHERE project_id = ? AND module_path = ?", [
    projectID,
    modulePath,
  ]);
  return row ? moduleView(row) : undefined;
}

export function listModuleMaps(store: Store, projectID: string): ModuleMapView[] {
  return store
    .all<ModuleMapRow>("SELECT * FROM module_maps WHERE project_id = ? ORDER BY module_path", [projectID])
    .map(moduleView);
}

export function maybeScheduleMapRefresh(store: Store, config: Config, projectID: string, force = false): boolean {
  if (!config.map?.enabled) return false;
  if (!force && !config.map.autoRefresh) return false;
  const existing = getProjectMap(store, projectID);
  if (!existing && !force && !config.map.autoRefresh) return false;
  const ts = now();
  const delay = Math.max(0, config.map.refreshDelayMs ?? 3000);
  const runAfter = ts + delay;
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'map_refresh' AND project_id = ? AND state = 'pendente' LIMIT 1",
    [projectID],
  );
  if (pending) {
    store.run("UPDATE jobs SET run_after = ?, updated_at = ? WHERE id = ?", [runAfter, ts, pending.id]);
    return true;
  }
  const running = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'map_refresh' AND project_id = ? AND state = 'rodando' LIMIT 1",
    [projectID],
  );
  if (running) return false;
  store.enqueue({ kind: "map_refresh", projectID, payload: { force }, runAfter });
  return true;
}

export function renderProjectMapMarkdown(map: ProjectMapView): string {
  const lines: string[] = [];
  lines.push(`# Mapa do projeto`, "");
  lines.push(`- **Projeto:** ${map.projectID}`);
  lines.push(`- **Versão:** ${map.version}`);
  lines.push(`- **Gerado em:** ${new Date(map.generatedAt).toISOString()}`);
  lines.push(`- **Commit analisado:** ${map.sourceCommitSha || "(sem git)"}`);
  lines.push(`- **Working tree:** ${map.gitDirty ? "sujo (mapa parcial)" : "limpo"}`);
  lines.push(`- **Resumo:** ${map.summary}`);
  lines.push("", "## Comandos", "");
  if (map.commands.length === 0) lines.push("(nenhum)");
  else for (const command of map.commands) lines.push(`- ${command}`);
  lines.push("", "## Módulos", "");
  if (map.modules.length === 0) lines.push("(nenhum módulo de código detectado)");
  else {
    lines.push("| Módulo | Arquivos | Testes | Depende de |");
    lines.push("| --- | ---: | ---: | --- |");
    for (const mod of map.modules) {
      lines.push(`| ${mod.modulePath} | ${mod.filesCount} | ${mod.testsCount} | ${mod.imports.join(", ") || "—"} |`);
    }
  }
  lines.push("", "## Dependências entre módulos", "");
  if (map.edges.length === 0) lines.push("(nenhuma)");
  else for (const edge of map.edges) lines.push(`- ${edge.from} → ${edge.to}`);
  lines.push("", "## Testes", "");
  if (map.tests.length === 0) lines.push("(nenhum)");
  else for (const test of map.tests) lines.push(`- ${test}`);
  lines.push("", "## Arquivos", "");
  if (map.files.length === 0) lines.push("(nenhum)");
  else {
    lines.push("| Arquivo | Módulo | Linguagem | Linhas | Teste |");
    lines.push("| --- | --- | --- | ---: | --- |");
    for (const file of map.files) {
      lines.push(`| ${file.path} | ${file.modulePath} | ${file.language} | ${file.lines} | ${file.test ? "sim" : "não"} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderProjectMapJson(map: ProjectMapView): Record<string, unknown> {
  return {
    id: map.id,
    projectId: map.projectID,
    version: map.version,
    summary: map.summary,
    sourceCommitSha: map.sourceCommitSha,
    gitDirty: map.gitDirty,
    status: map.status,
    fingerprint: map.fingerprint,
    pointers: { ledgerCommitSha: map.gitCommitSha, ledgerPath: map.gitPath },
    generatedAt: map.generatedAt,
    updatedAt: map.updatedAt,
    commands: map.commands,
    modules: map.modules,
    edges: map.edges,
    tests: map.tests,
    files: map.files,
  };
}

export function renderModuleMapMarkdown(module: ModuleMapView): string {
  const lines: string[] = [];
  lines.push(`# Módulo: ${module.modulePath}`, "");
  lines.push(`- **Projeto:** ${module.projectID}`);
  lines.push(`- **Módulo:** ${module.modulePath}`);
  lines.push(`- **Módulo pai:** ${module.parentPath || "(nenhum)"}`);
  lines.push(`- **Resumo:** ${module.summary}`);
  lines.push(`- **Commit analisado:** ${module.sourceCommitSha || "(sem git)"}`);
  lines.push(`- **Gerado em:** ${new Date(module.generatedAt).toISOString()}`);
  lines.push("", "## Arquivos", "");
  if (module.files.length === 0) lines.push("(nenhum)");
  else for (const file of module.files) lines.push(`- ${file.path} (${file.lines} linhas, ${file.language})`);
  lines.push("", "## Símbolos", "");
  if (module.symbols.length === 0) lines.push("(nenhum)");
  else for (const symbol of module.symbols) lines.push(`- ${symbol.name} (${symbol.kind}) — ${symbol.file}`);
  lines.push("", "## Depende de", "");
  if (module.imports.length === 0) lines.push("(nenhum)");
  else for (const target of module.imports) lines.push(`- ${target}`);
  lines.push("", "## Usado por", "");
  if (module.dependents.length === 0) lines.push("(nenhum)");
  else for (const target of module.dependents) lines.push(`- ${target}`);
  lines.push("", "## Dependências externas", "");
  if (module.external.length === 0) lines.push("(nenhum)");
  else for (const target of module.external.slice(0, 40)) lines.push(`- ${target}`);
  lines.push("", "## Testes", "");
  if (module.tests.length === 0) lines.push("(nenhum)");
  else for (const test of module.tests) lines.push(`- ${test}`);
  lines.push("", "## Comandos", "");
  if (module.commands.length === 0) lines.push("(nenhum)");
  else for (const command of module.commands) lines.push(`- ${command}`);
  lines.push("");
  return lines.join("\n");
}

export function renderModuleMapJson(module: ModuleMapView): Record<string, unknown> {
  return {
    id: module.id,
    projectId: module.projectID,
    modulePath: module.modulePath,
    parentPath: module.parentPath,
    title: module.title,
    summary: module.summary,
    sourceCommitSha: module.sourceCommitSha,
    pointers: { ledgerCommitSha: module.gitCommitSha, ledgerPath: module.gitPath },
    generatedAt: module.generatedAt,
    updatedAt: module.updatedAt,
    files: module.files,
    symbols: module.symbols,
    imports: module.imports,
    external: module.external,
    dependents: module.dependents,
    tests: module.tests,
    commands: module.commands,
  };
}

/** Short deterministic summary for dynamic injection (budgeted by injection.planTokens/map.injectTokens). */
export function renderMapInjection(map: ProjectMapView, modules: ModuleMapView[], query: string): string {
  const lines: string[] = [];
  lines.push(map.summary);
  if (map.modules.length > 0) {
    const shown = map.modules.slice(0, 14);
    lines.push(`Módulos: ${shown.map((mod) => `${mod.modulePath} (${mod.filesCount} arq)`) .join(", ")}${map.modules.length > shown.length ? ` … +${map.modules.length - shown.length}` : ""}`);
  }
  const terms = contentTerms(query, 8);
  if (terms.length > 0 && modules.length > 0) {
    const relevant = modules
      .map((mod) => {
        const haystack = `${mod.modulePath} ${mod.summary} ${mod.symbols.map((s) => s.name).join(" ")}`.toLowerCase();
        const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
        return { mod, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.mod.modulePath.localeCompare(b.mod.modulePath))
      .slice(0, 3);
    for (const { mod } of relevant) lines.push(`- ${mod.summary}${mod.commands.length ? ` | comandos: ${mod.commands.slice(0, 2).join("; ")}` : ""}`);
  }
  return lines.join("\n");
}
