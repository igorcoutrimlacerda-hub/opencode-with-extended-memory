import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type SlotRow } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { startTurn } from "../src/core/turn.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { searchNotes } from "../src/core/search.ts";
import { createPlan, getPlan, recordPlanResult, updatePlanStep } from "../src/core/plans.ts";
import {
  acquirePlanLease,
  recordToolEvidence,
  releasePlanLease,
  startPlanStep,
  verifyStepAcceptance,
} from "../src/core/orchestration.ts";
import { checkStale, revalidateProject } from "../src/core/revalidate.ts";
import { buildProjectSnapshot } from "../src/snapshot.ts";
import { projectIdentity, now } from "../src/util.ts";

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 }).trim();
}
function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function createClones(root: string): { dirA: string; dirB: string; remote: string; head: string } {
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  mkdirSync(origin, { recursive: true });
  git(["init", "-q", "--bare", "--initial-branch=main", origin]);
  mkdirSync(seed, { recursive: true });
  write(seed, "package.json", JSON.stringify({ name: "evidence-workspace", private: true, type: "module" }));
  write(seed, "src/feature.js", "export const value = 1;\n");
  write(seed, "tests/run.js", "console.log('ok');\n");
  git(["init", "-q", "--initial-branch=main"], seed);
  git(["add", "."], seed);
  git(["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"], seed);
  git(["branch", "-M", "main"], seed);
  git(["remote", "add", "origin", origin], seed);
  git(["push", "-q", "-u", "origin", "main"], seed);
  const dirA = join(root, "copy-a");
  const dirB = join(root, "copy-b");
  git(["clone", "-q", origin, dirA]);
  git(["clone", "-q", origin, dirB]);
  return { dirA, dirB, remote: origin, head: git(["rev-parse", "HEAD"], dirA) };
}

function baseConfig() {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.git = { ...config.git, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: true, includeInInject: false };
  return config;
}

