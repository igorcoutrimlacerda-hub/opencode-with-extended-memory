import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, getPlan } from "../src/core/plans.ts";
import { flushProjectLedger } from "../src/ledger.ts";
import { createApi } from "../src/http.ts";
import { now } from "../src/util.ts";

function gitCount(dir: string): number {
  return Number(execFileSync("git", ["-C", dir, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
}

describe("P1-04 S2 ledger reconcile + metrics", () => {
  test("reconciles pending events when HEAD already contains them (no new commit, same SHA)", () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-ledger-reconcile-"));
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.git.repoDir = join(home, "repos");
      const project = ensureProject(store, { id: "prj_reconcile", directory: home });
      const plan = createPlan(store, {
        projectID: project.id,
        title: "Plano reconcile",
        goal: "Testar reconciliação",
        scope: "ledger",
        acceptance: "idempotente",
        steps: [{ title: "Passo 1", acceptance: "ok" }],
      });

      const first = flushProjectLedger(store, config, project.id);
      expect(first.committed).toBe(true);
      expect(first.sha).toBeTruthy();
      const sha = first.sha!;
      const repoDir = join(home, "repos", project.id);
      const countBefore = gitCount(repoDir);

      // Simula janela: commit existe no Git, mas confirmação SQLite foi perdida.
      store.run("UPDATE plans SET git_commit_sha = NULL, git_path = NULL WHERE project_id = ?", [project.id]);
      store.run("DELETE FROM ledger_commits WHERE project_id = ?", [project.id]);
      store.run("DELETE FROM ledger_links WHERE project_id = ?", [project.id]);
      store.run(
        "UPDATE ledger_events SET status = 'pendente', commit_sha = NULL, last_error = 'simulated_loss' WHERE project_id = ?",
        [project.id],
      );
      const pendingBefore = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND status = 'pendente'",
        [project.id],
      )?.n ?? 0;
      expect(pendingBefore).toBeGreaterThan(0);

      const second = flushProjectLedger(store, config, project.id);
      const countAfter = gitCount(repoDir);

      // Não cria novo commit.
      expect(countAfter).toBe(countBefore);
      // Reconciliado com o MESMO SHA.
      expect(second.committed).toBe(true);
      expect(second.sha).toBe(sha);

      const events = store.all<{ status: string; commit_sha: string | null }>(
        "SELECT status, commit_sha FROM ledger_events WHERE project_id = ?",
        [project.id],
      );
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((e) => e.status === "commitado" && e.commit_sha === sha)).toBe(true);

      const commits = store.all<{ sha: string }>("SELECT sha FROM ledger_commits WHERE project_id = ?", [project.id]);
      expect(commits.map((c) => c.sha)).toContain(sha);

      const planRow = getPlan(store, project.id, plan.id)!;
      expect(planRow.gitCommitSha).toBe(sha);
      expect(planRow.gitPath).toBe(`plans/${plan.id}/plan.md`);

      const link = store.get<{ commit_sha: string; path: string }>(
        "SELECT commit_sha, path FROM ledger_links WHERE entity_type = 'plan' AND entity_id = ?",
        [plan.id],
      );
      expect(link?.commit_sha).toBe(sha);
      expect(link?.path).toBe(`plans/${plan.id}/plan.md`);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("exposes coherent lag/progress metrics in /v1/ledger and /v1/status", async () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-ledger-metrics-"));
    const store = new Store(":memory:");
    const config = defaultConfig();
    config.git.repoDir = join(home, "repos");
    config.tokenFile = join(home, "token");
    const server = createApi({ store, config });
    try {
      const project = ensureProject(store, { id: "prj_metrics", directory: home });
      // cria um evento pendente antigo controlado
      const oldTs = now() - 60_000;
      store.run(
        `INSERT INTO ledger_events(id, project_id, session_id, ts, kind, entity_type, entity_id, payload, status, attempts, commit_sha, last_error, created_at, updated_at)
         VALUES('evt_old', ?, NULL, ?, 'plan.created', 'plan', 'plan_x', '{}', 'pendente', 0, NULL, NULL, ?, ?)`,
        [project.id, oldTs, oldTs, oldTs],
      );
      // e um evento já commitado para lastProgress/lastCommit
      const committedTs = now() - 10_000;
      store.run(
        `INSERT INTO ledger_events(id, project_id, session_id, ts, kind, entity_type, entity_id, payload, status, attempts, commit_sha, last_error, created_at, updated_at)
         VALUES('evt_done', ?, NULL, ?, 'note.saved', 'note', 'note_x', '{}', 'commitado', 0, 'sha_done', NULL, ?, ?)`,
        [project.id, committedTs, committedTs, committedTs],
      );
      store.run(
        "INSERT OR REPLACE INTO ledger_commits(sha, project_id, ts, kind, summary, event_count, created_at) VALUES('sha_done', ?, ?, 'note.saved', '1 evento(s)', 1, ?)",
        [project.id, committedTs, committedTs],
      );

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("addr");
      const base = `http://127.0.0.1:${addr.port}`;
      const token = readFileSync(config.tokenFile, "utf8").trim();
      const headers = { Authorization: `Bearer ${token}` };

      const ledgerRes = await fetch(`${base}/v1/ledger?projectID=${encodeURIComponent(project.id)}`, { headers });
      expect(ledgerRes.status).toBe(200);
      const ledger = await ledgerRes.json() as any;
      expect(ledger.pending).toBe(1);
      expect(ledger.lag).toBeTruthy();
      expect(ledger.lag.oldestPendingTs).toBe(oldTs);
      expect(typeof ledger.lag.oldestPendingAgeMs).toBe("number");
      expect(ledger.lag.oldestPendingAgeMs).toBeGreaterThanOrEqual(59_000);
      expect(Array.isArray(ledger.lag.oldestPendingByKind)).toBe(true);
      expect(ledger.lag.oldestPendingByKind[0]).toMatchObject({ kind: "plan.created", ts: oldTs, count: 1 });
      expect(ledger.progress).toBeTruthy();
      expect(ledger.progress.lastCommittedEventTs).toBe(committedTs);
      expect(ledger.progress.lastCommitTs).toBe(committedTs);
      expect(ledger.progress.lastCommitSha).toBe("sha_done");
      expect(ledger.progress.lastProgressTs).toBe(committedTs);

      const statusRes = await fetch(`${base}/v1/status`, { headers });
      expect(statusRes.status).toBe(200);
      const status = await statusRes.json() as any;
      expect(status.ledger).toBeTruthy();
      expect(status.ledger.pendingEvents).toBe(1);
      expect(typeof status.ledger.oldestPendingAgeMs).toBe("number");
      expect(status.ledger.oldestPendingAgeMs).toBeGreaterThanOrEqual(59_000);
      expect(status.ledger.lastCommitTs).toBe(committedTs);
      expect(status.ledger.lastProgressTs).toBe(committedTs);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
