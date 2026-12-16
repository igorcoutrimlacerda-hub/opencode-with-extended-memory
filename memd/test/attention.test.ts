import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, updatePlanStep } from "../src/core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../src/core/orchestration.ts";
import { upsertTask } from "../src/core/tasks.ts";
import { startTurn } from "../src/core/turn.ts";
import { getSession } from "../src/core/projects.ts";
import { inject } from "../src/core/inject.ts";
import {
  ackAttentionSignal,
  exploreAttention,
  getAttentionCalibration,
  getAttentionState,
  listAttentionSignals,
  scanAttentionSignals,
  listAttentionCandidates,
  listAttentionDecisions,
  listTaskSnapshots,
  observeAttention,
  reassessAttention,
  resumeAttention,
  selectAttention,
  suspendAttention,
} from "../src/core/attention.ts";
import { buildProjectSnapshot, renderSnapshotCompact, renderSnapshotMarkdown } from "../src/snapshot.ts";
import { getAttentionRLState, predictAttentionRL, updateAttentionRL } from "../src/core/attention-rl.ts";
import { buildMetacognitionReport, renderMetacognitionText } from "../src/metacognition.ts";

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "init\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);
}

describe("Attention & Focus Manager (AFM)", () => {
  test("candidatos, janela, histerese, suspensão com checkpoint, retomada stale e exploração", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-"));
    gitInit(tmp);
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      const project = ensureProject(store, { id: "prj_afm", directory: tmp });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_afm",
        title: "Aplicativo musical",
        goal: "Priorizar correção de perda de arquivos e reprodução",
        steps: [
          { title: "Corrigir perda de arquivos", files: ["src/files.ts"] },
          { title: "Ajustar botão de pausa" },
          { title: "Implementar reprodução de áudio", files: ["src/a.ts", "src/b.ts", "src/c.ts"] },
          { title: "Atualizar documentação" },
          { title: "Corrigir erro no banco", files: ["src/db.ts"] },
          { title: "Melhorar interface", files: ["src/ui.ts"] },
          { title: "Refatorar motor de áudio", files: ["src/e.ts"] },
        ],
      });
      // Dependencies: step 1 unblocks 3 other steps, making "desbloqueio" visible.
      const s0 = plan.steps[0]!;
      for (const index of [4, 6]) {
        updatePlanStep(store, project.id, plan.id, plan.steps[index]!.id, {
          dependsOn: [s0.id],
        });
      }
      for (let i = 0; i < 8; i++) {
        upsertTask(store, project.id, { title: `Tarefa aberta ${i}`, detail: "pendência" });
      }

      const candidates = listAttentionCandidates(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
      });
      expect(candidates.length).toBe(6);
      expect(candidates[0]!.workID).toBe(`step:${plan.id}:${s0.id}`);
      expect(candidates[0]!.critical).toBe(true);
      expect(candidates[0]!.reason).toContain("desbloqueia");
      expect(candidates.some((c) => c.quick)).toBe(true);
      expect(candidates.every((c) => c.score > 0)).toBe(true);
      const alt = candidates.find((c) => c.workID !== candidates[0]!.workID)!;
      expect(alt).toBeDefined();

      const observed = observeAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
      });
      expect(observed.state.state).toBe("OBSERVE");

      const first = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("select falhou");
      expect(first.state.state).toBe("FOCUS");
      expect(first.candidate.workID).toBe(`step:${plan.id}:${s0.id}`);

      // Hysteresis: a slightly better candidate does not steal focus.
      const second = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        workID: alt.workID,
      });
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.switched).toBe(false);
        expect(second.candidate.workID).toBe(`step:${plan.id}:${s0.id}`);
      }

      // Forced switch requires a checkpoint.
      const noCheckpoint = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        workID: alt.workID,
        force: true,
      });
      expect(noCheckpoint.ok).toBe(false);
      if (!noCheckpoint.ok) expect(noCheckpoint.error).toBe("checkpoint_obrigatorio");

      // Start an attempt so we can prove suspension does not reset attempt limits.
      acquirePlanLease(store, project.id, plan.id, "ses_afm");
      startPlanStep(store, project.id, plan.id, "ses_afm");
      const attemptsBefore = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?", [s0.id])?.n ?? 0;
      expect(attemptsBefore).toBeGreaterThan(0);

      const switched = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        workID: alt.workID,
        force: true,
        checkpoint: "tentativa 1 falhou; próximo passo revisar carregamento",
      });
      expect(switched.ok).toBe(true);
      if (switched.ok) {
        expect(switched.switched).toBe(true);
        expect(switched.candidate.workID).toBe(alt.workID);
      }
      const suspended = listTaskSnapshots(store, project.id, { status: "suspenso" });
      expect(suspended.length).toBe(1);
      expect(suspended[0]!.workID).toBe(`step:${plan.id}:${s0.id}`);
      expect(suspended[0]!.attempts.length).toBeGreaterThan(0);
      const attemptsAfter = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?", [s0.id])?.n ?? 0;
      expect(attemptsAfter).toBe(attemptsBefore);

      // Suspend requires checkpoint.
      const suspendNoCheckpoint = suspendAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        reason: "teste",
      });
      expect(suspendNoCheckpoint.ok).toBe(false);
      if (!suspendNoCheckpoint.ok) expect(suspendNoCheckpoint.error).toBe("checkpoint_obrigatorio");

      const suspendOk = suspendAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        checkpoint: "checkpoint antes de suspender",
        reason: "corrigir perda de arquivos",
        resumeWhen: ["correção crítica concluída"],
        nextAction: "testar novo tamanho de buffer",
      });
      expect(suspendOk.ok).toBe(true);
      if (!suspendOk.ok) throw new Error("suspend falhou");
      expect(suspendOk.state.state).toBe("SUSPEND");
      expect(suspendOk.snapshot.status).toBe("suspenso");
      expect(suspendOk.snapshot.pauseReason).toBe("corrigir perda de arquivos");
      expect(suspendOk.snapshot.resumeWhen).toEqual(["correção crítica concluída"]);

      // Resume detects a stale snapshot when the commit changed during suspension.
      writeFileSync(join(tmp, "changed.txt"), "change\n");
      execFileSync("git", ["-C", tmp, "add", "."]);
      execFileSync("git", ["-C", tmp, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "change"]);
      const resumed = resumeAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
      });
      expect(resumed.ok).toBe(true);
      if (resumed.ok) {
        expect(resumed.state.state).toBe("FOCUS");
        expect(resumed.snapshot.workID).toBe(alt.workID);
        expect(resumed.stale).toBe(true);
      }
      const remainingSuspended = listTaskSnapshots(store, project.id, { status: "suspenso" });
      expect(remainingSuspended.length).toBe(1);
      expect(remainingSuspended[0]!.workID).toBe(`step:${plan.id}:${s0.id}`);
      expect(remainingSuspended[0]!.pauseReason).toBe("troca de foco");

      // Volta ao foco principal (top candidato) antes de testar reavaliação sem progresso:
      // o foco alternativo produziria switchSuggested por haver alternativa crítica superior.
      const backToMain = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        workID: `step:${plan.id}:${s0.id}`,
        force: true,
        checkpoint: "retomando foco principal",
      });
      expect(backToMain.ok).toBe(true);

      // Reassess: two consecutive evaluations without verified progress trigger reconsideration.
      const r1 = reassessAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
      expect(r1.ok).toBe(true);
      if (r1.ok) expect(r1.decision).toBe("continue");
      const r2 = reassessAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.decision).toBe("reconsider");
        expect(r2.state.state).toBe("REASSESS");
      }

      // Exploration budget is enforced deterministically.
      for (let i = 0; i < 3; i++) {
        const explored = exploreAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
        expect(explored.ok).toBe(true);
      }
      const exceeded = exploreAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
      expect(exceeded.ok).toBe(false);
      if (!exceeded.ok) expect(exceeded.error).toBe("orcamento_exploracao_excedido");

      const decisions = listAttentionDecisions(store, project.id);
      expect(decisions.length).toBeGreaterThanOrEqual(7);
      expect(decisions.some((d) => d.action === "suspend")).toBe(true);
      expect(decisions.some((d) => d.action === "resume")).toBe(true);
      expect(decisions.some((d) => d.action === "explore")).toBe(true);
    } finally {
      store.close?.();
    }
  });

  test("progresso é medido por critérios doneWhen verificados e injeção inclui foco compacto", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-progress-"));
    gitInit(tmp);
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      const project = ensureProject(store, { id: "prj_afm_prog", directory: tmp });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_afm_prog",
        title: "Progresso verificável",
        goal: "Medir progresso por doneWhen",
        steps: [
          {
            title: "Criar arquivo de saída",
            acceptance: "arquivo existe",
            doneWhen: [{ id: "out", kind: "file_exists", description: "arquivo de saída existe", path: "out.txt" }],
          },
        ],
      });
      acquirePlanLease(store, project.id, plan.id, "ses_afm_prog");
      startPlanStep(store, project.id, plan.id, "ses_afm_prog");
      const selected = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm_prog",
        agent: "software-engineer",
      });
      expect(selected.ok).toBe(true);
      if (!selected.ok) throw new Error("select falhou");
      expect(selected.candidate.factors.progress).toBe(0);

      const before = reassessAttention(store, config, { projectID: project.id, sessionID: "ses_afm_prog", agent: "software-engineer" });
      expect(before.ok).toBe(true);
      if (before.ok) expect(before.progressDelta).toBe(0);

      writeFileSync(join(tmp, "out.txt"), "ok\n");
      const after = reassessAttention(store, config, { projectID: project.id, sessionID: "ses_afm_prog", agent: "software-engineer" });
      expect(after.ok).toBe(true);
      if (after.ok) {
        expect(after.progressDelta).toBeGreaterThan(0.9);
        expect(after.decision).toBe("continue");
        expect(after.state.reassessWithoutProgress).toBe(0);
      }

      // Injection includes the compact focus block once attention state exists.
      startTurn(store, config, {
        project: { id: project.id, directory: project.directory },
        sessionID: "ses_afm_prog",
        text: "continuar implementação",
      });
      const session = getSession(store, "ses_afm_prog")!;
      const slot = store.get<{ id: string }>("SELECT id FROM slots WHERE session_id = ? ORDER BY ts DESC LIMIT 1", ["ses_afm_prog"])!;
      const injection = inject(store, {
        project,
        session,
        slot: slot as never,
        query: "continuar implementação",
        agent: "software-engineer",
        head: "",
      }, config);
      expect(injection.dynamic.text).toContain("Atenção e foco");
      expect(injection.dynamic.text).toContain("progresso=100%");
    } finally {
      store.close?.();
    }
  });

  test("atenção periférica: sinais determinísticos, dedup/resolução, snapshot e metacognição", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-periph-"));
    gitInit(tmp);
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: true, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      const project = ensureProject(store, { id: "prj_afm_periph", directory: tmp });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_afm_periph",
        title: "Projeto com foco observado",
        goal: "Monitorar atenção periférica",
        steps: [
          {
            title: "Implementar interface",
            acceptance: "interface pronta",
            files: ["src/ui.ts"],
          },
        ],
      });
      const step = plan.steps[0]!;
      acquirePlanLease(store, project.id, plan.id, "ses_afm_periph");
      startPlanStep(store, project.id, plan.id, "ses_afm_periph");
      const selected = selectAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm_periph",
        agent: "software-engineer",
      });
      expect(selected.ok).toBe(true);

      // Blocked active step produces a high-signal and auto-resolves when unblocked.
      updatePlanStep(store, project.id, plan.id, step.id, { status: "bloqueada" });
      const blockedScan = scanAttentionSignals(store, config, project.id);
      expect(blockedScan.created).toBeGreaterThanOrEqual(1);
      const blockedSignal = listAttentionSignals(store, project.id, { status: "pendente", kind: "blocked_work" })[0];
      expect(blockedSignal?.severity).toBe("high");
      expect(blockedSignal?.workID).toBe(`step:${plan.id}:${step.id}`);
      // Dedup: a second scan without changes does not create duplicates.
      const repeatScan = scanAttentionSignals(store, config, project.id);
      expect(repeatScan.created).toBe(0);
      updatePlanStep(store, project.id, plan.id, step.id, { status: "fazendo" });
      const resolvedScan = scanAttentionSignals(store, config, project.id);
      expect(resolvedScan.resolved).toBeGreaterThanOrEqual(1);
      expect(listAttentionSignals(store, project.id, { status: "pendente", kind: "blocked_work" }).length).toBe(0);

      // Critical open task outside the current focus creates a signal and can be acknowledged.
      const criticalTask = upsertTask(store, project.id, { title: "Corrigir perda de dados", detail: "crítico" });
      const criticalScan = scanAttentionSignals(store, config, project.id);
      expect(criticalScan.created).toBeGreaterThanOrEqual(1);
      const criticalSignal = listAttentionSignals(store, project.id, { status: "pendente", kind: "critical_task" })[0];
      expect(criticalSignal?.workID).toBe(`task:${criticalTask.id}`);
      const ack = ackAttentionSignal(store, { projectID: project.id, id: criticalSignal!.id });
      expect(ack.ok).toBe(true);
      if (ack.ok) expect(ack.acknowledged).toBe(1);
      expect(listAttentionSignals(store, project.id, { status: "pendente", kind: "critical_task" }).length).toBe(0);

      // Suspending then committing makes the Task Snapshot stale; scan emits a signal.
      const suspended = suspendAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm_periph",
        agent: "software-engineer",
        checkpoint: "checkpoint de suspensão",
        reason: "priorizar correção crítica",
      });
      expect(suspended.ok).toBe(true);
      writeFileSync(join(tmp, "change.txt"), "new commit\n");
      execFileSync("git", ["-C", tmp, "add", "."]);
      execFileSync("git", ["-C", tmp, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "change"]);
      const staleScan = scanAttentionSignals(store, config, project.id);
      expect(staleScan.created).toBeGreaterThanOrEqual(1);
      expect(listAttentionSignals(store, project.id, { status: "pendente", kind: "stale_snapshot" }).length).toBe(1);

      // Another still-open critical task keeps a high pending signal for metacognition.
      upsertTask(store, project.id, { title: "Corrigir perda de arquivos", detail: "crítico" });
      scanAttentionSignals(store, config, project.id);

      // Project Snapshot includes the focus section (structured and rendered).
      const built = buildProjectSnapshot(store, project.id);
      expect(built).toBeDefined();
      const snapshot = built!.snapshot;
      const focus = snapshot.focus as {
        states: Array<{ agent: string; state: string }>;
        suspended: Array<{ workID: string; pauseReason: string }>;
        signals: Array<{ kind: string; severity: string }>;
      };
      expect(focus.states.some((item) => item.agent === "software-engineer" && item.state === "SUSPEND")).toBe(true);
      expect(focus.suspended.some((item) => item.workID === `step:${plan.id}:${step.id}`)).toBe(true);
      expect(focus.signals.some((item) => item.severity === "high")).toBe(true);
      expect(renderSnapshotMarkdown(snapshot)).toContain("## Foco e atenção");
      const compact = renderSnapshotCompact(snapshot, "software-engineer", 400);
      expect(compact).toContain("Foco:");
      expect(compact).toContain("Sinais:");

      // Metacognition aggregates attention decisions/signals and recommends review.
      const report = buildMetacognitionReport(store, project.id, { config });
      const attention = report.signals.attention as {
        decisions: { total: number; suspendCount: number };
        taskSnapshots: { suspenso: number };
        pendingSignals: { total: number; high: number };
      };
      expect(attention.decisions.suspendCount).toBeGreaterThanOrEqual(1);
      expect(attention.taskSnapshots.suspenso).toBeGreaterThanOrEqual(1);
      expect(attention.pendingSignals.high).toBeGreaterThanOrEqual(1);
      expect(report.recommendations.some((rec) => rec.id === "revisar_sinais_atencao")).toBe(true);
      const text = renderMetacognitionText(report, 600);
      expect(text).toContain("Atenção:");
    } finally {
      store.close?.();
    }
  });

  test("calibração determinística a partir de attention_decisions sugere ajustes sem alterar config", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-calib-"));
    gitInit(tmp);
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      const project = ensureProject(store, { id: "prj_afm_calib", directory: tmp });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_calib",
        title: "Calibração AFM",
        goal: "Coletar histórico de trocas produtivas e improdutivas",
        steps: [
          {
            title: "Etapa A",
            acceptance: "a.txt existe",
            doneWhen: [{ id: "a", kind: "file_exists", description: "a.txt existe", path: "a.txt" }],
          },
          {
            title: "Etapa B",
            acceptance: "b.txt existe",
            doneWhen: [{ id: "b", kind: "file_exists", description: "b.txt existe", path: "b.txt" }],
          },
        ],
      });
      const stepA = plan.steps[0]!;
      const stepB = plan.steps[1]!;
      const workA = `step:${plan.id}:${stepA.id}`;
      const workB = `step:${plan.id}:${stepB.id}`;
      const session = { projectID: project.id, sessionID: "ses_calib", agent: "software-engineer" };

      selectAttention(store, config, { ...session, workID: workA });
      // Switch 1 (A -> B): no progress before the next switch.
      selectAttention(store, config, { ...session, workID: workB, force: true, checkpoint: "troca 1" });
      reassessAttention(store, config, session);
      reassessAttention(store, config, session);
      // Switch 2 (B -> A): no progress before the next switch.
      selectAttention(store, config, { ...session, workID: workA, force: true, checkpoint: "troca 2" });
      reassessAttention(store, config, session);
      // Switch 3 (A -> B): followed by verified progress.
      selectAttention(store, config, { ...session, workID: workB, force: true, checkpoint: "troca 3" });
      writeFileSync(join(tmp, "b.txt"), "ok\n");
      const progress = reassessAttention(store, config, session);
      expect(progress.ok && progress.decision).toBe("continue");

      const before = { hysteresis: config.attention.hysteresis, switchCost: config.attention.weights.switchCost };
      const report = getAttentionCalibration(store, config, { projectID: project.id, minSamples: 2 });
      expect(report.applied).toBe(false);
      expect(report.metrics.switchSamples).toBe(3);
      expect(report.metrics.switchSuccesses).toBe(1);
      expect(report.metrics.focusSuccessRate).toBeLessThan(0.5);
      expect(report.suggestions.some((item) => item.parameter === "hysteresis" && item.suggested > item.current)).toBe(true);
      expect(report.suggestions.some((item) => item.parameter === "weights.switchCost" && item.suggested < item.current)).toBe(true);
      expect(report.suggestedPatch.hysteresis).toBeGreaterThan(before.hysteresis);
      // Config remains untouched (advisory only).
      expect(config.attention.hysteresis).toBe(before.hysteresis);
      expect(config.attention.weights.switchCost).toBe(before.switchCost);

      // Metacognition exposes calibration and recommends review (advisory).
      const meta = buildMetacognitionReport(store, project.id, { config });
      const attention = meta.signals.attention as { calibration?: { applied: boolean; suggestions: unknown[] } };
      expect(attention.calibration?.applied).toBe(false);
      expect(attention.calibration?.suggestions.length).toBeGreaterThanOrEqual(1);
      expect(meta.recommendations.some((rec) => rec.id === "calibrar_atencao")).toBe(true);
    } finally {
      store.close?.();
    }
  });

  test("fator neural entra como fator com peso no score do AFM e respeita fallback/desativação", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-neural-"));
    gitInit(tmp);
    const modelPath = join(tmp, "attention-nn.json");
    writeFileSync(
      modelPath,
      JSON.stringify({
        version: 1,
        features: ["importance", "urgency", "impact", "unblock", "effort", "progress", "confidence", "wait", "switchCost", "learning"],
        mean: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        std: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
        hiddenActivation: "tanh",
        outputActivation: "sigmoid",
        layers: [
          { weights: [[2, 0, 0, 0, 0, 0, 0, 0, 0, 0]], bias: [0] },
          { weights: [[3]], bias: [-1.5] },
        ],
      }),
    );
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      const project = ensureProject(store, { id: "prj_afm_neural", directory: tmp });
      createPlan(store, {
        projectID: project.id,
        sessionID: "ses_neural",
        title: "Plano neural",
        goal: "Testar fator neural com peso",
        steps: [
          { title: "Corrigir perda de dados", files: ["src/a.ts"] },
          { title: "Implementar interface", files: ["src/ui.ts"] },
        ],
      });
      const baseConfig = defaultConfig();
      baseConfig.snapshot = { ...baseConfig.snapshot, enabled: false, includeInInject: false };
      baseConfig.rag = { ...baseConfig.rag, enabled: false };
      baseConfig.map = { ...baseConfig.map, enabled: false, autoRefresh: false };
      baseConfig.llm = { ...baseConfig.llm, enabled: false };
      baseConfig.attention = { ...baseConfig.attention, weights: { ...baseConfig.attention.weights, neural: 0 } };
      const baseCandidates = listAttentionCandidates(store, baseConfig, {
        projectID: project.id,
        sessionID: "ses_neural",
        agent: "software-engineer",
      });
      expect(baseCandidates.length).toBeGreaterThan(0);
      expect(baseCandidates.every((c) => c.factors.neural === 0)).toBe(true);

      const shadowConfig = { ...baseConfig, attention: { ...baseConfig.attention, neural: { ...baseConfig.attention.neural, enabled: true, modelPath, shadow: true }, weights: { ...baseConfig.attention.weights, neural: 1.5 } } };
      const shadowCandidates = listAttentionCandidates(store, shadowConfig, {
        projectID: project.id,
        sessionID: "ses_neural",
        agent: "software-engineer",
      });
      expect(shadowCandidates.some((c) => c.factors.neural > 0)).toBe(true);
      for (const candidate of shadowCandidates) {
        const base = baseCandidates.find((item) => item.workID === candidate.workID)!;
        expect(candidate.score).toBeCloseTo(base.score, 5);
      }
      const neuralConfig = { ...baseConfig, attention: { ...baseConfig.attention, neural: { ...baseConfig.attention.neural, enabled: true, modelPath, shadow: false }, weights: { ...baseConfig.attention.weights, neural: 1.5 } } };
      const neuralCandidates = listAttentionCandidates(store, neuralConfig, {
        projectID: project.id,
        sessionID: "ses_neural",
        agent: "software-engineer",
      });
      for (const candidate of neuralCandidates) {
        expect(candidate.factors.neural).toBeGreaterThanOrEqual(0);
        expect(candidate.factors.neural).toBeLessThanOrEqual(1);
        const base = baseCandidates.find((item) => item.workID === candidate.workID)!;
        const expectedDelta = 1.5 * candidate.factors.neural * 100;
        expect(candidate.score - base.score).toBeCloseTo(expectedDelta, 1);
      }
      // Modelo ausente → fallback silencioso para fator 0.
      const missingConfig = { ...neuralConfig, attention: { ...neuralConfig.attention, neural: { ...neuralConfig.attention.neural, enabled: true, modelPath: join(tmp, "missing.json"), shadow: false } } };
      const fallbackCandidates = listAttentionCandidates(store, missingConfig, {
        projectID: project.id,
        sessionID: "ses_neural",
        agent: "software-engineer",
      });
      expect(fallbackCandidates.every((c) => c.factors.neural === 0)).toBe(true);
    } finally {
      store.close?.();
    }
  });

  test("reassess sugere troca quando alternativa supera a histerese mesmo com progresso verificado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-switch-"));
    gitInit(tmp);
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      config.attention = {
        ...config.attention,
        hysteresis: 5,
        weights: { ...config.attention.weights, unblock: 10 },
      };
      const project = ensureProject(store, { id: "prj_afm_switch", directory: tmp });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_switch",
        title: "Plano de troca produtiva",
        goal: "Validar sugestão de troca com progresso verificado",
        steps: [
          {
            title: "Tarefa ativa",
            acceptance: "ativo.txt existe",
            doneWhen: [{ id: "active", kind: "file_exists", description: "ativo.txt existe", path: "ativo.txt" }],
          },
          { title: "Tarefa alternativa", files: ["src/alt.ts"] },
          { title: "Dependente 1", files: ["src/d1.ts"] },
          { title: "Dependente 2", files: ["src/d2.ts"] },
          { title: "Dependente 3", files: ["src/d3.ts"] },
        ],
      });
      const [activeStep, altStep] = plan.steps;
      updatePlanStep(store, project.id, plan.id, plan.steps[2]!.id, { dependsOn: [altStep!.id] });
      updatePlanStep(store, project.id, plan.id, plan.steps[3]!.id, { dependsOn: [altStep!.id] });
      updatePlanStep(store, project.id, plan.id, plan.steps[4]!.id, { dependsOn: [altStep!.id] });
      const session = { projectID: project.id, sessionID: "ses_switch", agent: "software-engineer" };
      const selected = selectAttention(store, config, { ...session, workID: `step:${plan.id}:${activeStep!.id}` });
      expect(selected.ok).toBe(true);
      writeFileSync(join(tmp, "ativo.txt"), "ok\n");
      const reassessed = reassessAttention(store, config, session);
      expect(reassessed.ok).toBe(true);
      if (!reassessed.ok) throw new Error("reassess falhou");
      expect(reassessed.progressDelta).toBeGreaterThan(0.9);
      expect(reassessed.decision).toBe("reconsider");
      expect(reassessed.state.state).toBe("REASSESS");
      expect(reassessed.switchSuggested?.workID).toBe(`step:${plan.id}:${altStep!.id}`);
    } finally {
      store.close?.();
    }
  });

  test("RL por projeto: adaptador neural aprende com recompensa verificada, é limitado e isolado por projeto", () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.attention = { ...config.attention, neural: { ...config.attention.neural, rl: { enabled: true, learningRate: 0.2, maxAbsWeight: 0.5, maxAdjustment: 0.25 } } };
      const factors = { importance: 0.8, urgency: 0.9, impact: 0.7, unblock: 0.6, effort: 0.2, progress: 0.5, confidence: 0.7, wait: 0.3, switchCost: 0.1, learning: 0.4 };
      expect(predictAttentionRL(store, config, "prj_rl_a", factors)).toBe(0);
      updateAttentionRL(store, config, "prj_rl_a", { factors, reward: 1 });
      updateAttentionRL(store, config, "prj_rl_a", { factors, reward: 1 });
      const stateA = getAttentionRLState(store, "prj_rl_a");
      expect(stateA.updates).toBe(2);
      expect(stateA.weights.some((w) => Math.abs(w) > 0)).toBe(true);
      expect(stateA.weights.every((w) => Math.abs(w) <= 0.5)).toBe(true);
      expect(Math.abs(predictAttentionRL(store, config, "prj_rl_a", factors))).toBeLessThanOrEqual(0.25);
      expect(predictAttentionRL(store, config, "prj_rl_b", factors)).toBe(0);
      const disabled = { ...config, attention: { ...config.attention, neural: { ...config.attention.neural, rl: { ...config.attention.neural.rl, enabled: false } } } };
      expect(updateAttentionRL(store, disabled, "prj_rl_b", { factors, reward: 1 })).toBeUndefined();
      expect(predictAttentionRL(store, disabled, "prj_rl_a", factors)).toBe(0);
    } finally { store.close?.(); }
  });
});
