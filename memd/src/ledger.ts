import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import type { Config } from "./config.ts";
import type { EpisodeRow, NoteRow, ProjectRow, Store, TaskRow } from "./db.ts";
import { getPlan, renderPlanJson, renderPlanMarkdown, restorePlanSnapshot } from "./core/plans.ts";
import { ensureEmbedding } from "./core/embeddings.ts";
import { invalidateStable } from "./core/projects.ts";
import { recordLedgerEvent } from "./ledger-events.ts";
import { maybeScheduleGraphRebuild } from "./graph.ts";
import {
  getProjectMap,
  listModuleMaps,
  renderModuleMapJson,
  renderModuleMapMarkdown,
  renderProjectMapJson,
  renderProjectMapMarkdown,
} from "./maps.ts";
import { clip, expandHome, fmtDay, normalizeWs, now, randomId, sha1 } from "./util.ts";
import { getLatestSnapshot, moduleSnapshotSlug, renderSnapshotMarkdown } from "./snapshot.ts";

interface LedgerEventRow {
  id: string;
  project_id: string;
  session_id: string | null;
  ts: number;
  kind: string;
  entity_type: string;
  entity_id: string;
  payload: string;
  status: string;
  attempts: number;
  commit_sha: string | null;
  last_error: string | null;
}

function realPathOf(path: string): string {
  const abs = resolve(path);
  if (existsSync(abs)) return realpathSync(abs);
  let current = abs;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return abs;
    tail.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync(current), ...tail);
}

/**
 * Garante que `target` esteja confinado a `root` (prefixo com separador),
 * resolvendo symlinks via realpath quando o caminho existe. Rejeita
 * `target === root` salvo quando `allowRoot` é explícito.
 */
export function assertInsideDir(
  root: string,
  target: string,
  opts: { allowRoot?: boolean; code?: string } = {},
): string {
  const code = opts.code ?? "caminho_fora_do_repositorio";
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  const contains = (base: string, candidate: string): boolean => {
    if (candidate === base) return Boolean(opts.allowRoot);
    const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
    return candidate.startsWith(prefix);
  };
  if (!contains(resolvedRoot, resolvedTarget)) throw new Error(code);
  const realRoot = realPathOf(resolvedRoot);
  const realTarget = realPathOf(resolvedTarget);
  if (!contains(realRoot, realTarget)) throw new Error(code);
  return resolvedTarget;
}

export function safeProjectDir(projectID: string): string {
  const raw = typeof projectID === "string" ? projectID : "";
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!raw || !clean) throw new Error("projectID_invalido");
  if (clean === "." || clean === ".." || clean.includes("/") || clean.includes("\\") || clean.includes(sep)) {
    throw new Error("caminho_fora_do_repositorio");
  }
  return clean;
}

function projectRepoRoot(config: Config): string {
  return resolve(expandHome(config.git.repoDir || "~/.memd/repos"));
}

