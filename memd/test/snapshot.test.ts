import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { refreshProjectMap } from "../src/maps.ts";
import { createPlan, setPlanCheckpoint, updatePlanStep } from "../src/core/plans.ts";
import { recordToolEvidence } from "../src/core/orchestration.ts";
import { buildProjectSnapshot, getLatestSnapshot, getModuleSnapshot, renderSnapshotMarkdown } from "../src/snapshot.ts";
import { now, randomId } from "../src/util.ts";

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function setupRepo(): { home: string; projectDir: string; config: ReturnType<typeof defaultConfig> } {
  const home = mkdtempSync(join(tmpdir(), "memoria-snapshot-"));
  const projectDir = join(home, "projeto");
  write(projectDir, "package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
  write(projectDir, "src/a.ts", 'import { beta } from "./b";\nexport function alpha() { return beta(); }\n');
  write(projectDir, "src/b.ts", "export function beta() { return 2; }\n");
  write(projectDir, "src/core/c.ts", 'import { alpha } from "../a";\nexport const core = alpha();\n');
  write(projectDir, "tests/a.test.ts", 'import { alpha } from "../src/a";\nconsole.log(alpha());\n');
  execFileSync("git", ["init", "-q"], { cwd: projectDir });
  git(projectDir, ["add", "."]);
  git(projectDir, ["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);
  const config = defaultConfig();
  config.git.repoDir = join(home, "repos");
  return { home, projectDir, config };
}

describe("Project Snapshot Engine — Fase 1 determinística", () => {
  test("gera snapshot executivo + módulos com seções/hashes, reutilização incremental e saúde amarrada ao commit", () => {
    const { home, projectDir, config } = setupRepo();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_snapshot", directory: projectDir });
      const map = refreshProjectMap(store, config, project.id);
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_snap",
        title: "Implementar snapshot",
        goal: "Dar consciência situacional ao agente",
        acceptance: "snapshot determinístico e incremental",
        steps: [
          { title: "Gerar snapshot executivo", acceptance: "json + md" },
          { title: "Validar módulos", acceptance: "snapshots de módulo" },
        ],
      });
      const step1 = plan.steps[0]!;
      updatePlanStep(store, project.id, plan.id, step1.id, { status: "fazendo", files: ["src/a.ts"], modulePaths: ["src"] });
      setPlanCheckpoint(store, project.id, plan.id, "Gerador executivo pronto; validar módulos.", step1.id);
      const ts = now();
      store.run(
        "INSERT INTO tasks(id, project_id, title, state, source, created_at, updated_at) VALUES(?, ?, ?, 'aberta', 'teste', ?, ?)",
        ["task_snap", project.id, "Validar snapshot em src/a.ts", ts, ts],
      );

      const head = git(projectDir, ["rev-parse", "HEAD"]);
      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "12 pass" },
        branch: "main",
        commitSha: head,
      });

      const first = buildProjectSnapshot(store, project.id)!;
      expect(first.changed).toBe(true);
      expect(first.snapshot.version).toBe(1);
      expect(first.snapshot.snapshotId).toMatch(/^snap_/);
      expect(first.snapshot.source.commit).toBe(head);
      expect(first.snapshot.source.dirty).toBe(false);
      expect((first.snapshot.health as { tests: string }).tests).toBe("passed");
      expect((first.snapshot.health as { status: string }).status).toBe("ok");
      expect((first.snapshot.progress as { activePlan: { id: string } }).activePlan.id).toBe(plan.id);
      expect((first.snapshot.progress as { checkpoint: string }).checkpoint).toContain("Gerador executivo pronto");
      expect((first.snapshot.pointers as { plan: string }).plan).toBe(`plans/${plan.id}/steps.json`);
      expect((first.snapshot.modules as { items: Array<{ modulePath: string }> }).items.map((m) => m.modulePath)).toEqual(
        expect.arrayContaining(["src", "src/core", "tests"]),
      );
      expect(first.markdown).toContain("Snapshot do projeto");
      expect(first.markdown).toContain("## Saúde");
      expect(first.markdown).toContain("Implementar snapshot");
      expect(first.markdown).toContain("src/a.ts");
      expect(map.version).toBeGreaterThan(0);

      const srcModule = getModuleSnapshot(store, project.id, "src")!;
      expect(srcModule.summary).toContain("src");
      expect(srcModule.dependencies.dependents).toEqual(expect.arrayContaining(["src/core", "tests"]));
      expect(srcModule.dependencies.external).toEqual([]);
      expect(srcModule.interfaces.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(["alpha", "beta"]));
      expect(srcModule.knownIssues.join(" ")).toContain("Validar snapshot");
      expect(srcModule.pointers.ledger).toBe("snapshot/modules/src.snapshot.json");

      // Idempotent: no new version or row when nothing changed.
      const second = buildProjectSnapshot(store, project.id)!;
      expect(second.changed).toBe(false);
      expect(second.snapshot.version).toBe(1);
      expect(second.snapshot.sections.identity?.hash).toBe(first.snapshot.sections.identity?.hash);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM project_snapshots WHERE project_id = ?", [project.id])?.n).toBe(1);

      // Section-level change increments version and preserves identity meta timestamp.
      const identityUpdatedAt = first.snapshot.sections.identity!.updatedAt;
      setPlanCheckpoint(store, project.id, plan.id, "Validando snapshots de módulo agora.", step1.id);
      const third = buildProjectSnapshot(store, project.id)!;
      expect(third.changed).toBe(true);
      expect(third.snapshot.version).toBe(2);
      expect(third.snapshot.sections.identity?.reused).toBe(true);
      expect(third.snapshot.sections.identity?.updatedAt).toBe(identityUpdatedAt);
      expect(third.snapshot.sections.progress?.reused).toBe(false);
      expect(third.snapshot.sections.progress?.updatedAt).toBeGreaterThanOrEqual(identityUpdatedAt);
      expect(renderSnapshotMarkdown(third.snapshot)).toContain("Validando snapshots de módulo agora.");

      // New commit invalidates health/tests (evidence was for the previous commit).
      write(projectDir, "src/a.ts", 'import { beta } from "./b";\nexport function alpha() { return beta() + 1; }\n');
      git(projectDir, ["add", "."]);
      git(projectDir, ["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "change"]);
      const newHead = git(projectDir, ["rev-parse", "HEAD"]);
      const fourth = buildProjectSnapshot(store, project.id)!;
      expect(fourth.changed).toBe(true);
      expect(fourth.snapshot.version).toBe(3);
      expect(fourth.snapshot.source.commit).toBe(newHead);
      const health = fourth.snapshot.health as { tests: string; lastTest: { commit: string } };
      expect(health.tests).toBe("stale");
      expect(health.lastTest.commit).toBe(head);
      const latest = getLatestSnapshot(store, project.id)!;
      expect(latest.version).toBe(3);
      const moduleRows = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM module_snapshots WHERE project_id = ?", [project.id])?.n ?? 0;
      expect(moduleRows).toBeGreaterThanOrEqual(3);

      // Dirty working tree also marks tests as stale.
      write(projectDir, "src/b.ts", "export function beta() { return 3; }\n");
      const fifth = buildProjectSnapshot(store, project.id)!;
      expect(fifth.changed).toBe(true);
      expect(fifth.snapshot.source.dirty).toBe(true);
      expect((fifth.snapshot.health as { tests: string }).tests).toBe("stale");
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("endpoints GET snapshot/markdown e POST refresh respeitam capability e retornam snapshot", async () => {
    const { home, projectDir, config } = setupRepo();
    config.tokenFile = join(home, "token");
    const store = new Store(":memory:");
    const { createApi } = await import("../src/http.ts");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const project = ensureProject(store, { id: "prj_snapshot_http", directory: projectDir });
      refreshProjectMap(store, config, project.id);
      const token = execFileSync("cat", [config.tokenFile], { encoding: "utf8" }).trim();
      const auth = { authorization: `Bearer ${token}` };
      const get = await fetch(`${base}/v1/snapshot?projectID=${project.id}`, { headers: auth });
      expect(get.status).toBe(200);
      const got = (await get.json()) as { snapshot: { version: number }; markdown: string };
      expect(got.snapshot.version).toBe(1);
      expect(got.markdown).toContain("Snapshot do projeto");
      const md = await fetch(`${base}/v1/snapshot/markdown?projectID=${project.id}`, { headers: auth });
      expect(md.status).toBe(200);

      const denied = await fetch(`${base}/v1/snapshot/refresh`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ projectID: project.id }),
      });
      expect(denied.status).toBe(403);

      const issued = await fetch(`${base}/v1/capability/issue`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ sessionID: "ses_snap_http", agent: "software-engineer", projectID: project.id }),
      });
      const cap = (await issued.json()) as { capability: string };
      const refreshed = await fetch(`${base}/v1/snapshot/refresh`, {
        method: "POST",
        headers: { ...auth, "x-memd-capability": cap.capability, "content-type": "application/json" },
        body: JSON.stringify({ projectID: project.id }),
      });
      expect(refreshed.status).toBe(200);
      const body = (await refreshed.json()) as { changed: boolean; snapshot: { version: number }; moduleCount: number };
      expect(body.changed).toBe(false);
      expect(body.snapshot.version).toBe(1);
      expect(body.moduleCount).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