describe("P0-01 — evidência vinculada à cópia de trabalho, arquivos e tentativa", () => {
  test("01A duas cópias com mesmo remoto/commit: decisão compartilhada, evidência isolada por workspace e B exige teste atual", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01a-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, dirB, remote, head } = createClones(root);
      const idA = projectIdentity(dirA).id;
      const idB = projectIdentity(dirB).id;
      expect(idA).toBe(idB);
      const project = ensureProject(store, { id: idA, directory: dirA, remote });

      // Decisão compartilhada no projectID.
      const startedA = startTurn(store, config, { project: { id: idA, directory: dirA }, sessionID: "ses_a", text: "Decisão compartilhada: validar com node tests/run.js.", commit: head });
      const slotA = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [startedA.slotID])!;
      const saved = saveVerifiedNote(store, project, slotA, { statement: "Validar com node tests/run.js.", type: "decisao", evidence: "Decisão compartilhada: validar com node tests/run.js." }, { source: "usuario" }, { mode: "off", dim: 512 });
      expect(saved.note).toBeDefined();
      ensureSession(store, { sessionID: "ses_builder_a", projectID: idA, directory: dirA });
      ensureSession(store, { sessionID: "ses_builder_b", projectID: idA, directory: dirB });
      ensureSession(store, { sessionID: "ses_a", projectID: idA, directory: dirA });
      ensureSession(store, { sessionID: "ses_b", projectID: idA, directory: dirB });

      const plan = createPlan(store, {
        projectID: idA, sessionID: "ses_a", title: "Plano entre cópias", goal: "Validar evidência por workspace",
        steps: [
          { title: "Etapa A", doneWhen: [{ id: "tests", kind: "test", description: "teste passa", command: "node tests/run.js" }] },
          { title: "Etapa B", doneWhen: [{ id: "tests", kind: "test", description: "teste passa", command: "node tests/run.js" }] },
        ],
      });
      const [stepA, stepB] = plan.steps;
      const startedStepA = startPlanStep(store, idA, plan.id, "ses_a");
      expect(startedStepA.ok && startedStepA.stepID).toBe(stepA!.id);
      recordToolEvidence(store, { projectID: idA, sessionID: "ses_builder_a", tool: "bash", status: "completed", input: { command: "node tests/run.js" }, output: { output: "ok" }, commitSha: head });
      const doneA = recordPlanResult(store, idA, plan.id, stepA!.id, { sessionID: "ses_a", status: "completed", summary: "A concluída", tests: { command: "node tests/run.js", passed: true } });
      expect(doneA?.plan.steps.find((s) => s.id === stepA!.id)?.status).toBe("concluida");
      // A decisão compartilhada continua recuperável pelo projectID.
      expect(searchNotes(store, { projectID: idA, query: "validar node tests", includeHypotheses: true, limit: 5 }).length).toBeGreaterThan(0);
      releasePlanLease(store, idA, plan.id, "ses_a");

      // Em B, alterar arquivo relevante sem commit e tentar concluir a etapa com a evidência antiga de A.
      write(dirB, "src/feature.js", "export const value = 2; // dirty em B\n");
      ensureSession(store, { sessionID: "ses_b", projectID: idA, directory: dirB });
      const startedStepB = startPlanStep(store, idA, plan.id, "ses_b");
      expect(startedStepB.ok && startedStepB.stepID).toBe(stepB!.id);
      expect(() =>
        recordPlanResult(store, idA, plan.id, stepB!.id, { sessionID: "ses_b", status: "completed", summary: "B sem evidência própria", tests: { command: "node tests/run.js", passed: true } }),
      ).toThrow(/criterios_de_aceite_nao_atendidos:.*tests/);
      expect(getPlan(store, idA, plan.id)?.steps.find((s) => s.id === stepB!.id)?.status).not.toBe("concluida");
      // Evidência atual em B permite concluir B.
      recordToolEvidence(store, { projectID: idA, sessionID: "ses_builder_b", tool: "bash", status: "completed", input: { command: "node tests/run.js" }, output: { output: "ok" }, commitSha: head });
      const doneB = recordPlanResult(store, idA, plan.id, stepB!.id, { sessionID: "ses_b", status: "completed", summary: "B concluída", tests: { command: "node tests/run.js", passed: true } });
      expect(doneB?.plan.status).toBe("concluido");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("01B edição local sem commit reavalia nota e snapshot stale com o mesmo HEAD", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01b-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, head } = createClones(root);
      const projectID = projectIdentity(dirA).id;
      const project = ensureProject(store, { id: projectID, directory: dirA });
      const started = startTurn(store, config, { project: { id: projectID, directory: dirA }, sessionID: "ses_01b", text: "Decisão: src/feature.js exporta value igual a 1.", commit: head });
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
      const saved = saveVerifiedNote(store, project, slot, { statement: "src/feature.js exporta value igual a 1.", type: "decisao", evidence: "src/feature.js exporta value igual a 1.", files: ["src/feature.js"] }, { source: "usuario" }, { mode: "off", dim: 512 });
      expect(saved.note).toBeDefined();
      recordToolEvidence(store, { projectID, sessionID: "ses_01b", tool: "bash", status: "completed", input: { command: "bun test" }, output: { output: "pass" }, commitSha: head });
      const clean = buildProjectSnapshot(store, projectID)!;
      expect(clean.snapshot.source.dirty).toBe(false);
      expect((clean.snapshot.health as { tests?: string }).tests).toBe("passed");
      // Aquece cache de revalidação.
      const first = revalidateProject(store, projectID, dirA, head);
      expect(first.checked).toBeGreaterThanOrEqual(0);
      const note = store.get<import("../src/db.ts").NoteRow>("SELECT * FROM notes WHERE id = ?", [saved.note!.id])!;
      const before = checkStale(store, note, dirA, head, { remaining: 2 });
      expect(before.stale).toBe(false);
      // Edita arquivo citado sem commit, mantendo o mesmo HEAD.
      write(dirA, "src/feature.js", "export const value = 2; // editado localmente\n");
      const after = checkStale(store, note, dirA, head, { remaining: 2 });
      expect(after.stale).toBe(true);
      const dirty = buildProjectSnapshot(store, projectID)!;
      expect(dirty.snapshot.source.dirty).toBe(true);
      expect((dirty.snapshot.health as { tests?: string }).tests).toBe("stale");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("01C mudança de critério após o teste limita a aprovação aos critérios atuais cobertos", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01c-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, head } = createClones(root);
      const projectID = projectIdentity(dirA).id;
      ensureProject(store, { id: projectID, directory: dirA });
      ensureSession(store, { sessionID: "ses_01c", projectID, directory: dirA });
      const plan = createPlan(store, { projectID, sessionID: "ses_01c", title: "Critério mutável", goal: "Validar critério atual", steps: [{ title: "Etapa", doneWhen: [{ id: "tests", kind: "test", description: "bun test", command: "bun test" }] }] });
      const step = plan.steps[0]!;
      startPlanStep(store, projectID, plan.id, "ses_01c");
      recordToolEvidence(store, { projectID, sessionID: "ses_01c", tool: "bash", status: "completed", input: { command: "bun test" }, output: { output: "pass" }, commitSha: head });
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(true);
      // Requisito muda depois da execução do teste.
      updatePlanStep(store, projectID, plan.id, step.id, { doneWhen: [{ id: "tests", kind: "test", description: "bun test com cobertura", command: "bun test --coverage" }] });
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(false);
      expect(() =>
        recordPlanResult(store, projectID, plan.id, step.id, { sessionID: "ses_01c", status: "completed", tests: { command: "bun test --coverage", passed: true } }),
      ).toThrow(/criterios_de_aceite_nao_atendidos:.*tests/);
      expect(getPlan(store, projectID, plan.id)?.steps[0]?.status).not.toBe("concluida");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("01D delegação: evidência do Builder na sessão filha vale para o coordenador; outra tentativa permanece independente", async () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01d-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, head } = createClones(root);
      const projectID = projectIdentity(dirA).id;
      ensureProject(store, { id: projectID, directory: dirA });
      ensureSession(store, { sessionID: "ses_coord", projectID, directory: dirA });
      ensureSession(store, { sessionID: "ses_builder", projectID, directory: dirA });
      const plan = createPlan(store, { projectID, sessionID: "ses_coord", title: "Delegação", goal: "Validar filho", steps: [{ title: "Etapa", doneWhen: [{ id: "tests", kind: "test", description: "bun test", command: "bun test" }] }] });
      const step = plan.steps[0]!;
      startPlanStep(store, projectID, plan.id, "ses_coord");
      recordToolEvidence(store, { projectID, sessionID: "ses_builder", tool: "bash", status: "completed", input: { command: "bun test" }, output: { output: "pass" }, commitSha: head });
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(true);
      // Falha a primeira tentativa e inicia outra: evidência antiga não deve servir para a nova tentativa.
      const failed = recordPlanResult(store, projectID, plan.id, step.id, { sessionID: "ses_coord", status: "failed", summary: "falha controlada" });
      expect(failed?.run?.failedAttemptsCurrentStep).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const attempt2 = startPlanStep(store, projectID, plan.id, "ses_coord", step.id);
      expect(attempt2.ok).toBe(true);
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(false);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("01E interrupção: execução em andamento não atende ao critério; somente conclusão com sucesso comprovado", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01e-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, head } = createClones(root);
      const projectID = projectIdentity(dirA).id;
      ensureProject(store, { id: projectID, directory: dirA });
      ensureSession(store, { sessionID: "ses_01e", projectID, directory: dirA });
      const plan = createPlan(store, { projectID, sessionID: "ses_01e", title: "Interrupção", goal: "Validar status", steps: [{ title: "Etapa", doneWhen: [{ id: "tests", kind: "test", description: "bun test", command: "bun test" }] }] });
      const step = plan.steps[0]!;
      startPlanStep(store, projectID, plan.id, "ses_01e");
      recordToolEvidence(store, { projectID, sessionID: "ses_01e", tool: "bash", status: "running", input: { command: "bun test" }, output: { output: "parcial" }, commitSha: head });
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(false);
      recordToolEvidence(store, { projectID, sessionID: "ses_01e", tool: "bash", status: "completed", input: { command: "bun test" }, output: { output: "pass" }, commitSha: head });
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(true);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("01F lease expirado: relatório atrasado da sessão antiga não avança a nova execução", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01f-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, head } = createClones(root);
      const projectID = projectIdentity(dirA).id;
      ensureProject(store, { id: projectID, directory: dirA });
      ensureSession(store, { sessionID: "ses_old", projectID, directory: dirA });
      ensureSession(store, { sessionID: "ses_new", projectID, directory: dirA });
      const plan = createPlan(store, { projectID, sessionID: "ses_old", title: "Lease expirado", goal: "Validar relatório atrasado", steps: [{ title: "Etapa", doneWhen: [{ id: "tests", kind: "test", description: "bun test", command: "bun test" }] }] });
      const step = plan.steps[0]!;
      startPlanStep(store, projectID, plan.id, "ses_old");
      recordToolEvidence(store, { projectID, sessionID: "ses_old", tool: "bash", status: "completed", input: { command: "bun test" }, output: { output: "pass" }, commitSha: head });
      // Lease expira e nova sessão retoma/inicia nova tentativa.
      store.run("UPDATE plan_runs SET lease_expires_at = ? WHERE plan_id = ?", [now() - 1000, plan.id]);
      const takeover = acquirePlanLease(store, projectID, plan.id, "ses_new");
      expect(takeover.ok).toBe(true);
      const restart = startPlanStep(store, projectID, plan.id, "ses_new", step.id);
      expect(restart.ok).toBe(true);
      // Relatório atrasado da sessão antiga não avança a execução atual.
      expect(() =>
        recordPlanResult(store, projectID, plan.id, step.id, { sessionID: "ses_old", status: "completed", summary: "atrasado", tests: { command: "bun test", passed: true } }),
      ).toThrow(/tentativa_pertence_a_outra_sessao|plano_em_uso_por_outra_sessao/);
      expect(getPlan(store, projectID, plan.id)?.steps[0]?.status).toBe("fazendo");
      expect(getPlan(store, projectID, plan.id)?.steps[0]?.result).toBeNull();
      const attempts = store.all<{ session_id: string; status: string }>("SELECT session_id, status FROM plan_step_attempts WHERE plan_id = ? AND step_id = ? ORDER BY started_at, rowid", [plan.id, step.id]);
      expect(attempts.length).toBeGreaterThanOrEqual(2);
      expect(attempts[0]?.session_id).toBe("ses_old");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("01G legado e snapshot: evidência sem workspace não valida e saúde do snapshot isola cópias", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-ws-01g-"));
    const config = baseConfig();
    const store = new Store(":memory:");
    try {
      const { dirA, dirB, remote, head } = createClones(root);
      const projectID = projectIdentity(dirA).id;
      ensureProject(store, { id: projectID, directory: dirA, remote });
      ensureSession(store, { sessionID: "ses_01g", projectID, directory: dirA });
      const plan = createPlan(store, { projectID, sessionID: "ses_01g", title: "Legado", goal: "Validar legado", steps: [{ title: "Etapa", doneWhen: [{ id: "tests", kind: "test", description: "bun test", command: "bun test" }] }] });
      const step = plan.steps[0]!;
      startPlanStep(store, projectID, plan.id, "ses_01g");
      // Evidência antiga sem workspace_id (migração): consultável no histórico, mas não valida atualmente.
      store.run(
        `INSERT INTO tool_evidence(id, project_id, session_id, tool, status, input_json, output_json, branch, commit_sha, created_at)
         VALUES(?, ?, ?, 'bash', 'completed', ?, '{}', '', ?, ?)`,
        ["evd_legacy", projectID, "ses_01g", JSON.stringify({ command: "bun test" }), head, now()],
      );
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(false);
      recordToolEvidence(store, { projectID, sessionID: "ses_01g", tool: "bash", status: "completed", input: { command: "bun test" }, output: { output: "pass" }, commitSha: head });
      expect(verifyStepAcceptance(store, projectID, step.id).ok).toBe(true);
      const snapA = buildProjectSnapshot(store, projectID)!;
      expect((snapA.snapshot.health as { tests?: string }).tests).toBe("passed");
      // Outra cópia do mesmo projectID não herda a saúde de testes da cópia A.
      ensureProject(store, { id: projectID, directory: dirB, remote });
      const snapB = buildProjectSnapshot(store, projectID)!;
      expect((snapB.snapshot.health as { tests?: string }).tests).toBe("unknown");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