export function projectRepoDir(config: Config, projectID: string): string {
  const root = projectRepoRoot(config);
  const dir = resolve(root, safeProjectDir(projectID));
  assertInsideDir(root, dir);
  return dir;
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasHead(dir: string): boolean {
  try {
    git(dir, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function writeIfChanged(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) {
    try {
      if (readFileSync(file, "utf8") === content) return;
    } catch {
      // rewrite below
    }
  }
  writeFileSync(file, content);
}

function ensureRepo(config: Config, dir: string): void {
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    try {
      git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    } catch {
      // keep default branch if symbolic-ref is unavailable
    }
  }
  writeIfChanged(join(dir, ".gitignore"), "node_modules/\n.DS_Store\n*.tmp\n");
  if (!existsSync(join(dir, "README.md"))) {
    writeIfChanged(
      join(dir, "README.md"),
      "# Repositório local de memória\n\n" +
        "Espelho versionado da memória do projeto gerado pelo `memd`.\n" +
        "Arquivos: `events/` (append-only), `notes/`, `tasks/`, `episodes/` e `plans/`.\n" +
        "A fonte operacional é o SQLite em `~/.memd/memoria.db`; este repositório é 100% local.\n",
    );
  }
}

function eventPayload(event: LedgerEventRow): unknown {
  try {
    return JSON.parse(event.payload) as unknown;
  } catch {
    return {};
  }
}

function writeNoteSnapshot(store: Store, dir: string, projectID: string, noteID: string, paths: string[]): void {
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND project_id = ?", [noteID, projectID]);
  const rel = `notes/${noteID}.json`;
  const full = join(dir, rel);
  if (!note) {
    rmSync(full, { force: true });
    paths.push(rel);
    return;
  }
  const files = store.all<{ path: string; commit_sha: string }>("SELECT path, commit_sha FROM note_files WHERE note_id = ? ORDER BY path", [noteID]);
  const aliases = store.get<{ aliases: string; model: string }>("SELECT aliases, model FROM note_aliases WHERE note_id = ?", [noteID]);
  const sources = store.all<{ slot_id: string; kind: string; evidence_type: string }>(
    "SELECT slot_id, kind, evidence_type FROM note_sources WHERE note_id = ? ORDER BY slot_id, kind",
    [noteID],
  );
  writeIfChanged(full, `${JSON.stringify({ ...note, files, aliases: aliases ?? null, sources }, null, 2)}\n`);
  paths.push(rel);
}

function writeTaskSnapshot(store: Store, dir: string, projectID: string, taskID: string, paths: string[]): void {
  const task = store.get<TaskRow>("SELECT * FROM tasks WHERE id = ? AND project_id = ?", [taskID, projectID]);
  const rel = `tasks/${taskID}.json`;
  const full = join(dir, rel);
  if (!task) {
    rmSync(full, { force: true });
    paths.push(rel);
    return;
  }
  writeIfChanged(full, `${JSON.stringify(task, null, 2)}\n`);
  paths.push(rel);
}

function writeEpisodeSnapshot(store: Store, dir: string, projectID: string, episodeID: string, paths: string[]): void {
  const row = store.get<EpisodeRow>("SELECT * FROM episodes WHERE id = ? AND project_id = ?", [episodeID, projectID]);
  const rel = `episodes/${episodeID}.json`;
  const full = join(dir, rel);
  if (!row) {
    rmSync(full, { force: true });
    paths.push(rel);
    return;
  }
  writeIfChanged(full, `${JSON.stringify(row, null, 2)}\n`);
  paths.push(rel);
}

function writePlanSnapshot(store: Store, dir: string, projectID: string, planID: string, paths: string[]): void {
  const plan = getPlan(store, projectID, planID);
  const base = `plans/${planID}`;
  if (!plan) {
    rmSync(join(dir, base), { recursive: true, force: true });
    return;
  }
  const mdRel = `${base}/plan.md`;
  const jsonRel = `${base}/steps.json`;
  writeIfChanged(join(dir, mdRel), renderPlanMarkdown(plan));
  writeIfChanged(join(dir, jsonRel), `${JSON.stringify(renderPlanJson(plan), null, 2)}\n`);
  paths.push(mdRel, jsonRel);
}

function moduleFsPath(modulePath: string): string {
  if (modulePath === ".") return "root";
  return modulePath
    .split("/")
    .map((segment) => segment.replace(/[^a-zA-Z0-9._-]/g, "_") || "_")
    .join("/");
}

function writeSnapshotFiles(store: Store, dir: string, projectID: string, paths: string[]): void {
  const snapshot = getLatestSnapshot(store, projectID);
  const snapshotDir = join(dir, "snapshot");
  if (!snapshot) {
    rmSync(snapshotDir, { recursive: true, force: true });
    return;
  }
  writeIfChanged(join(dir, "snapshot/project.snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
  writeIfChanged(join(dir, "snapshot/project.snapshot.md"), `${renderSnapshotMarkdown(snapshot)}\n`);
  paths.push("snapshot/project.snapshot.json", "snapshot/project.snapshot.md");
  const modulesDir = join(dir, "snapshot/modules");
  const written = new Set<string>();
  const rows = store.all<{ module_path: string; snapshot_json: string }>(
    "SELECT module_path, snapshot_json FROM module_snapshots WHERE project_id = ? ORDER BY module_path",
    [projectID],
  );
  for (const row of rows) {
    const rel = `snapshot/modules/${moduleSnapshotSlug(row.module_path)}.snapshot.json`;
    let content = row.snapshot_json;
    try {
      content = JSON.stringify(JSON.parse(row.snapshot_json), null, 2);
    } catch {
      // keep raw snapshot
    }
    writeIfChanged(join(dir, rel), `${content}\n`);
    paths.push(rel);
    written.add(`${moduleSnapshotSlug(row.module_path)}.snapshot.json`);
  }
  if (existsSync(modulesDir)) {
    try {
      for (const entry of readdirSync(modulesDir)) {
        if (!written.has(entry)) rmSync(join(modulesDir, entry), { force: true });
      }
    } catch {
      // limpeza best-effort
    }
  }
}

function writeProjectMapSnapshot(store: Store, dir: string, projectID: string, paths: string[]): void {
  const map = getProjectMap(store, projectID);
  if (!map) {
    rmSync(join(dir, "maps"), { recursive: true, force: true });
    return;
  }
  writeIfChanged(join(dir, "maps/project.md"), renderProjectMapMarkdown(map));
  writeIfChanged(join(dir, "maps/project.json"), `${JSON.stringify(renderProjectMapJson(map), null, 2)}\n`);
  paths.push("maps/project.md", "maps/project.json");
  for (const module of listModuleMaps(store, projectID)) {
    const base = `maps/modules/${moduleFsPath(module.modulePath)}`;
    writeIfChanged(join(dir, `${base}/map.md`), renderModuleMapMarkdown(module));
    writeIfChanged(join(dir, `${base}/map.json`), `${JSON.stringify(renderModuleMapJson(module), null, 2)}\n`);
    paths.push(`${base}/map.md`, `${base}/map.json`);
  }
}

export interface FlushResult {
  committed: boolean;
  sha?: string;
  events?: number;
  files?: number;
  reason?: string;
}

const LEDGER_LOCK_TTL_MS = 60_000;
const LEDGER_LOCK_WAIT_MS = 20_000;
const LEDGER_LOCK_POLL_MS = 25;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

interface ProjectLedgerLock {
  path: string;
  token: string;
}

/** Lockfile por projeto pai (fora do repo Git para não ser versionado), com TTL/stale detection. */
function acquireProjectLedgerLock(dir: string): { lock?: ProjectLedgerLock; reason?: string } {
  const lockPath = `${dir}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + LEDGER_LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }));
      } finally {
        closeSync(fd);
      }
      return { lock: { path: lockPath, token } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let stale = false;
    let exists = true;
    try {
      const stat = statSync(lockPath);
      if (Date.now() - stat.mtimeMs > LEDGER_LOCK_TTL_MS) {
        stale = true;
      } else {
        try {
          const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { ts?: unknown };
          if (typeof parsed.ts === "number" && Date.now() - parsed.ts > LEDGER_LOCK_TTL_MS) stale = true;
        } catch {
          // lock em escrita/legado: usa mtime
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") exists = false;
    }
    if (!exists) continue;
    if (stale) {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // corrida com outro processo; tenta novamente
      }
      continue;
    }
    if (Date.now() >= deadline) return { reason: "lock_ocupado" };
    sleepSync(LEDGER_LOCK_POLL_MS);
  }
}

function releaseProjectLedgerLock(lock: ProjectLedgerLock): void {
  try {
    const raw = readFileSync(lock.path, "utf8");
    if (raw.includes(lock.token)) rmSync(lock.path, { force: true });
  } catch {
    // lock já removido (stale ou por outro processo)
  }
}

function scheduleLedgerRetry(store: Store, projectID: string, attempts: number): void {
  const ts = now();
  const delay = Math.min(60_000, 2_000 * 2 ** Math.min(5, Math.max(0, attempts - 1)));
  const runAfter = ts + delay;
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'ledger_commit' AND project_id = ? AND state = 'pendente' LIMIT 1",
    [projectID],
  );
  if (pending) {
    store.run(
      "UPDATE jobs SET run_after = CASE WHEN run_after > ? THEN run_after ELSE ? END, updated_at = ? WHERE id = ?",
      [runAfter, runAfter, ts, pending.id],
    );
    return;
  }
  store.enqueue({ kind: "ledger_commit", projectID, payload: { retry: true }, runAfter });
}

/** COR-03: sem commit comprovado, mantém eventos pendentes com last_error e agenda retry. */
function deferLedgerEvents(store: Store, projectID: string, events: LedgerEventRow[], message: string): void {
  const ts = now();
  const error = clip(message, 500);
  store.tx(() => {
    for (const event of events) {
      store.run(
        "UPDATE ledger_events SET status = 'pendente', attempts = attempts + 1, commit_sha = NULL, last_error = ?, updated_at = ? WHERE id = ? AND status = 'pendente'",
        [error, ts, event.id],
      );
    }
  });
  const maxAttempts = events.reduce((max, event) => Math.max(max, event.attempts), 0) + 1;
  scheduleLedgerRetry(store, projectID, maxAttempts);
}

export function flushProjectLedger(store: Store, config: Config, projectID: string): FlushResult {
  if (!config.git.enabled) {
    store.tx(() => {
      store.run("UPDATE ledger_events SET status = 'ignorado', updated_at = ? WHERE project_id = ? AND status = 'pendente'", [now(), projectID]);
    });
    return { committed: false, reason: "git_desativado" };
  }
  const dir = projectRepoDir(config, projectID);
  const acquired = acquireProjectLedgerLock(dir);
  if (!acquired.lock) return { committed: false, reason: acquired.reason ?? "lock_ocupado" };
  try {
    return flushProjectLedgerLocked(store, config, projectID, dir);
  } finally {
    releaseProjectLedgerLock(acquired.lock);
  }
}

function flushProjectLedgerLocked(store: Store, config: Config, projectID: string, dir: string): FlushResult {
  const events = store.all<LedgerEventRow>(
    "SELECT * FROM ledger_events WHERE project_id = ? AND status = 'pendente' ORDER BY ts, id LIMIT 500",
    [projectID],
  );
  if (events.length === 0) return { committed: false, reason: "sem_eventos" };

  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  const paths: string[] = [];
  const entityPaths = new Map<string, string>();
  let sha: string | undefined;

  try {
    ensureRepo(config, dir);
    const firstCommit = !hasHead(dir);
    const snapshotAll = firstCommit || events.some((event) => event.kind === "ledger.snapshot");
    const affected = new Set<string>();

    for (const event of events) {
      const date = fmtDay(event.ts);
      const rel = `events/${date}/${event.ts}-${event.id}.json`;
      const file = join(dir, rel);
      writeIfChanged(
        file,
        `${JSON.stringify(
          {
            id: event.id,
            projectID: event.project_id,
            sessionID: event.session_id,
            ts: event.ts,
            kind: event.kind,
            entityType: event.entity_type,
            entityID: event.entity_id,
            payload: eventPayload(event),
          },
          null,
          2,
        )}\n`,
      );
      paths.push(rel);
      if (event.entity_type && event.entity_id) affected.add(`${event.entity_type}:${event.entity_id}`);
    }

    if (snapshotAll) {
      for (const row of store.all<{ id: string }>("SELECT id FROM notes WHERE project_id = ? AND valid = 1", [projectID])) {
        affected.add(`note:${row.id}`);
      }
      for (const row of store.all<{ id: string }>("SELECT id FROM tasks WHERE project_id = ?", [projectID])) {
        affected.add(`task:${row.id}`);
      }
      for (const row of store.all<{ id: string }>("SELECT id FROM episodes WHERE project_id = ?", [projectID])) {
        affected.add(`episode:${row.id}`);
      }
      for (const row of store.all<{ id: string }>("SELECT id FROM plans WHERE project_id = ?", [projectID])) {
        affected.add(`plan:${row.id}`);
      }
      if (getProjectMap(store, projectID)) affected.add(`map:${projectID}`);
      if (getLatestSnapshot(store, projectID)) affected.add(`snapshot:${projectID}`);
      writeIfChanged(
        join(dir, "project.json"),
        `${JSON.stringify(
          { id: project?.id ?? projectID, name: project?.name ?? "", directory: project?.directory ?? "", remote: project?.remote ?? "", updatedAt: now() },
          null,
          2,
        )}\n`,
      );
      paths.push("project.json");
    }

    for (const key of affected) {
      const [type, id] = key.split(":", 2);
      if (!id) continue;
      if (type === "note") {
        writeNoteSnapshot(store, dir, projectID, id, paths);
        entityPaths.set(key, `notes/${id}.json`);
      } else if (type === "task") {
        writeTaskSnapshot(store, dir, projectID, id, paths);
        entityPaths.set(key, `tasks/${id}.json`);
      } else if (type === "episode") {
        writeEpisodeSnapshot(store, dir, projectID, id, paths);
        entityPaths.set(key, `episodes/${id}.json`);
      } else if (type === "plan") {
        writePlanSnapshot(store, dir, projectID, id, paths);
        entityPaths.set(key, `plans/${id}/plan.md`);
      } else if (type === "map") {
        writeProjectMapSnapshot(store, dir, projectID, paths);
        entityPaths.set(key, "maps/project.md");
      } else if (type === "snapshot") {
        writeSnapshotFiles(store, dir, projectID, paths);
        entityPaths.set(key, "snapshot/project.snapshot.json");
      }
    }

    git(dir, ["add", "-A"]);
    let staged = "";
    try {
      staged = git(dir, ["diff", "--cached", "--name-only"]);
    } catch {
      staged = "";
    }
    if (staged.length > 0) {
      const kinds = [...new Set(events.map((event) => event.kind))];
      const message = `memoria(${projectID.slice(0, 12)}): ${events.length} evento(s) [${kinds.slice(0, 6).join(", ")}]`;
      git(dir, [
        "-c",
        `user.name=${config.git.authorName}`,
        "-c",
        `user.email=${config.git.authorEmail}`,
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        message,
      ]);
      sha = git(dir, ["rev-parse", "HEAD"]);
    } else {
      // Reconciliação: commit já existe no Git mas confirmação SQLite foi perdida.
      // Só atribui SHA quando TODOS os eventos pendentes estão comprovadamente no HEAD.
      const shaCand = hasHead(dir) ? git(dir, ["rev-parse", "HEAD"]) : undefined;
      if (shaCand && events.length > 0) {
        const allPresent = events.every((event) => {
          const rel = `events/${fmtDay(event.ts)}/${event.ts}-${event.id}.json`;
          try {
            git(dir, ["cat-file", "-e", `${shaCand}:${rel}`]);
            return true;
          } catch {
            return false;
          }
        });
        if (allPresent) sha = shaCand;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deferLedgerEvents(store, projectID, events, `falha_git: ${message}`);
    return { committed: false, reason: clip(`falha_git: ${message}`, 300), events: events.length };
  }

  if (!sha) {
    deferLedgerEvents(store, projectID, events, "commit_git_nao_confirmado");
    return { committed: false, reason: "commit_git_nao_confirmado", events: events.length };
  }

  const ts = now();
  const commitSha = sha;
  store.tx(() => {
    for (const event of events) {
      store.run("UPDATE ledger_events SET status = 'commitado', commit_sha = ?, last_error = NULL, updated_at = ? WHERE id = ?", [
        commitSha,
        ts,
        event.id,
      ]);
    }
    store.run(
      "INSERT OR REPLACE INTO ledger_commits(sha, project_id, ts, kind, summary, event_count, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
      [
        commitSha,
        projectID,
        ts,
        [...new Set(events.map((event) => event.kind))].join(","),
        `${events.length} evento(s) [${[...new Set(events.map((event) => event.kind))].slice(0, 6).join(", ")}]`,
        events.length,
        ts,
      ],
    );
    for (const [key, path] of entityPaths) {
      const [type, id] = key.split(":", 2);
      if (!type || !id) continue;
      store.run(
        `INSERT INTO ledger_links(entity_type, entity_id, project_id, commit_sha, path, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity_type, entity_id) DO UPDATE SET project_id = excluded.project_id, commit_sha = excluded.commit_sha,
           path = excluded.path, updated_at = excluded.updated_at`,
        [type, id, projectID, commitSha, path, ts],
      );
      if (type === "plan") {
        store.run("UPDATE plans SET git_commit_sha = ?, git_path = ? WHERE id = ? AND project_id = ?", [commitSha, path, id, projectID]);
      } else if (type === "map") {
        store.run("UPDATE project_maps SET git_commit_sha = ?, git_path = ? WHERE project_id = ?", [commitSha, path, id]);
        const mapRow = store.get<{ id: string }>("SELECT id FROM project_maps WHERE project_id = ?", [id]);
        if (mapRow) {
          store.run("UPDATE plans SET map_commit_sha = ? WHERE project_id = ? AND map_id = ?", [commitSha, id, mapRow.id]);
        }
        for (const mod of store.all<{ module_path: string }>("SELECT module_path FROM module_maps WHERE project_id = ?", [id])) {
          const modPath = `maps/modules/${moduleFsPath(mod.module_path)}/map.md`;
          store.run("UPDATE module_maps SET git_commit_sha = ?, git_path = ? WHERE project_id = ? AND module_path = ?", [
            commitSha,
            modPath,
            id,
            mod.module_path,
          ]);
          store.run(
            `INSERT INTO ledger_links(entity_type, entity_id, project_id, commit_sha, path, updated_at)
             VALUES('module_map', ?, ?, ?, ?, ?)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET project_id = excluded.project_id, commit_sha = excluded.commit_sha,
               path = excluded.path, updated_at = excluded.updated_at`,
            [`${id}:${mod.module_path}`, id, commitSha, modPath, ts],
          );
        }
      }
    }
    // Record hashes of snapshot files written by the daemon so reverse sync ignores its own writes.
    for (const rel of paths) {
      if (!rel.startsWith("notes/") && !rel.startsWith("plans/")) continue;
      if (!rel.endsWith(".json")) continue;
      const full = join(dir, rel);
      if (existsSync(full)) syncPathHash(store, projectID, rel, sha1(readFileSync(full, "utf8")), ts);
      else store.run("DELETE FROM ledger_sync WHERE project_id = ? AND path = ?", [projectID, rel]);
    }
  });

  const remaining = store.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND status = 'pendente'",
    [projectID],
  )?.n ?? 0;
  if (remaining > 0) {
    store.enqueue({ kind: "ledger_commit", projectID, payload: {}, runAfter: now() });
  }
  maybeScheduleGraphRebuild(store, config, projectID);

  return { committed: true, sha: commitSha, events: events.length, files: paths.length };
}

export interface RestoreResult {
  restored: boolean;
  entityType: string;
  entityID: string;
  entity?: unknown;
  reason?: string;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Restores a note or plan snapshot from the project's local git ledger into SQLite. */
export function restoreFromLedger(
  store: Store,
  config: Config,
  input: { projectID: string; commitSha: string; entityType: string; entityID: string },
): RestoreResult {
  const { projectID, commitSha, entityType, entityID } = input;
  if (!config.git.enabled) return { restored: false, entityType, entityID, reason: "git_desativado" };
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return { restored: false, entityType, entityID, reason: "projeto_inexistente" };
  const dir = projectRepoDir(config, projectID);
  if (!existsSync(join(dir, ".git"))) return { restored: false, entityType, entityID, reason: "repositorio_inexistente" };
  const relPath = entityType === "note" ? `notes/${entityID}.json` : entityType === "plan" ? `plans/${entityID}/steps.json` : "";
  if (!relPath) return { restored: false, entityType, entityID, reason: "tipo_invalido" };
  let raw = "";
  try {
    raw = git(dir, ["show", `${commitSha}:${relPath}`]);
  } catch {
    return { restored: false, entityType, entityID, reason: "snapshot_nao_encontrado" };
  }
  let snapshot: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { restored: false, entityType, entityID, reason: "snapshot_invalido" };
    }
    snapshot = parsed as Record<string, unknown>;
  } catch {
    return { restored: false, entityType, entityID, reason: "snapshot_invalido" };
  }

  if (entityType === "plan") {
    // COR-09: rejeita entityID/planId inválido ou divergente e bloqueia sobrescrita cross-project.
    if (!entityID || !/^[A-Za-z0-9._-]+$/.test(entityID)) {
      return { restored: false, entityType, entityID, reason: "id_invalido" };
    }
    if (typeof snapshot.planId !== "string" || snapshot.planId !== entityID) {
      return { restored: false, entityType, entityID, reason: "plan_id_divergente" };
    }
    const existingPlan = store.get<{ project_id: string }>("SELECT project_id FROM plans WHERE id = ?", [entityID]);
    if (existingPlan && existingPlan.project_id !== projectID) {
      return { restored: false, entityType, entityID, reason: "plano_de_outro_projeto" };
    }
    const plan = restorePlanSnapshot(store, projectID, snapshot, entityID);
    if (!plan) return { restored: false, entityType, entityID, reason: "snapshot_invalido" };
    return { restored: true, entityType, entityID, entity: plan };
  }

  return restoreNoteSnapshot(store, config, projectID, entityID, snapshot, commitSha);
}

const NOTE_TYPES_SET = new Set(["fato", "decisao", "preferencia", "comando", "licao", "restricao"]);
const VALID_ROLES = new Set(["software-engineer", "planner", "builder"]);

function sanitizeAgentRoles(raw: unknown): string {
  if (Array.isArray(raw)) {
    return JSON.stringify(raw.filter((item): item is string => typeof item === "string" && VALID_ROLES.has(item)));
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return JSON.stringify(parsed.filter((item): item is string => typeof item === "string" && VALID_ROLES.has(item)));
      }
    } catch {
      // ignore invalid JSON, fall back to empty roles
    }
  }
  return "[]";
}

export function restoreNoteSnapshot(
  store: Store,
  config: Config,
  projectID: string,
  noteID: string,
  snapshot: Record<string, unknown>,
  restoredFrom?: string,
  eventKind = "note.restored",
  mode: "restore" | "sync" = "restore",
): RestoreResult {
  const entityType = "note";
  const entityID = noteID;
  const statement = textOr(snapshot.statement, "");
  if (!statement) return { restored: false, entityType, entityID, reason: "snapshot_invalido" };
  const rawScope = textOr(snapshot.scope, "projeto");
  const rawType = textOr(snapshot.type, "fato");
  let scope = rawScope;
  let type = rawType;
  let status = textOr(snapshot.status, "hipotese") === "confirmada" ? "confirmada" : "hipotese";
  let source = textOr(snapshot.source, "extrator");
  let evidence = textOr(snapshot.evidence, "");
  let evidenceType = textOr(snapshot.evidence_type, "assistente");
  let validValue = numOr(snapshot.valid, 1) ? 1 : 0;
  const existingNote = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [noteID]);
  if (existingNote && existingNote.project_id !== projectID) {
    return { restored: false, entityType, entityID, reason: "nota_de_outro_projeto" };
  }
  if (mode === "sync") {
    if (!/^note_[A-Za-z0-9_-]+$/.test(noteID)) {
      return { restored: false, entityType, entityID, reason: "id_invalido" };
    }
    if (rawScope !== "projeto") {
      return { restored: false, entityType, entityID, reason: "scope_proibido_em_sync" };
    }
    if (!NOTE_TYPES_SET.has(rawType)) {
      return { restored: false, entityType, entityID, reason: "tipo_invalido" };
    }
    if (snapshot.valid !== undefined && numOr(snapshot.valid, 1) !== 1) {
      return { restored: false, entityType, entityID, reason: "remocao_proibida_em_sync" };
    }
    if (statement.length > 1000) {
      return { restored: false, entityType, entityID, reason: "snapshot_invalido" };
    }
    const forgotten = store.get<{ n: number }>(
      "SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [projectID, sha1(normalizeWs(statement).toLowerCase())],
    );
    if (forgotten) return { restored: false, entityType, entityID, reason: "nota_esquecida" };
    if (existingNote?.archived === 1) {
      return { restored: false, entityType, entityID, reason: "nota_arquivada" };
    }
    if (!evidence.trim()) {
      return { restored: false, entityType, entityID, reason: "evidencia_obrigatoria_em_sync" };
    }
    if (status === "confirmada" && evidenceType !== "usuario" && evidenceType !== "teste") {
      status = "hipotese";
    }
    if (!["usuario", "teste", "ferramenta", "assistente"].includes(evidenceType)) evidenceType = "assistente";
    scope = "projeto";
    type = rawType;
    source = "sync";
    validValue = 1;
  }
  const ts = now();
  store.tx(() => {
    store.run(
      `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot, episode_id,
         confirmations, times_seen, importance, valid, replaced_by, source, conditions, created_at, updated_at, last_used_at, use_count)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         project_id = excluded.project_id, scope = excluded.scope, type = excluded.type, statement = excluded.statement,
         status = excluded.status, evidence = excluded.evidence, evidence_type = excluded.evidence_type,
         evidence_slot = excluded.evidence_slot, episode_id = excluded.episode_id, confirmations = excluded.confirmations,
         times_seen = excluded.times_seen, importance = excluded.importance, valid = excluded.valid,
         replaced_by = excluded.replaced_by, source = excluded.source, conditions = excluded.conditions,
         created_at = excluded.created_at, updated_at = excluded.updated_at, last_used_at = excluded.last_used_at,
         use_count = excluded.use_count`,
      [
        entityID,
        projectID,
        scope,
        type,
        statement,
        status,
        evidence,
        evidenceType,
        typeof snapshot.evidence_slot === "string" ? snapshot.evidence_slot : null,
        typeof snapshot.episode_id === "string" ? snapshot.episode_id : null,
        numOr(snapshot.confirmations, 0),
        numOr(snapshot.times_seen, 1),
        numOr(snapshot.importance, 0.5),
        validValue,
        typeof snapshot.replaced_by === "string" ? snapshot.replaced_by : null,
        source,
        typeof snapshot.conditions === "string" ? snapshot.conditions : null,
        numOr(snapshot.created_at, ts),
        ts,
        typeof snapshot.last_used_at === "number" ? snapshot.last_used_at : null,
        numOr(snapshot.use_count, 0),
      ],
    );
    store.run("DELETE FROM note_sources WHERE note_id = ?", [entityID]);
    store.run("DELETE FROM note_files WHERE note_id = ?", [entityID]);
    store.run("DELETE FROM note_aliases WHERE note_id = ?", [entityID]);
    if (Array.isArray(snapshot.files)) {
      for (const item of snapshot.files) {
        if (!item || typeof item !== "object") continue;
        const file = item as Record<string, unknown>;
        const path = textOr(file.path, "");
        if (!path) continue;
        store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [
          entityID,
          path,
          textOr(file.commit_sha, ""),
        ]);
      }
    }
    if (Array.isArray(snapshot.sources)) {
      for (const item of snapshot.sources) {
        if (!item || typeof item !== "object") continue;
        const source = item as Record<string, unknown>;
        const slotID = textOr(source.slot_id, "");
        if (!slotID) continue;
        store.run("INSERT OR IGNORE INTO note_sources(note_id, slot_id, kind, evidence_type) VALUES(?, ?, ?, ?)", [
          entityID,
          slotID,
          textOr(source.kind, "origem"),
          textOr(source.evidence_type, "assistente"),
        ]);
      }
    }
    if (snapshot.aliases && typeof snapshot.aliases === "object") {
      const alias = snapshot.aliases as Record<string, unknown>;
      store.run("INSERT OR REPLACE INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, ?, ?, ?)", [
        entityID,
        textOr(alias.aliases, ""),
        textOr(alias.model, ""),
        ts,
      ]);
    }
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [entityID])!;
    store.indexNote(note);
    ensureEmbedding(store, note, config.embeddings.mode, config.embeddings.dim);
  });
  invalidateStable(store, projectID);
  recordLedgerEvent(store, {
    projectID,
    kind: eventKind,
    entityType: "note",
    entityID,
    payload: { noteID: entityID, restoredFrom: restoredFrom ?? null },
  });
  return { restored: true, entityType, entityID, entity: store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [entityID]) };
}

function syncPathHash(store: Store, projectID: string, rel: string, hash: string, ts: number): void {
  store.run(
    `INSERT INTO ledger_sync(project_id, path, hash, updated_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(project_id, path) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at`,
    [projectID, rel, hash, ts],
  );
}

export function syncFromGit(store: Store, config: Config, projectID: string): { updated: number; plans: number; notes: number; errors: string[] } {
  const result = { updated: 0, plans: 0, notes: 0, errors: [] as string[] };
  if (!config.git.enabled || config.git.syncFromGit === false) return result;
  const dir = projectRepoDir(config, projectID);
  if (!existsSync(join(dir, ".git"))) return result;
  const known = new Map<string, string>();
  for (const row of store.all<{ path: string; hash: string }>("SELECT path, hash FROM ledger_sync WHERE project_id = ?", [projectID])) {
    known.set(row.path, row.hash);
  }
  const ts = now();
  const syncPlan = (rel: string): void => {
    const full = join(dir, rel);
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      return;
    }
    const hash = sha1(content);
    if (known.get(rel) === hash) return;
    try {
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("snapshot_invalido");
      const snapshot = parsed as Record<string, unknown>;
      const entryID = rel.split("/")[1] ?? "";
      if (!entryID || !/^[A-Za-z0-9._-]+$/.test(entryID)) throw new Error("id_invalido");
      if (typeof snapshot.planId !== "string" || snapshot.planId !== entryID) throw new Error("plan_id_invalido");
      if (snapshot.steps !== undefined && !Array.isArray(snapshot.steps)) throw new Error("steps_invalidos");
      const existingPlan = store.get<{ project_id: string }>("SELECT project_id FROM plans WHERE id = ?", [entryID]);
      if (existingPlan && existingPlan.project_id !== projectID) throw new Error("plano_de_outro_projeto");
      const plan = restorePlanSnapshot(store, projectID, snapshot, entryID);
      if (!plan) throw new Error("snapshot_invalido");
      syncPathHash(store, projectID, rel, hash, ts);
      result.updated++;
      result.plans++;
    } catch (error) {
      const reason = (error as Error).message;
      store.run(
        "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, NULL, ?, 'sync_rejected', ?)",
        [randomId("disc"), projectID, ts, JSON.stringify({ path: rel, reason })],
      );
      syncPathHash(store, projectID, rel, hash, ts);
      result.errors.push(`${rel}: ${reason}`);
    }
  };
  const syncNote = (rel: string): void => {
    const full = join(dir, rel);
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      return;
    }
    const hash = sha1(content);
    if (known.get(rel) === hash) return;
    try {
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("snapshot_invalido");
      const noteID = posix.basename(rel).replace(/\.json$/, "");
      const restored = restoreNoteSnapshot(
        store,
        config,
        projectID,
        noteID,
        parsed as Record<string, unknown>,
        undefined,
        "note.imported",
        "sync",
      );
      if (!restored.restored) throw new Error(restored.reason ?? "snapshot_invalido");
      syncPathHash(store, projectID, rel, hash, ts);
      result.updated++;
      result.notes++;
    } catch (error) {
      const reason = (error as Error).message;
      store.run(
        "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, NULL, ?, 'sync_rejected', ?)",
        [randomId("disc"), projectID, ts, JSON.stringify({ path: rel, reason })],
      );
      syncPathHash(store, projectID, rel, hash, ts);
      result.errors.push(`${rel}: ${reason}`);
    }
  };
  const plansDir = join(dir, "plans");
  if (existsSync(plansDir)) {
    for (const entry of readdirSyncSafe(plansDir)) {
      const rel = `plans/${entry}/steps.json`;
      if (existsSync(join(dir, rel))) syncPlan(rel);
    }
  }
  const notesDir = join(dir, "notes");
  if (existsSync(notesDir)) {
    for (const entry of readdirSyncSafe(notesDir)) {
      if (entry.endsWith(".json")) syncNote(`notes/${entry}`);
    }
  }
  return result;
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** Purge operation: rebuilds the local project repo from current SQLite state, erasing prior history. */
export function resetProjectLedger(store: Store, config: Config, projectID: string): FlushResult {
  const root = projectRepoRoot(config);
  const dir = projectRepoDir(config, projectID);
  assertInsideDir(root, dir);
  rmSync(dir, { recursive: true, force: true });
  store.tx(() => {
    store.run("DELETE FROM ledger_sync WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM ledger_events WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM ledger_commits WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM ledger_links WHERE project_id = ?", [projectID]);
    store.run("UPDATE plans SET git_commit_sha = NULL, git_path = NULL, map_commit_sha = NULL WHERE project_id = ?", [projectID]);
    store.run("UPDATE project_maps SET git_commit_sha = NULL, git_path = NULL WHERE project_id = ?", [projectID]);
    store.run("UPDATE module_maps SET git_commit_sha = NULL, git_path = NULL WHERE project_id = ?", [projectID]);
  });
  recordLedgerEvent(store, {
    projectID,
    kind: "ledger.snapshot",
    entityType: "project",
    entityID: projectID,
    payload: { reason: "purge_reset" },
    delayMs: 0,
  });
  return flushProjectLedger(store, config, projectID);
}
