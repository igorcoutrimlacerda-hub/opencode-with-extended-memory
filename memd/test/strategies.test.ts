import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type SlotRow } from "../src/db.ts";
import { ensureProject, getSession } from "../src/core/projects.ts";
import { createPlan, recordPlanResult } from "../src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep } from "../src/core/orchestration.ts";
import { startTurn } from "../src/core/turn.ts";
import { inject } from "../src/core/inject.ts";
import {
  createStrategy,
  listStrategies,
  listStrategyTracking,
  recommendStrategies,
  retireStrategy,
  selectStrategyForStep,
  validateStrategy,
} from "../src/core/strategies.ts";
import { buildMetacognitionReport } from "../src/metacognition.ts";
import { now } from "../src/util.ts";

describe("estratégias de engenharia validadas por experiência", () => {
  test("promoção por evidência entre projetos, recomendação, injeção, atribuição e metacognição", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-strategies-"));
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.rag = { ...config.rag, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.llm = { ...config.llm, enabled: false };
      const projectA = ensureProject(store, { id: "prj_strat_a", directory: join(tmp, "a") });
      const projectB = ensureProject(store, { id: "prj_strat_b", directory: join(tmp, "b") });
      const projectC = ensureProject(store, { id: "prj_strat_c", directory: join(tmp, "c") });

      const globalBlocked = createStrategy(store, {
        projectID: projectA.id,
        scope: "global",
        title: "Estratégia global sem confirmação",
      });
      expect(globalBlocked.ok).toBe(false);
      if (!globalBlocked.ok) expect(globalBlocked.error).toBe("confirmacao_obrigatoria");

      const created = createStrategy(store, {
        projectID: projectA.id,
        role: "builder",
        scope: "agente",
        title: "Validar centavos com testes",
        description: "Sempre rodar node tests/run.js e conferir aritmética em centavos inteiros.",
        contextTags: ["carrinho", "centavos", "testes"],
      });
      expect(created.ok).toBe(true);
      const strategy = created.ok ? created.strategy : undefined;
      expect(strategy?.status).toBe("candidata");

      const applyViaPlanResult = (projectID: string, tag: string) => {
        const measuredPlan = createPlan(store, {
          projectID,
          sessionID: `ses_${tag}`,
          title: `Plano ${tag}`,
          goal: "Registrar resultado real medido",
          steps: [{ title: "Etapa", doneWhen: [{ id: "ok", kind: "manual", description: "ok" }] }],
        });
        const measuredStep = measuredPlan.steps[0]!;
        acquirePlanLease(store, projectID, measuredPlan.id, `ses_${tag}`);
        startPlanStep(store, projectID, measuredPlan.id, `ses_${tag}`);
        recordPlanResult(store, projectID, measuredPlan.id, measuredStep.id, {
          sessionID: `ses_${tag}`,
          status: "completed",
          summary: "resultado medido",
          manualConfirmations: ["ok"],
          appliedStrategyIDs: [strategy!.id],
          idempotencyKey: `res_${tag}`,
        });
        return store.get<{ status: string; helpful: number; distinct_projects: number; confidence: number }>(
          "SELECT status, helpful, distinct_projects, confidence FROM agent_strategies WHERE id = ?",
          [strategy!.id],
        )!;
      };
      const afterFirst = applyViaPlanResult(projectA.id, "strat_a");
      expect(afterFirst.status).toBe("candidata");
      expect(afterFirst.helpful).toBe(1);
      const afterSecond = applyViaPlanResult(projectB.id, "strat_b");
      expect(afterSecond.status).toBe("validada");
      expect(afterSecond.helpful).toBe(2);
      expect(afterSecond.distinct_projects).toBe(2);
      expect(afterSecond.confidence).toBeGreaterThan(0);

      // Cross-project visibility only for matching role; recommendation uses tags/query.
      expect(listStrategies(store, projectC.id, { role: "builder" }).some((s) => s.id === strategy!.id)).toBe(true);
      expect(listStrategies(store, projectC.id, { role: "planner" }).some((s) => s.id === strategy!.id)).toBe(false);
      const recs = recommendStrategies(store, projectC.id, { role: "builder", query: "carrinho centavos" });
      expect(recs[0]?.id).toBe(strategy!.id);
      expect(recs[0]?.reason).toContain("sucessos");

      // Global strategy requires explicit confirmation to validate.
      const global = createStrategy(store, {
        projectID: projectA.id,
        scope: "global",
        title: "Sempre registrar evidências de testes",
        confirm: true,
      });
      expect(global.ok).toBe(true);
      const globalID = global.ok ? global.strategy.id : "";
      const noConfirm = validateStrategy(store, globalID);
      expect(noConfirm.ok).toBe(false);
      if (!noConfirm.ok) expect(noConfirm.error).toBe("confirmacao_obrigatoria");
      const validated = validateStrategy(store, globalID, { confirm: true, reason: "regra geral aprovada" });
      expect(validated.ok && validated.strategy.status).toBe("validada");

      // Injection records strategy retrieval, and failed outcome attributes harmful evidence.
      const plan = createPlan(store, {
        projectID: projectC.id,
        sessionID: "ses_strat",
        title: "Plano estratégia",
        goal: "Validar injeção e atribuição de estratégia",
        steps: [{ title: "Etapa carrinho" }],
      });
      const step = plan.steps[0]!;
      acquirePlanLease(store, projectC.id, plan.id, "ses_strat");
      startPlanStep(store, projectC.id, plan.id, "ses_strat");
      startTurn(store, config, {
        project: { id: projectC.id, directory: projectC.directory },
        sessionID: "ses_strat",
        text: "carrinho centavos",
      });
      const session = getSession(store, "ses_strat")!;
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE session_id = ? ORDER BY ts DESC LIMIT 1", ["ses_strat"])!;
      const injection = inject(
        store,
        { project: projectC, session, slot, query: "carrinho centavos", agent: "builder", head: "" },
        config,
      );
      expect(injection.dynamic.text).toContain("Estratégias recomendadas");
      expect(injection.dynamic.text).toContain("Validar centavos com testes");
      expect(injection.dynamic.strategyIDs).toContain(strategy!.id);
      const usage = store.get<{ strategy_ids: string }>(
        "SELECT strategy_ids FROM retrieval_usage WHERE project_id = ? AND session_id = ? ORDER BY updated_at DESC LIMIT 1",
        [projectC.id, "ses_strat"],
      );
      expect(usage?.strategy_ids).toContain(strategy!.id);
      const recommendedTracking = listStrategyTracking(store, projectC.id, { strategyID: strategy!.id, stepID: step.id })[0];
      expect(recommendedTracking?.recommendedAt).toBeTruthy();
      expect(recommendedTracking?.selectedAt).toBeFalsy();
      expect(recommendedTracking?.appliedAt).toBeFalsy();

      // Recommendation alone MUST NOT receive outcome credit (4-state rule).
      recordPlanResult(store, projectC.id, plan.id, step.id, {
        sessionID: "ses_strat",
        status: "failed",
        summary: "falha sem declarar estratégia aplicada",
      });
      const afterRecommendedOnly = store.get<{ harmful: number; helpful: number }>(
        "SELECT harmful, helpful FROM agent_strategies WHERE id = ?",
        [strategy!.id],
      );
      expect(afterRecommendedOnly?.harmful).toBe(0);
      expect(
        store.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
          [strategy!.id, projectC.id],
        )?.n,
      ).toBe(0);

      // Explicit selection + explicit appliedStrategyIDs produces applied/verified credit.
      startPlanStep(store, projectC.id, plan.id, "ses_strat");
      const selected = selectStrategyForStep(store, {
        strategyID: strategy!.id,
        projectID: projectC.id,
        planID: plan.id,
        stepID: step.id,
        sessionID: "ses_strat",
      });
      expect(selected.ok).toBe(true);
      if (selected.ok) expect(selected.tracking.selectedAt).toBeTruthy();
      recordPlanResult(store, projectC.id, plan.id, step.id, {
        sessionID: "ses_strat",
        status: "failed",
        summary: "falha aplicando estratégia explicitamente",
        appliedStrategyIDs: [strategy!.id],
      });
      const afterApplied = store.get<{ harmful: number; helpful: number }>(
        "SELECT harmful, helpful FROM agent_strategies WHERE id = ?",
        [strategy!.id],
      );
      expect(afterApplied?.harmful).toBe(1);
      expect(afterApplied?.helpful).toBe(2);
      const tracking = listStrategyTracking(store, projectC.id, { strategyID: strategy!.id, stepID: step.id })[0];
      expect(tracking?.recommendedAt).toBeTruthy();
      expect(tracking?.selectedAt).toBeTruthy();
      expect(tracking?.appliedAt).toBeTruthy();
      expect(tracking?.verifiedAt).toBeTruthy();
      expect(tracking?.outcome).toBe("failed");
      const apps = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND outcome = 'failed'",
        [strategy!.id],
      );
      expect(apps?.n).toBeGreaterThanOrEqual(1);
      const outcomesWithStrategy = store.all<{ strategy_ids: string }>(
        "SELECT strategy_ids FROM memory_outcomes WHERE project_id = ? AND step_id = ?",
        [projectC.id, step.id],
      );
      expect(outcomesWithStrategy.some((row) => row.strategy_ids.includes(strategy!.id))).toBe(true);

      // One more failure makes the strategy weak in metacognition (harmful >= 2 && harmful >= helpful).
      startPlanStep(store, projectC.id, plan.id, "ses_strat");
      recordPlanResult(store, projectC.id, plan.id, step.id, {
        sessionID: "ses_strat",
        status: "failed",
        summary: "segunda falha aplicando estratégia",
        appliedStrategyIDs: [strategy!.id],
        idempotencyKey: "res_strat_fail2",
      });
      const report = buildMetacognitionReport(store, projectC.id, { days: 30, now: now() + 1000, config });
      const learning = report.signals.learning as {
        strategies: { total: number; validated: number; weakCandidates: string[] };
      };
      expect(learning.strategies.total).toBeGreaterThanOrEqual(2);
      expect(learning.strategies.validated).toBeGreaterThanOrEqual(2);
      expect(learning.strategies.weakCandidates).toContain(strategy!.id);
      expect(report.recommendations.map((r) => r.id)).toContain("revisar_estrategias");

      // Retire removes it from active listings but preserves history.
      const retired = retireStrategy(store, strategy!.id, { reason: "teste de aposentadoria" });
      expect(retired.ok).toBe(true);
      expect(listStrategies(store, projectC.id, { role: "builder" }).some((s) => s.id === strategy!.id)).toBe(false);
      void recordToolEvidence;
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
