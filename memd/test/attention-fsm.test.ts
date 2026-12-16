import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, updatePlanStep } from "../src/core/plans.ts";
import {
  exploreAttention,
  getAttentionState,
  listAttentionCandidates,
  listAttentionDecisions,
  listTaskSnapshots,
  observeAttention,
  reassessAttention,
  resumeAttention,
  selectAttention,
  suspendAttention,
} from "../src/core/attention.ts";

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "init\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);
}

function commitFile(dir: string, name: string, content = "change\n"): void {
  writeFileSync(join(dir, name), content);
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", `add ${name}`]);
}

function baseConfig(): Config {
  const config = defaultConfig();
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.llm = { ...config.llm, enabled: false };
  return config;
}

function setup(options: { projectID?: string; sessionID?: string; steps?: string[] } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-fsm-"));
  gitInit(tmp);
  const store = new Store(":memory:");
  const config = baseConfig();
  const project = ensureProject(store, { id: options.projectID ?? "prj_fsm", directory: tmp });
  const sessionID = options.sessionID ?? "ses_fsm";
  const agent = "software-engineer";
  const session = { projectID: project.id, sessionID, agent };
  const plan = createPlan(store, {
    projectID: project.id,
    sessionID,
    title: "Plano FSM",
    goal: "Validar máquina de estados do AFM",
    steps: (options.steps ?? ["Etapa A", "Etapa B"]).map((title) => ({ title })),
  });
  const work = (index: number) => `step:${plan.id}:${plan.steps[index]!.id}`;
  return { tmp, store, config, project, plan, session, work };
}

