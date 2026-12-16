import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type SessionRow, type SlotRow } from "../src/db.ts";
import { ensureProject, getSession } from "../src/core/projects.ts";
import { refreshProjectMap } from "../src/maps.ts";
import { createPlan, setPlanCheckpoint, updatePlanStep } from "../src/core/plans.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { startTurn } from "../src/core/turn.ts";
import { inject, workingState } from "../src/core/inject.ts";
import { buildProjectSnapshot, getLatestSnapshot, renderSnapshotCompact } from "../src/snapshot.ts";
import { maybeScheduleSnapshotRefresh } from "../src/snapshot-scheduler.ts";
import { flushProjectLedger } from "../src/ledger.ts";
import { Worker } from "../src/jobs.ts";
import { createApi } from "../src/http.ts";
import { estimateTokens, now, randomId } from "../src/util.ts";

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function setupRepo(): { home: string; projectDir: string; config: ReturnType<typeof defaultConfig>; head: string } {
  const home = mkdtempSync(join(tmpdir(), "memoria-snap2-"));
  const projectDir = join(home, "projeto");
  write(projectDir, "package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
  write(projectDir, "src/a.ts", 'import { beta } from "./b";\nexport function alpha() { return beta(); }\n');
  write(projectDir, "src/b.ts", "export function beta() { return 2; }\n");
  write(projectDir, "tests/a.test.ts", 'import { alpha } from "../src/a";\nconsole.log(alpha());\n');
  execFileSync("git", ["init", "-q"], { cwd: projectDir });
  git(projectDir, ["add", "."]);
  git(projectDir, ["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);
  const head = git(projectDir, ["rev-parse", "HEAD"]);
  const config = defaultConfig();
  config.git.repoDir = join(home, "repos");
  return { home, projectDir, config, head };
}

describe("Project Snapshot Engine — Fase 2 (ledger, refresh e injeção)", () => {
  test("espelha snapshot executivo/módulos no ledger Git e grava snapshot.updated", () => {
    const { home, projectDir, config } = setupRepo();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_snap_ledger", directory: projectDir });
      refreshProjectMap(store, config, project.id);
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_ledger",
        title: "Snapshot no ledger",
        goal: "Espelhar snapshot",
        steps: [{ title: "Gerar snapshot", acceptance: "arquivos no git" }],
      });
      setPlanCheckpoint(store, project.id, plan.id, "Pronto para espelhar.", plan.steps[0]!.id);
      const built = buildProjectSnapshot(store, project.id)!;
      expect(built.changed).toBe(true);

      const flush = flushProjectLedger(store, config, project.id);
      expect(flush.committed).toBe(true);
      const repoDir = join(home, "repos", project.id);
      expect(existsSync(join(repoDir, "snapshot/project.snapshot.json"))).toBe(true);
      expect(existsSync(join(repoDir, "snapshot/project.snapshot.md"))).toBe(true);
      expect(existsSync(join(repoDir, "snapshot/modules/src.snapshot.json"))).toBe(true);
      const mirrored = JSON.parse(readFileSync(join(repoDir, "snapshot/project.snapshot.json"), "utf8")) as { version: number; snapshotId: string };
      expect(mirrored.version).toBe(1);
      expect(mirrored.snapshotId).toBe(built.snapshot.snapshotId);
      const md = readFileSync(join(repoDir, "snapshot/project.snapshot.md"), "utf8");
      expect(md).toContain("Snapshot do projeto");
      const subject = git(repoDir, ["log", "-1", "--pretty=%s"]);
      expect(subject).toContain("snapshot.updated");

      setPlanCheckpoint(store, project.id, plan.id, "Snapshot v2.", plan.steps[0]!.id);
      const built2 = buildProjectSnapshot(store, project.id)!;
      expect(built2.snapshot.version).toBe(2);
      const flush2 = flushProjectLedger(store, config, project.id);
      expect(flush2.committed).toBe(true);
      const mirrored2 = JSON.parse(readFileSync(join(repoDir, "snapshot/project.snapshot.json"), "utf8")) as { version: number };
      expect(mirrored2.version).toBe(2);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("refresh automático: mutações enfileiram snapshot_refresh e worker atualiza a versão", async () => {
    const { home, projectDir, config } = setupRepo();
    config.git = { ...config.git, enabled: false };
    config.rag = { ...config.rag, enabled: false };
    config.map = { ...config.map, enabled: false, autoRefresh: false };
    config.sleep = { ...config.sleep, checkEveryMinutes: 60 };
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_snap_job", directory: projectDir });
      refreshProjectMap(store, config, project.id);
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_job",
        title: "Plano job",
        goal: "Testar refresh automático",
        steps: [{ title: "Etapa" }],
      });
      const jobs = store.all<{ kind: string; state: string }>("SELECT kind, state FROM jobs WHERE kind = 'snapshot_refresh'");
      expect(jobs.length).toBeGreaterThanOrEqual(1);
      expect(maybeScheduleSnapshotRefresh(store, project.id, config, 0)).toBe(true);
      const worker = new Worker(store, config);
      await worker.tick();
      expect(getLatestSnapshot(store, project.id)?.version).toBe(1);
      const remaining = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente'", [project.id])?.n ?? 0;
      expect(remaining).toBe(0);

      setPlanCheckpoint(store, project.id, plan.id, "Mudou o checkpoint.", plan.steps[0]!.id);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente'", [project.id])?.n).toBeGreaterThanOrEqual(1);
      // Force immediate run by rescheduling with delay 0 then ticking.
      maybeScheduleSnapshotRefresh(store, project.id, config, 0);
      store.run("UPDATE jobs SET run_after = ? WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente'", [now(), project.id]);
      await worker.tick();
      expect(getLatestSnapshot(store, project.id)?.version).toBe(2);
      worker.stop();
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("injeção compacta por papel, deduplicação por sessão e prefixo estável preservado", () => {
    const { home, projectDir, config, head } = setupRepo();
    config.git = { ...config.git, enabled: false };
    config.rag = { ...config.rag, enabled: false };
    config.map = { ...config.map, enabled: false, autoRefresh: false };
    config.llm = { ...config.llm, enabled: false };
    config.snapshot = {
      ...config.snapshot,
      enabled: true,
      includeInInject: true,
      injectWhenChanged: true,
      executiveTokens: 170,
      compactTokens: 110,
    };
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_snap_inject", directory: projectDir });
      refreshProjectMap(store, config, project.id);
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_inj",
        title: "Implementar recurso",
        goal: "Validar injeção do snapshot",
        risks: ["mexer em autenticação"],
        acceptance: "snapshot injetado",
        steps: [{ title: "Criar módulo", acceptance: "testes passam" }],
      });
      const step = plan.steps[0]!;
      updatePlanStep(store, project.id, plan.id, step.id, {
        status: "fazendo",
        files: ["src/a.ts"],
        modulePaths: ["src"],
      });
      setPlanCheckpoint(store, project.id, plan.id, "Módulo iniciado.", step.id);

      const start = startTurn(store, config, {
        project: { id: project.id, directory: projectDir },
        sessionID: "ses_inj",
        text: "continuar implementação",
        branch: "main",
        commit: head,
      });
      expect(start.enabled).toBe(true);
      let session = getSession(store, "ses_inj")! as SessionRow;
      let slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [start.slotID])!;
      const first = inject(
        store,
        { project, session, slot, query: "continuar implementação", agent: "software-engineer", head },
        config,
      );
      expect(first.dynamic.text).toContain("Snapshot do projeto");
      expect(first.dynamic.text).toContain("Snapshot v1");
      expect(first.dynamic.text).toContain("Plano:");
      expect(first.dynamic.text).toContain("Próxima ação:");
      const state1 = store.get<{ version_injected: number }>(
        "SELECT version_injected FROM session_snapshot_state WHERE session_id = ?",
        ["ses_inj"],
      );
      expect(state1?.version_injected).toBe(1);
      const stableHash1 = first.stable.hash;

      // Same session and same snapshot version: snapshot section is omitted.
      session = getSession(store, "ses_inj")!;
      const second = inject(
        store,
        { project, session, slot, query: "outra pergunta", agent: "software-engineer", head },
        config,
      );
      expect(second.dynamic.text).not.toContain("Snapshot do projeto");
      expect(second.stable.hash).toBe(stableHash1);

      // New snapshot version re-injects in the same session while stable prefix stays identical.
      setPlanCheckpoint(store, project.id, plan.id, "Checkpoint atualizado para v2.", step.id);
      const rebuilt = buildProjectSnapshot(store, project.id)!;
      expect(rebuilt.snapshot.version).toBe(2);
      session = getSession(store, "ses_inj")!;
      const third = inject(
        store,
        { project, session, slot, query: "continuar", agent: "software-engineer", head },
        config,
      );
      expect(third.stable.hash).toBe(stableHash1);
      expect(third.dynamic.text).toContain("Snapshot v2");
      expect(third.dynamic.text).toContain("Checkpoint atualizado para v2");
      const state2 = store.get<{ version_injected: number }>(
        "SELECT version_injected FROM session_snapshot_state WHERE session_id = ?",
        ["ses_inj"],
      );
      expect(state2?.version_injected).toBe(2);

      // Subagent compact recortes: Builder gets step/acceptance/files; Planner gets objective/risks/modules.
      const snapshot = getLatestSnapshot(store, project.id)!;
      const builderText = renderSnapshotCompact(snapshot, "builder", 140);
      expect(builderText).toContain("Etapa atual:");
      expect(builderText).toContain("Aceite:");
      expect(builderText).toContain("Arquivos: src/a.ts");
      expect(builderText).not.toContain("Ponteiros:");
      const plannerText = renderSnapshotCompact(snapshot, "planner", 160);
      expect(plannerText).toContain("Objetivo:");
      expect(plannerText).toContain("Riscos:");
      expect(plannerText).toContain("Módulos");
      expect(plannerText).not.toContain("Último teste:");
      expect(estimateTokens(builderText)).toBeLessThanOrEqual(145);
      expect(estimateTokens(plannerText)).toBeLessThanOrEqual(165);

      const compactStart = startTurn(store, config, {
        project: { id: project.id, directory: projectDir },
        sessionID: "ses_builder",
        text: "implementar etapa",
        branch: "main",
        commit: head,
      });
      const builderSession = getSession(store, "ses_builder")!;
      const builderSlot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [compactStart.slotID])!;
      const compact = inject(
        store,
        {
          project,
          session: builderSession,
          slot: builderSlot,
          query: "implementar etapa",
          agent: "builder",
          compact: true,
          head,
        },
        config,
      );
      expect(compact.dynamic.text).toContain("Snapshot do projeto");
      expect(compact.dynamic.text).toContain("Etapa atual:");
      expect(compact.dynamic.text).toContain("não escrever memória");
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("reexibe snapshot após compactação/força, a cada N turnos e no workingState", () => {
    const { home, projectDir, config, head } = setupRepo();
    config.git = { ...config.git, enabled: false };
    config.rag = { ...config.rag, enabled: false };
    config.map = { ...config.map, enabled: false, autoRefresh: false };
    config.llm = { ...config.llm, enabled: false };
    config.snapshot = {
      ...config.snapshot,
      enabled: true,
      includeInInject: true,
      injectWhenChanged: true,
      executiveTokens: 170,
      compactTokens: 110,
      reinjectAfterTurns: 2,
    };
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_snap_compaction", directory: projectDir });
      refreshProjectMap(store, config, project.id);
      createPlan(store, {
        projectID: project.id,
        sessionID: "ses_comp",
        title: "Compactação",
        goal: "Validar reexibição do snapshot",
        steps: [{ title: "Etapa" }],
      });
      const started = startTurn(store, config, {
        project: { id: project.id, directory: projectDir },
        sessionID: "ses_comp",
        text: "iniciar",
        branch: "main",
        commit: head,
      });
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
      const runInject = (forceSnapshot = false) => {
        const session = getSession(store, "ses_comp")!;
        return inject(
          store,
          { project, session, slot, query: "continuar", agent: "software-engineer", head, forceSnapshot },
          config,
        );
      };
      const first = runInject();
      expect(first.dynamic.text).toContain("Snapshot do projeto");
      const state1 = store.get<{ version_injected: number; turn_count: number }>(
        "SELECT version_injected, turn_count FROM session_snapshot_state WHERE session_id = ?",
        ["ses_comp"],
      );
      expect(state1?.turn_count).toBe(0);

      // Same version within turn limit: omitted and turn_count increments.
      const second = runInject();
      expect(second.dynamic.text).not.toContain("Snapshot do projeto");
      const state2 = store.get<{ turn_count: number }>(
        "SELECT turn_count FROM session_snapshot_state WHERE session_id = ?",
        ["ses_comp"],
      );
      expect(state2?.turn_count).toBe(1);

      // Reinject after configured turns even with same version.
      const third = runInject();
      expect(third.dynamic.text).toContain("Snapshot do projeto");
      const state3 = store.get<{ turn_count: number }>(
        "SELECT turn_count FROM session_snapshot_state WHERE session_id = ?",
        ["ses_comp"],
      );
      expect(state3?.turn_count).toBe(0);

      // Explicit forceSnapshot (used by compaction hook) re-injects immediately and resets counter.
      const fourth = runInject(true);
      expect(fourth.dynamic.text).toContain("Snapshot do projeto");
      const state4 = store.get<{ turn_count: number }>(
        "SELECT turn_count FROM session_snapshot_state WHERE session_id = ?",
        ["ses_comp"],
      );
      expect(state4?.turn_count).toBe(0);

      const ws = workingState(store, project.id, "ses_comp");
      expect(ws).toContain("Snapshot:");
      expect(ws).toContain("Snapshot v");
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("refresh imediato: mutações HTTP atualizam o snapshot antes da resposta, sem esperar o worker", async () => {
    const { home, projectDir, config } = setupRepo();
    config.tokenFile = join(home, "token-http");
    config.snapshot = {
      ...config.snapshot,
      enabled: true,
      includeInInject: true,
      injectWhenChanged: true,
      reinjectAfterTurns: 25,
    };
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const project = ensureProject(store, { id: "prj_snapshot_immediate", directory: projectDir });
      const token = readFileSync(config.tokenFile, "utf8").trim();
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const issued = await (await fetch(`${base}/v1/capability/issue`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sessionID: "ses_immediate", agent: "software-engineer", projectID: project.id }),
      })).json() as { capability: string };
      const writeAuth = { ...auth, "x-memd-capability": issued.capability };
      const post = async (path: string, body: unknown) => {
        const response = await fetch(`${base}${path}`, { method: "POST", headers: writeAuth, body: JSON.stringify(body) });
        expect(response.status).toBe(200);
        return (await response.json()) as Record<string, unknown>;
      };

      const created = (await post("/v1/plans", {
        project: { id: project.id, directory: projectDir },
        sessionID: "ses_immediate",
        title: "Plano imediato",
        goal: "Validar refresh síncrono do snapshot",
        steps: [{ title: "Etapa imediata" }],
      })) as { plan: { id: string; steps: Array<{ id: string }> } };
      const first = (await (await fetch(`${base}/v1/snapshot?projectID=${project.id}`, {
        headers: { authorization: `Bearer ${token}` },
      })).json()) as { snapshot: { version: number; progress: { checkpoint: string } } };
      expect(first.snapshot.progress.checkpoint).toBe("");

      await post("/v1/plans/checkpoint", {
        projectID: project.id,
        planID: created.plan.id,
        checkpoint: "Checkpoint gravado imediatamente",
        currentStepID: created.plan.steps[0]!.id,
      });
      const second = (await (await fetch(`${base}/v1/snapshot?projectID=${project.id}`, {
        headers: { authorization: `Bearer ${token}` },
      })).json()) as { snapshot: { version: number; progress: { checkpoint: string; activePlan: { id: string } } } };
      expect(second.snapshot.progress.checkpoint).toBe("Checkpoint gravado imediatamente");
      expect(second.snapshot.progress.activePlan.id).toBe(created.plan.id);
      expect(second.snapshot.version).toBeGreaterThan(first.snapshot.version);

      // Even for a failed result, progress/run state is refreshed synchronously.
      await post("/v1/plans/result", {
        projectID: project.id,
        planID: created.plan.id,
        stepID: created.plan.steps[0]!.id,
        sessionID: "ses_immediate",
        status: "failed",
        summary: "falha imediata",
      });
      const third = (await (await fetch(`${base}/v1/snapshot?projectID=${project.id}`, {
        headers: { authorization: `Bearer ${token}` },
      })).json()) as { snapshot: { version: number; progress: { run?: { state?: string; failedAttemptsCurrentStep?: number } } } };
      expect(third.snapshot.version).toBeGreaterThan(second.snapshot.version);
      expect(third.snapshot.progress.run?.failedAttemptsCurrentStep).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
