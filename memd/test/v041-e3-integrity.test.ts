import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { recordLedgerEvent } from "../src/ledger-events.ts";
import { flushProjectLedger, projectRepoDir } from "../src/ledger.ts";
import { maybeScheduleSnapshotRefresh } from "../src/snapshot-scheduler.ts";
import { buildProjectSnapshot, getLatestSnapshot } from "../src/snapshot.ts";
import { claimJob, MAX_ATTEMPTS, recoverInterruptedJobs, Worker } from "../src/jobs.ts";
import { now } from "../src/util.ts";

function count(store: Store, sql: string, params: string[] = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

function gitCount(dir: string): number {
  try {
    return Number(
      execFileSync("git", ["-C", dir, "rev-list", "--count", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
  } catch {
    return 0;
  }
}

function makeConfig(home: string) {
  const config = defaultConfig();
  config.git.enabled = true;
  config.git.repoDir = join(home, "repos");
  config.embeddings.mode = "off";
  config.snapshot.enabled = false;
  config.map.enabled = false;
  config.rag.enabled = false;
  return config;
}

describe("v0.4.1 E3 — integridade concorrente do ledger, snapshot e jobs", () => {
  test("COR-03: falha simulada de git não marca commitado nem SHA e pendentes recuperam no flush seguinte", () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-e3-gitfail-"));
    const store = new Store(":memory:");
    try {
      const config = makeConfig(home);
      const project = ensureProject(store, { id: "prj_e3_gitfail", directory: home });
      const dir = projectRepoDir(config, project.id);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
      const hook = join(dir, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\necho 'falha simulada de git' >&2\nexit 1\n");
      chmodSync(hook, 0o755);

      recordLedgerEvent(store, {
        projectID: project.id,
        kind: "note.saved",
        entityType: "note",
        entityID: "note_e3_fail",
        payload: { n: 1 },
        delayMs: 0,
      });

      const failed = flushProjectLedger(store, config, project.id);
      expect(failed.committed).toBe(false);
      expect(failed.sha).toBeUndefined();
      expect(gitCount(dir)).toBe(0);

      const afterFail = store.all<{ status: string; commit_sha: string | null; last_error: string | null; attempts: number }>(
        "SELECT status, commit_sha, last_error, attempts FROM ledger_events WHERE project_id = ?",
        [project.id],
      );
      expect(afterFail).toHaveLength(1);
      expect(afterFail[0]?.status).toBe("pendente");
      expect(afterFail[0]?.commit_sha).toBeNull();
      expect(afterFail[0]?.last_error).toContain("falha_git");
      expect(afterFail[0]?.attempts).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_commits WHERE project_id = ?", [project.id])).toBe(0);

      // Retry é reagendado em job pendente.
      const retryJob = store.get<{ id: string; run_after: number }>(
        "SELECT id, run_after FROM jobs WHERE kind = 'ledger_commit' AND project_id = ? AND state = 'pendente' LIMIT 1",
        [project.id],
      );
      expect(retryJob).toBeTruthy();
      expect(retryJob!.run_after).toBeGreaterThan(now());

      // Remove a falha simulada; flush seguinte recupera os pendentes.
      rmSync(hook, { force: true });
      const recovered = flushProjectLedger(store, config, project.id);
      expect(recovered.committed).toBe(true);
      expect(recovered.sha).toBeTruthy();
      expect(gitCount(dir)).toBe(1);
      const afterRecover = store.all<{ status: string; commit_sha: string | null; last_error: string | null }>(
        "SELECT status, commit_sha, last_error FROM ledger_events WHERE project_id = ?",
        [project.id],
      );
      expect(afterRecover).toHaveLength(1);
      expect(afterRecover[0]?.status).toBe("commitado");
      expect(afterRecover[0]?.commit_sha).toBe(recovered.sha!);
      expect(afterRecover[0]?.last_error).toBeNull();
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_commits WHERE project_id = ?", [project.id])).toBe(1);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("COR-04: flush concorrente (Promise.all) e sequencial gera 1 commit, sem duplicar links, e remove lock stale", async () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-e3-lock-"));
    const store = new Store(":memory:");
    try {
      const config = makeConfig(home);
      const project = ensureProject(store, { id: "prj_e3_lock", directory: home });
      recordLedgerEvent(store, {
        projectID: project.id,
        kind: "note.saved",
        entityType: "note",
        entityID: "note_e3_lock",
        payload: { n: 1 },
        delayMs: 0,
      });
      recordLedgerEvent(store, {
        projectID: project.id,
        kind: "task.created",
        entityType: "task",
        entityID: "task_e3_lock",
        payload: { n: 2 },
        delayMs: 0,
      });

      const [first, second] = await Promise.all([
        Promise.resolve().then(() => flushProjectLedger(store, config, project.id)),
        Promise.resolve().then(() => flushProjectLedger(store, config, project.id)),
      ]);
      const committed = [first, second].filter((result) => result.committed);
      expect(committed).toHaveLength(1);
      const sha = committed[0]!.sha!;
      expect(sha).toBeTruthy();
      const dir = projectRepoDir(config, project.id);
      expect(gitCount(dir)).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_commits WHERE project_id = ?", [project.id])).toBe(1);
      const events = store.all<{ status: string; commit_sha: string | null }>(
        "SELECT status, commit_sha FROM ledger_events WHERE project_id = ?",
        [project.id],
      );
      expect(events).toHaveLength(2);
      expect(events.every((event) => event.status === "commitado" && event.commit_sha === sha)).toBe(true);
      const links = store.all<{ entity_type: string; entity_id: string; commit_sha: string }>(
        "SELECT entity_type, entity_id, commit_sha FROM ledger_links WHERE project_id = ?",
        [project.id],
      );
      expect(links).toHaveLength(2);
      expect(new Set(links.map((link) => `${link.entity_type}:${link.entity_id}`)).size).toBe(2);
      expect(links.every((link) => link.commit_sha === sha)).toBe(true);

      const third = flushProjectLedger(store, config, project.id);
      expect(third.committed).toBe(false);
      expect(third.reason).toBe("sem_eventos");
      expect(gitCount(dir)).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_commits WHERE project_id = ?", [project.id])).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_links WHERE project_id = ?", [project.id])).toBe(2);

      // Lockfile stale (crash anterior) é detectado por TTL e removido.
      const lockPath = `${dir}.lock`;
      const old = new Date(Date.now() - 10 * 60_000);
      writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: old.getTime(), token: "stale" }));
      utimesSync(lockPath, old, old);
      recordLedgerEvent(store, {
        projectID: project.id,
        kind: "note.saved",
        entityType: "note",
        entityID: "note_e3_lock_2",
        payload: { n: 3 },
        delayMs: 0,
      });
      const fourth = flushProjectLedger(store, config, project.id);
      expect(fourth.committed).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
      expect(gitCount(dir)).toBe(2);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("COR-04: dois processos concorrentes no mesmo projeto/DB geram apenas 1 commit", async () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-e3-mp-"));
    const dbPath = join(home, "memoria.db");
    const repoDir = join(home, "repos");
    let store = new Store(dbPath);
    const projectID = "prj_e3_mp";
    try {
      const config = makeConfig(home);
      config.git.repoDir = repoDir;
      const project = ensureProject(store, { id: projectID, directory: home });
      recordLedgerEvent(store, {
        projectID: project.id,
        kind: "note.saved",
        entityType: "note",
        entityID: "note_e3_mp",
        payload: { n: 1 },
        delayMs: 0,
      });
      recordLedgerEvent(store, {
        projectID: project.id,
        kind: "task.created",
        entityType: "task",
        entityID: "task_e3_mp",
        payload: { n: 2 },
        delayMs: 0,
      });
      store.close();

      const script = join(home, "flush-child.ts");
      const srcDir = join(import.meta.dir, "..", "src");
      const ledgerUrl = pathToFileURL(join(srcDir, "ledger.ts")).href;
      const configUrl = pathToFileURL(join(srcDir, "config.ts")).href;
      const dbUrl = pathToFileURL(join(srcDir, "db.ts")).href;
      writeFileSync(
        script,
        [
          `import { flushProjectLedger } from ${JSON.stringify(ledgerUrl)};`,
          `import { defaultConfig } from ${JSON.stringify(configUrl)};`,
          `import { Store } from ${JSON.stringify(dbUrl)};`,
          `const [dbPath, repoDir, projectID] = process.argv.slice(2);`,
          `const store = new Store(dbPath);`,
          `const config = defaultConfig();`,
          `config.git.enabled = true;`,
          `config.git.repoDir = repoDir;`,
          `try {`,
          `  const result = flushProjectLedger(store, config, projectID);`,
          `  console.log(JSON.stringify(result));`,
          `} finally {`,
          `  store.close();`,
          `}`,
          ``,
        ].join("\n"),
      );

      const runChild = () =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [script, dbPath, repoDir, projectID], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk) => (stdout += String(chunk)));
          child.stderr.on("data", (chunk) => (stderr += String(chunk)));
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        });

      const results = await Promise.all([runChild(), runChild()]);
      for (const result of results) {
        expect(result.code).toBe(0);
      }
      const outputs = results.map((result) => {
        const line = result.stdout.trim().split("\n").pop() ?? "{}";
        return JSON.parse(line) as { committed: boolean; sha?: string };
      });
      const committed = outputs.filter((output) => output.committed);
      expect(committed).toHaveLength(1);
      const sha = committed[0]!.sha!;
      expect(sha).toBeTruthy();

      store = new Store(dbPath);
      const dir = join(repoDir, projectID);
      expect(gitCount(dir)).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_commits WHERE project_id = ?", [projectID])).toBe(1);
      const events = store.all<{ status: string; commit_sha: string | null }>(
        "SELECT status, commit_sha FROM ledger_events WHERE project_id = ?",
        [projectID],
      );
      expect(events).toHaveLength(2);
      expect(events.every((event) => event.status === "commitado" && event.commit_sha === sha)).toBe(true);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_links WHERE project_id = ?", [projectID])).toBe(2);
    } finally {
      try {
        store.close();
      } catch {
        // já fechado
      }
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("COR-07: refresh solicitado durante snapshot_refresh em execução agenda e executa nova atualização", async () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-e3-snap-"));
    const projectDir = join(home, "projeto");
    mkdirSync(join(projectDir, "src"), { recursive: true });
    writeFileSync(join(projectDir, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
    writeFileSync(join(projectDir, "src/a.ts"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    execFileSync("git", ["-C", projectDir, "add", "."]);
    execFileSync("git", ["-C", projectDir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const config = defaultConfig();
    config.git = { ...config.git, enabled: false };
    config.rag = { ...config.rag, enabled: false };
    config.map = { ...config.map, enabled: false, autoRefresh: false };
    config.sleep = { ...config.sleep, checkEveryMinutes: 60 };
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_e3_snap", directory: projectDir });
      const initial = buildProjectSnapshot(store, project.id)!;
      expect(initial.snapshot.version).toBe(1);

      // Simula snapshot_refresh em execução.
      const runningId = store.enqueue({ kind: "snapshot_refresh", projectID: project.id, payload: {}, runAfter: now() });
      store.run("UPDATE jobs SET state = 'rodando', attempts = attempts + 1, updated_at = ? WHERE id = ?", [now(), runningId]);

      writeFileSync(join(projectDir, "src/a.ts"), "export const a = 2;\n");
      expect(maybeScheduleSnapshotRefresh(store, project.id, config, 0)).toBe(true);
      const pending = store.get<{ id: string; payload: string }>(
        "SELECT id, payload FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente' LIMIT 1",
        [project.id],
      );
      expect(pending).toBeTruthy();
      expect((JSON.parse(pending!.payload) as { rerun?: boolean }).rerun).toBe(true);
      // Coalesce: segundo pedido durante a execução não duplica o pendente.
      expect(maybeScheduleSnapshotRefresh(store, project.id, config, 0)).toBe(true);
      expect(
        count(
          store,
          "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente'",
          [project.id],
        ),
      ).toBe(1);

      // Job em execução conclui; worker executa o rerun pendente e gera nova versão do snapshot.
      store.run("UPDATE jobs SET state = 'concluido', updated_at = ? WHERE id = ?", [now(), runningId]);
      const worker = new Worker(store, config);
      await worker.tick();
      expect(
        count(
          store,
          "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente'",
          [project.id],
        ),
      ).toBe(0);
      expect(getLatestSnapshot(store, project.id)?.version).toBe(2);
      const executed = store.get<{ state: string; attempts: number }>(
        "SELECT state, attempts FROM jobs WHERE id = ?",
        [pending!.id],
      );
      expect(executed?.state).toBe("concluido");
      expect(executed?.attempts).toBe(1);
      worker.stop();
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("COR-06: claim atômico impede dois workers de executarem o mesmo job", async () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.git = { ...config.git, enabled: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.snapshot = { ...config.snapshot, enabled: false };
      config.sleep = { ...config.sleep, checkEveryMinutes: 60 };
      const project = ensureProject(store, { id: "prj_e3_claim", directory: tmpdir() });
      const jobID = store.enqueue({ kind: "kind_desconhecido_e3", projectID: project.id, payload: {}, runAfter: now() });
      expect(claimJob(store, jobID)).toBe(true);
      expect(claimJob(store, jobID)).toBe(false);
      expect(store.get<{ state: string; attempts: number }>("SELECT state, attempts FROM jobs WHERE id = ?", [jobID])).toEqual({
        state: "rodando",
        attempts: 1,
      });

      store.run("UPDATE jobs SET state = 'pendente', run_after = ? WHERE id = ?", [now(), jobID]);
      const workerA = new Worker(store, config);
      const workerB = new Worker(store, config);
      const [resultA, resultB] = await Promise.all([workerA.tick(), workerB.tick()]);
      expect(resultA.processed + resultB.processed).toBe(1);
      const job = store.get<{ state: string; attempts: number }>("SELECT state, attempts FROM jobs WHERE id = ?", [jobID]);
      expect(job?.state).toBe("pendente");
      expect(job?.attempts).toBe(2);
      workerA.stop();
      workerB.stop();
    } finally {
      store.close();
    }
  });

  test("COR-06: job que falha repetidamente atinge 'falhou' em MAX_ATTEMPTS", async () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.git = { ...config.git, enabled: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.snapshot = { ...config.snapshot, enabled: false };
      config.sleep = { ...config.sleep, checkEveryMinutes: 60 };
      const worker = new Worker(store, config);
      const jobID = store.enqueue({ kind: "kind_desconhecido_e3", payload: {}, runAfter: now() });
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        store.run("UPDATE jobs SET run_after = ? WHERE id = ?", [now() - 1, jobID]);
        await worker.tick();
      }
      const job = store.get<{ state: string; attempts: number; last_error: string | null }>(
        "SELECT state, attempts, last_error FROM jobs WHERE id = ?",
        [jobID],
      );
      expect(job?.state).toBe("falhou");
      expect(job?.attempts).toBe(MAX_ATTEMPTS);
      expect(job?.last_error).toContain("job_desconhecido");
      expect(count(store, "SELECT COUNT(*) AS n FROM discard_log WHERE reason = 'job_falhou'")).toBe(1);

      store.run("UPDATE jobs SET run_after = ? WHERE id = ?", [now() - 1, jobID]);
      await worker.tick();
      expect(store.get<{ attempts: number }>("SELECT attempts FROM jobs WHERE id = ?", [jobID])?.attempts).toBe(MAX_ATTEMPTS);
      worker.stop();
    } finally {
      store.close();
    }
  });

  test("COR-06: recuperação de jobs 'rodando' incrementa attempts e marca falhou no limite", () => {
    const store = new Store(":memory:");
    try {
      const ts = now();
      const insertRunning = (id: string, attempts: number) =>
        store.run(
          `INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at)
           VALUES(?, 'snapshot_refresh', NULL, NULL, '{}', 'rodando', ?, ?, ?, ?)`,
          [id, attempts, ts, ts, ts],
        );
      insertRunning("job_rec_ok", 1);
      insertRunning("job_rec_limit", MAX_ATTEMPTS - 1);
      const result = recoverInterruptedJobs(store, ts);
      expect(result).toEqual({ requeued: 1, failed: 1 });
      expect(
        store.get<{ state: string; attempts: number; run_after: number }>(
          "SELECT state, attempts, run_after FROM jobs WHERE id = ?",
          ["job_rec_ok"],
        ),
      ).toEqual({ state: "pendente", attempts: 2, run_after: ts });
      expect(store.get<{ state: string; attempts: number }>("SELECT state, attempts FROM jobs WHERE id = ?", ["job_rec_limit"])).toEqual({
        state: "falhou",
        attempts: MAX_ATTEMPTS,
      });
      expect(count(store, "SELECT COUNT(*) AS n FROM discard_log WHERE reason = 'job_falhou'")).toBe(1);
    } finally {
      store.close();
    }
  });
});