describe("AFM — máquina de estados formal", () => {
  test("observe: de qualquer estado alcançável vai para OBSERVE e registra decision", () => {
    const reachable: Array<{ state: string; drive: (ctx: ReturnType<typeof setup>) => void }> = [
      { state: "OBSERVE", drive: () => {} },
      { state: "FOCUS", drive: (ctx) => { selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) }); } },
      {
        state: "SUSPEND",
        drive: (ctx) => {
          selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
          suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
        },
      },
      {
        state: "REASSESS",
        drive: (ctx) => {
          selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
          reassessAttention(ctx.store, ctx.config, ctx.session);
          reassessAttention(ctx.store, ctx.config, ctx.session);
        },
      },
      { state: "EXPLORE", drive: (ctx) => { exploreAttention(ctx.store, ctx.config, ctx.session); } },
    ];

    for (const entry of reachable) {
      const ctx = setup({ projectID: `prj_fsm_obs_${entry.state}`, sessionID: `ses_obs_${entry.state}` });
      try {
        entry.drive(ctx);
        const before = getAttentionState(ctx.store, ctx.config, ctx.session);
        expect(before.state.state).toBe(entry.state as never);

        const observed = observeAttention(ctx.store, ctx.config, ctx.session);
        expect(observed.state.state).toBe("OBSERVE");
        const observeDecision = listAttentionDecisions(ctx.store, ctx.project.id).find((d) => d.action === "observe");
        expect(observeDecision).toBeDefined();
        expect(observeDecision!.fromState).toBe(entry.state);
        expect(observeDecision!.toState).toBe("OBSERVE");
      } finally {
        ctx.store.close?.();
      }
    }
  });

  test("select: sem candidatos, workID inexistente/fora da janela e candidato válido", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-fsm-sel-"));
    gitInit(tmp);
    const store = new Store(":memory:");
    try {
      const config = baseConfig();
      const project = ensureProject(store, { id: "prj_fsm_sel", directory: tmp });
      const session = { projectID: project.id, sessionID: "ses_sel", agent: "software-engineer" };

      const none = selectAttention(store, config, session);
      expect(none.ok).toBe(false);
      if (!none.ok) expect(none.error).toBe("nenhum_candidato");
      expect(getAttentionState(store, config, session).state.state).toBe("OBSERVE");
      expect(listAttentionDecisions(store, project.id).length).toBe(0);

      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: session.sessionID,
        title: "Seleção",
        goal: "Candidatos",
        steps: [{ title: "Etapa A" }, { title: "Etapa B" }, { title: "Etapa C" }],
      });

      const missing = selectAttention(store, config, { ...session, workID: `step:${plan.id}:nao_existe` });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.error).toBe("trabalho_inexistente_ou_fora_da_janela");

      // Fora da janela: candidateWindow=1 exclui os demais candidatos.
      const narrowed = { ...config, attention: { ...config.attention, candidateWindow: 1 } };
      const windowCandidates = listAttentionCandidates(store, narrowed, session);
      expect(windowCandidates.length).toBe(1);
      const excluded = plan.steps.find((step) => `step:${plan.id}:${step.id}` !== windowCandidates[0]!.workID)!;
      const outside = selectAttention(store, narrowed, { ...session, workID: `step:${plan.id}:${excluded.id}` });
      expect(outside.ok).toBe(false);
      if (!outside.ok) expect(outside.error).toBe("trabalho_inexistente_ou_fora_da_janela");
      expect(getAttentionState(store, narrowed, session).state.state).toBe("OBSERVE");
      expect(listAttentionDecisions(store, project.id).length).toBe(0);

      const validWorkID = `step:${plan.id}:${plan.steps[0]!.id}`;
      const selected = selectAttention(store, config, { ...session, workID: validWorkID });
      expect(selected.ok).toBe(true);
      if (!selected.ok) throw new Error("select válido falhou");
      expect(selected.state.state).toBe("FOCUS");
      expect(selected.state.activeWorkID).toBe(validWorkID);
      expect(selected.switched).toBe(false);

      const decisions = listAttentionDecisions(store, project.id);
      expect(decisions.length).toBe(1);
      expect(decisions[0]!.fromState).toBe("OBSERVE");
      expect(decisions[0]!.toState).toBe("FOCUS");
      expect(decisions[0]!.action).toBe("select");
      expect(decisions[0]!.toWorkID).toBe(validWorkID);
    } finally {
      store.close?.();
    }
  });

  test("troca de foco: histerese mantém ativo, force exige checkpoint e grava snapshot do antigo", () => {
    const ctx = setup({ projectID: "prj_fsm_switch", sessionID: "ses_switch" });
    const { store, config, session, work } = ctx;
    try {
      const first = selectAttention(store, config, { ...session, workID: work(0) });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("select inicial falhou");
      expect(first.state.activeWorkID).toBe(work(0));

      // Candidato que não supera a histerese mantém o foco ativo (sem troca).
      const hysteresis = selectAttention(store, config, { ...session, workID: work(1) });
      expect(hysteresis.ok).toBe(true);
      if (!hysteresis.ok) throw new Error("select com histerese falhou");
      expect(hysteresis.switched).toBe(false);
      expect(hysteresis.candidate.workID).toBe(work(0));
      expect(getAttentionState(store, config, session).state.activeWorkID).toBe(work(0));

      // force:true ignora histerese, mas troca exige checkpoint.
      const blocked = selectAttention(store, config, { ...session, workID: work(1), force: true });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error).toBe("checkpoint_obrigatorio");
      expect(getAttentionState(store, config, session).state.activeWorkID).toBe(work(0));
      expect(listTaskSnapshots(store, ctx.project.id, { status: "suspenso" }).length).toBe(0);

      const checkpoint = "tentativa 1 falhou; revisar carregamento";
      const switched = selectAttention(store, config, { ...session, workID: work(1), force: true, checkpoint });
      expect(switched.ok).toBe(true);
      if (!switched.ok) throw new Error("switch falhou");
      expect(switched.switched).toBe(true);
      expect(switched.candidate.workID).toBe(work(1));
      expect(switched.state.state).toBe("FOCUS");
      expect(switched.state.activeWorkID).toBe(work(1));

      const suspended = listTaskSnapshots(store, ctx.project.id, { status: "suspenso" });
      expect(suspended.length).toBe(1);
      expect(suspended[0]!.workID).toBe(work(0));
      expect(suspended[0]!.pauseReason).toBe("troca de foco");

      const plan = store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id]);
      expect(plan?.checkpoint).toBe(checkpoint);

      const switchDecision = listAttentionDecisions(store, ctx.project.id).find((d) => d.action === "switch");
      expect(switchDecision).toBeDefined();
      expect(switchDecision!.fromState).toBe("FOCUS");
      expect(switchDecision!.toState).toBe("FOCUS");
      expect(switchDecision!.fromWorkID).toBe(work(0));
      expect(switchDecision!.toWorkID).toBe(work(1));
    } finally {
      store.close?.();
    }
  });

  test("suspend: sem trabalho, sem checkpoint, sucesso com snapshot/checkpoint e limite de suspensas", () => {
    const ctx = setup({ projectID: "prj_fsm_suspend", sessionID: "ses_suspend", steps: ["Etapa A", "Etapa B", "Etapa C"] });
    const { store, config, session, work } = ctx;
    try {
      const noWork = suspendAttention(store, config, { ...session, checkpoint: "ck" });
      expect(noWork.ok).toBe(false);
      if (!noWork.ok) expect(noWork.error).toBe("nenhum_trabalho_ativo");

      selectAttention(store, config, { ...session, workID: work(0) });
      const noCheckpoint = suspendAttention(store, config, { ...session, reason: "teste" });
      expect(noCheckpoint.ok).toBe(false);
      if (!noCheckpoint.ok) expect(noCheckpoint.error).toBe("checkpoint_obrigatorio");
      expect(getAttentionState(store, config, session).state.state).toBe("FOCUS");
      expect(getAttentionState(store, config, session).state.activeWorkID).toBe(work(0));

      const checkpoint = "checkpoint antes de suspender";
      const ok = suspendAttention(store, config, {
        ...session,
        checkpoint,
        reason: "priorizar outra etapa",
        resumeWhen: ["correção concluída"],
        nextAction: "retomar teste",
      });
      expect(ok.ok).toBe(true);
      if (!ok.ok) throw new Error("suspend falhou");
      expect(ok.state.state).toBe("SUSPEND");
      expect(ok.state.activeWorkID).toBeNull();
      expect(ok.snapshot.status).toBe("suspenso");
      expect(ok.snapshot.workID).toBe(work(0));
      expect(ok.snapshot.pauseReason).toBe("priorizar outra etapa");
      expect(ok.snapshot.resumeWhen).toEqual(["correção concluída"]);
      expect(store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint).toBe(checkpoint);

      const suspendDecision = listAttentionDecisions(store, ctx.project.id).find((d) => d.action === "suspend");
      expect(suspendDecision).toBeDefined();
      expect(suspendDecision!.fromState).toBe("FOCUS");
      expect(suspendDecision!.toState).toBe("SUSPEND");
      expect(suspendDecision!.fromWorkID).toBe(work(0));

      // Limite de suspensas: maxSuspendedPerAgent=1.
      const limitedConfig = { ...config, attention: { ...config.attention, maxSuspendedPerAgent: 1 } };
      const selectedB = selectAttention(store, limitedConfig, { ...session, workID: work(1) });
      expect(selectedB.ok).toBe(true);
      const overLimit = suspendAttention(store, limitedConfig, { ...session, checkpoint: "outro ck", reason: "exceder" });
      expect(overLimit.ok).toBe(false);
      if (!overLimit.ok) expect(overLimit.error).toBe("limite_tarefas_suspensas");
      const stateAfter = getAttentionState(store, limitedConfig, session).state;
      expect(stateAfter.state).toBe("FOCUS");
      expect(stateAfter.activeWorkID).toBe(work(1));
      expect(listTaskSnapshots(store, ctx.project.id, { status: "suspenso" }).length).toBe(1);
    } finally {
      store.close?.();
    }
  });

  test("reassess: fora de FOCUS, estagnação em 2 ciclos, progresso verificado e alternativa acima da histerese", () => {
    const ctx = setup({ projectID: "prj_fsm_reassess", sessionID: "ses_reassess" });
    const { store, config, session, work } = ctx;
    try {
      // Fora de FOCUS (OBSERVE) → estado_invalido_para_reavaliar.
      const invalid = reassessAttention(store, config, session);
      expect(invalid.ok).toBe(false);
      if (!invalid.ok) expect(invalid.error).toBe("estado_invalido_para_reavaliar");

      // Em FOCUS, sem progresso por 2 ciclos → REASSESS/reconsider.
      selectAttention(store, config, { ...session, workID: work(0) });
      const r1 = reassessAttention(store, config, session);
      expect(r1.ok).toBe(true);
      if (!r1.ok) throw new Error("reassess 1 falhou");
      expect(r1.decision).toBe("continue");
      expect(r1.state.state).toBe("FOCUS");

      const r2 = reassessAttention(store, config, session);
      expect(r2.ok).toBe(true);
      if (!r2.ok) throw new Error("reassess 2 falhou");
      expect(r2.decision).toBe("reconsider");
      expect(r2.state.state).toBe("REASSESS");

      const decisions = listAttentionDecisions(store, ctx.project.id);
      const reconsiderDecision = decisions.find((d) => d.action === "reconsider");
      const continueDecision = decisions.find((d) => d.action === "continue");
      expect(reconsiderDecision).toBeDefined();
      expect(reconsiderDecision!.fromState).toBe("FOCUS");
      expect(reconsiderDecision!.toState).toBe("REASSESS");
      expect(continueDecision).toBeDefined();
      expect(continueDecision!.fromState).toBe("FOCUS");
      expect(continueDecision!.toState).toBe("FOCUS");

      // Em REASSESS, reassess volta a falhar por estado inválido.
      const fromReassess = reassessAttention(store, config, session);
      expect(fromReassess.ok).toBe(false);
      if (!fromReassess.ok) expect(fromReassess.error).toBe("estado_invalido_para_reavaliar");
    } finally {
      store.close?.();
    }

    // Progresso verificado → FOCUS/continue.
    const tmp = mkdtempSync(join(tmpdir(), "memoria-afm-fsm-progress-"));
    gitInit(tmp);
    const store2 = new Store(":memory:");
    try {
      const config = baseConfig();
      const project = ensureProject(store2, { id: "prj_fsm_progress", directory: tmp });
      const session = { projectID: project.id, sessionID: "ses_progress", agent: "software-engineer" };
      const plan = createPlan(store2, {
        projectID: project.id,
        sessionID: session.sessionID,
        title: "Progresso",
        goal: "Validar progresso verificado",
        steps: [
          {
            title: "Criar saída",
            acceptance: "out.txt existe",
            doneWhen: [{ id: "out", kind: "file_exists", description: "out.txt existe", path: "out.txt" }],
          },
        ],
      });
      const workID = `step:${plan.id}:${plan.steps[0]!.id}`;
      selectAttention(store2, config, { ...session, workID });
      writeFileSync(join(tmp, "out.txt"), "ok\n");
      const reassessed = reassessAttention(store2, config, session);
      expect(reassessed.ok).toBe(true);
      if (!reassessed.ok) throw new Error("reassess com progresso falhou");
      expect(reassessed.progressDelta).toBeGreaterThan(0.9);
      expect(reassessed.decision).toBe("continue");
      expect(reassessed.state.state).toBe("FOCUS");
      expect(reassessed.state.reassessWithoutProgress).toBe(0);
      const continueDecision = listAttentionDecisions(store2, project.id).find((d) => d.action === "continue");
      expect(continueDecision).toBeDefined();
      expect(continueDecision!.fromState).toBe("FOCUS");
      expect(continueDecision!.toState).toBe("FOCUS");
    } finally {
      store2.close?.();
    }

    // Alternativa supera o foco por >= hysteresis → reconsider/switchSuggested.
    const tmpSwitch = mkdtempSync(join(tmpdir(), "memoria-afm-fsm-alt-"));
    gitInit(tmpSwitch);
    const store3 = new Store(":memory:");
    try {
      const config = baseConfig();
      config.attention = { ...config.attention, hysteresis: 5, weights: { ...config.attention.weights, unblock: 10 } };
      const project = ensureProject(store3, { id: "prj_fsm_alt", directory: tmpSwitch });
      const session = { projectID: project.id, sessionID: "ses_alt", agent: "software-engineer" };
      const plan = createPlan(store3, {
        projectID: project.id,
        sessionID: session.sessionID,
        title: "Alternativa",
        goal: "Validar sugestão de troca",
        steps: [
          { title: "Etapa ativa" },
          { title: "Alternativa" },
          { title: "Dependente 1" },
          { title: "Dependente 2" },
          { title: "Dependente 3" },
        ],
      });
      const [activeStep, altStep, d1, d2, d3] = plan.steps;
      for (const dep of [d1!, d2!, d3!]) {
        updatePlanStep(store3, project.id, plan.id, dep.id, { dependsOn: [altStep!.id] });
      }
      const activeWorkID = `step:${plan.id}:${activeStep!.id}`;
      const altWorkID = `step:${plan.id}:${altStep!.id}`;
      const selected = selectAttention(store3, config, { ...session, workID: activeWorkID });
      expect(selected.ok).toBe(true);
      if (!selected.ok) throw new Error("select ativo falhou");
      const reassessed = reassessAttention(store3, config, session);
      expect(reassessed.ok).toBe(true);
      if (!reassessed.ok) throw new Error("reassess alternativa falhou");
      expect(reassessed.decision).toBe("reconsider");
      expect(reassessed.state.state).toBe("REASSESS");
      expect(reassessed.switchSuggested?.workID).toBe(altWorkID);
      const reconsiderDecision = listAttentionDecisions(store3, project.id).find((d) => d.action === "reconsider");
      expect(reconsiderDecision).toBeDefined();
      expect(reconsiderDecision!.fromState).toBe("FOCUS");
      expect(reconsiderDecision!.toState).toBe("REASSESS");
      expect(reconsiderDecision!.meta).toMatchObject({ switchSuggested: true });
    } finally {
      store3.close?.();
    }
  });

  test("resume: retoma snapshot suspenso, detecta stale por commit e falha sem snapshot", () => {
    const ctx = setup({ projectID: "prj_fsm_resume", sessionID: "ses_resume" });
    const { tmp, store, config, session, work } = ctx;
    try {
      selectAttention(store, config, { ...session, workID: work(0) });

      const none = resumeAttention(store, config, session);
      expect(none.ok).toBe(false);
      if (!none.ok) expect(none.error).toBe("nenhuma_tarefa_suspensa");

      suspendAttention(store, config, { ...session, checkpoint: "ck 1", reason: "pausa" });
      const resumedFresh = resumeAttention(store, config, session);
      expect(resumedFresh.ok).toBe(true);
      if (!resumedFresh.ok) throw new Error("resume falhou");
      expect(resumedFresh.state.state).toBe("FOCUS");
      expect(resumedFresh.state.activeWorkID).toBe(work(0));
      expect(resumedFresh.snapshot.workID).toBe(work(0));
      expect(resumedFresh.stale).toBe(false);
      expect(listTaskSnapshots(store, ctx.project.id, { status: "suspenso" }).length).toBe(0);

      let resumeDecisions = listAttentionDecisions(store, ctx.project.id).filter((d) => d.action === "resume");
      expect(resumeDecisions.length).toBe(1);
      expect(resumeDecisions[0]!.fromState).toBe("SUSPEND");
      expect(resumeDecisions[0]!.toState).toBe("FOCUS");

      // Novo suspend na mesma work e commit alterado → stale:true.
      suspendAttention(store, config, { ...session, checkpoint: "ck 2", reason: "pausa 2" });
      commitFile(tmp, "changed.txt");
      const resumedStale = resumeAttention(store, config, session);
      expect(resumedStale.ok).toBe(true);
      if (!resumedStale.ok) throw new Error("resume stale falhou");
      expect(resumedStale.state.state).toBe("FOCUS");
      expect(resumedStale.stale).toBe(true);

      resumeDecisions = listAttentionDecisions(store, ctx.project.id).filter((d) => d.action === "resume");
      expect(resumeDecisions.length).toBe(2);
      expect(resumeDecisions.some((d) => (d.meta as { stale?: boolean }).stale === true)).toBe(true);

      const noMore = resumeAttention(store, config, session);
      expect(noMore.ok).toBe(false);
      if (!noMore.ok) expect(noMore.error).toBe("nenhuma_tarefa_suspensa");
    } finally {
      store.close?.();
    }
  });

  test("explore: incrementa orçamento até o limite, excede com erro e select zera o contador", () => {
    const ctx = setup({ projectID: "prj_fsm_explore", sessionID: "ses_explore" });
    const { store, config, session, work } = ctx;
    try {
      const limited = { ...config, attention: { ...config.attention, explorationBudget: 2 } };

      const e1 = exploreAttention(store, limited, session);
      expect(e1.ok).toBe(true);
      if (!e1.ok) throw new Error("explore 1 falhou");
      expect(e1.state.state).toBe("EXPLORE");
      expect(e1.explorationCount).toBe(1);
      expect(e1.budget).toBe(2);

      const e2 = exploreAttention(store, limited, session);
      expect(e2.ok).toBe(true);
      if (!e2.ok) throw new Error("explore 2 falhou");
      expect(e2.explorationCount).toBe(2);

      const exceeded = exploreAttention(store, limited, session);
      expect(exceeded.ok).toBe(false);
      if (!exceeded.ok) expect(exceeded.error).toBe("orcamento_exploracao_excedido");
      const afterExceeded = getAttentionState(store, limited, session).state;
      expect(afterExceeded.state).toBe("EXPLORE");
      expect(afterExceeded.explorationCount).toBe(2);

      // select zera exploration_count.
      const selected = selectAttention(store, limited, { ...session, workID: work(0) });
      expect(selected.ok).toBe(true);
      if (!selected.ok) throw new Error("select falhou");
      expect(selected.state.state).toBe("FOCUS");
      expect(selected.state.explorationCount).toBe(0);

      const decisions = listAttentionDecisions(store, ctx.project.id);
      expect(decisions.filter((d) => d.action === "explore").length).toBe(2);
    } finally {
      store.close?.();
    }
  });

  test("invariantes: transições não alteram agent_roles/config e decisions auditam from/to/action", () => {
    const ctx = setup({ projectID: "prj_fsm_invariants", sessionID: "ses_invariants" });
    const { store, config, session, work } = ctx;
    try {
      const projectBefore = store.get<Record<string, unknown>>("SELECT * FROM projects WHERE id = ?", [ctx.project.id])!;
      const configBefore = JSON.stringify(config);

      expect(selectAttention(store, config, { ...session, workID: work(0) }).ok).toBe(true);
      expect(observeAttention(store, config, session).state.state).toBe("OBSERVE");
      // relaxa o foco para testar reassess em FOCUS.
      expect(selectAttention(store, config, { ...session, workID: work(1), force: true, checkpoint: "ck" }).ok).toBe(true);
      expect(reassessAttention(store, config, session).ok).toBe(true);
      expect(suspendAttention(store, config, { ...session, checkpoint: "ck suspend", reason: "pausa" }).ok).toBe(true);
      const resumed = resumeAttention(store, config, session);
      expect(resumed.ok).toBe(true);

      const projectAfter = store.get<Record<string, unknown>>("SELECT * FROM projects WHERE id = ?", [ctx.project.id])!;
      expect(projectAfter.agent_roles).toBe(projectBefore.agent_roles);
      expect(projectAfter).toEqual(projectBefore);
      expect(JSON.stringify(config)).toBe(configBefore);

      const raw = store.all<{ from_state: string; to_state: string; action: string }>(
        "SELECT from_state, to_state, action FROM attention_decisions WHERE project_id = ? ORDER BY created_at, rowid",
        [ctx.project.id],
      );
      expect(raw.length).toBeGreaterThanOrEqual(5);
      for (const row of raw) {
        expect(row.from_state.length).toBeGreaterThan(0);
        expect(row.to_state.length).toBeGreaterThan(0);
        expect(row.action.length).toBeGreaterThan(0);
      }
      const actions = raw.map((row) => row.action);
      expect(actions).toContain("select");
      expect(actions).toContain("observe");
      expect(actions).toContain("switch");
      expect(actions).toContain("suspend");
      expect(actions).toContain("resume");
    } finally {
      store.close?.();
    }
  });
});
