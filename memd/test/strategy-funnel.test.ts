import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, recordPlanResult } from "../src/core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../src/core/orchestration.ts";
import {
  createStrategy,
  listStrategyTracking,
  recordStrategyRecommendations,
  selectStrategyForStep,
  validateStrategy,
} from "../src/core/strategies.ts";

function strategySnapshot(store: Store, projectID: string): Record<string, unknown> {
  return {
    strategies: store.all(
      "SELECT id, helpful, harmful, neutral, status, distinct_projects, confidence, last_used_at FROM agent_strategies ORDER BY id",
    ),
    applications: store.all(
      "SELECT id, strategy_id, plan_id, step_id, outcome, evidence FROM strategy_applications WHERE project_id = ? ORDER BY rowid",
      [projectID],
    ),
    outcomes: store.all(
      "SELECT id, outcome, strategy_ids, dedupe_key FROM memory_outcomes WHERE project_id = ? ORDER BY rowid",
      [projectID],
    ),
    tracking: store.all(
      "SELECT strategy_id, plan_id, step_id, recommended_at, selected_at, applied_at, verified_at, outcome, evidence FROM strategy_tracking WHERE project_id = ? ORDER BY strategy_id, step_id",
      [projectID],
    ),
  };
}

describe("P1-05C — funil de crédito de estratégias (4 estados) e idempotência", () => {
  test("recomendação não credita; só a estratégia aplicada recebe crédito; replay idêntico não duplica", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-strategy-funnel-"));
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_funnel", directory: tmp });

      const createdA = createStrategy(store, {
        projectID: project.id,
        role: "builder",
        scope: "agente",
        title: "Estratégia A aplicada",
        description: "Rodar testes antes de concluir a etapa.",
        contextTags: ["funil", "testes"],
      });
      const createdB = createStrategy(store, {
        projectID: project.id,
        role: "builder",
        scope: "agente",
        title: "Estratégia B apenas recomendada",
        description: "Alternativa recomendada que não será aplicada.",
        contextTags: ["funil", "testes"],
      });
      expect(createdA.ok && createdB.ok).toBe(true);
      const strategyA = createdA.ok ? createdA.strategy.id : "";
      const strategyB = createdB.ok ? createdB.strategy.id : "";
      expect(validateStrategy(store, strategyA).ok).toBe(true);
      expect(validateStrategy(store, strategyB).ok).toBe(true);

      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_funnel",
        title: "Plano funil de estratégias",
        goal: "Validar crédito apenas para estratégia efetivamente aplicada",
        steps: [
          {
            title: "Etapa funil",
            acceptance: "confirmação manual registrada",
            doneWhen: [{ id: "manual1", kind: "manual", description: "revisão manual aprovada" }],
          },
        ],
      });
      const step = plan.steps[0]!;
      expect(acquirePlanLease(store, project.id, plan.id, "ses_funnel").ok).toBe(true);

      // Ambas são recomendadas para a etapa; somente A é selecionada.
      recordStrategyRecommendations(store, {
        projectID: project.id,
        sessionID: "ses_funnel",
        planID: plan.id,
        stepID: step.id,
        strategyIDs: [strategyA, strategyB],
      });
      const selected = selectStrategyForStep(store, {
        strategyID: strategyA,
        projectID: project.id,
        planID: plan.id,
        stepID: step.id,
        sessionID: "ses_funnel",
      });
      expect(selected.ok).toBe(true);
      if (selected.ok) expect(selected.tracking.selectedAt).toBeTruthy();

      const beforeResultA = listStrategyTracking(store, project.id, { strategyID: strategyA, stepID: step.id })[0];
      const beforeResultB = listStrategyTracking(store, project.id, { strategyID: strategyB, stepID: step.id })[0];
      expect(beforeResultA?.recommendedAt).toBeTruthy();
      expect(beforeResultA?.selectedAt).toBeTruthy();
      expect(beforeResultA?.appliedAt).toBeFalsy();
      expect(beforeResultB?.recommendedAt).toBeTruthy();
      expect(beforeResultB?.selectedAt).toBeFalsy();

      expect(startPlanStep(store, project.id, plan.id, "ses_funnel").ok).toBe(true);
      const input = {
        sessionID: "ses_funnel",
        status: "completed" as const,
        summary: "etapa concluída aplicando apenas A",
        manualConfirmations: ["manual1"],
        appliedStrategyIDs: [strategyA],
        idempotencyKey: "res_funnel_1",
      };
      const first = recordPlanResult(store, project.id, plan.id, step.id, input);
      expect(first?.idempotent).toBeUndefined();

      const rowA = store.get<{ helpful: number; harmful: number; neutral: number }>(
        "SELECT helpful, harmful, neutral FROM agent_strategies WHERE id = ?",
        [strategyA],
      );
      const rowB = store.get<{ helpful: number; harmful: number; neutral: number }>(
        "SELECT helpful, harmful, neutral FROM agent_strategies WHERE id = ?",
        [strategyB],
      );
      // A recebeu crédito (completed → helpful); B (recomendada, não aplicada) não recebeu nada.
      expect(rowA).toEqual({ helpful: 1, harmful: 0, neutral: 0 });
      expect(rowB).toEqual({ helpful: 0, harmful: 0, neutral: 0 });

      const appsA = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
        [strategyA, project.id],
      );
      const appsB = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
        [strategyB, project.id],
      );
      expect(appsA?.n).toBe(1);
      expect(appsB?.n).toBe(0);

      const trackingA = listStrategyTracking(store, project.id, { strategyID: strategyA, stepID: step.id })[0];
      const trackingB = listStrategyTracking(store, project.id, { strategyID: strategyB, stepID: step.id })[0];
      expect(trackingA?.recommendedAt).toBeTruthy();
      expect(trackingA?.selectedAt).toBeTruthy();
      expect(trackingA?.appliedAt).toBeTruthy();
      expect(trackingA?.verifiedAt).toBeTruthy();
      expect(trackingA?.outcome).toBe("completed");
      expect(trackingB?.recommendedAt).toBeTruthy();
      expect(trackingB?.selectedAt).toBeFalsy();
      expect(trackingB?.appliedAt).toBeFalsy();
      expect(trackingB?.verifiedAt).toBeFalsy();

      const outcomes = store.all<{ strategy_ids: string }>(
        "SELECT strategy_ids FROM memory_outcomes WHERE project_id = ? AND step_id = ?",
        [project.id, step.id],
      );
      expect(outcomes).toHaveLength(1);
      expect(JSON.parse(outcomes[0]!.strategy_ids)).toEqual([strategyA]);

      // Reenvio idêntico com a mesma chave: curto-circuita e não duplica contadores, aplicações, outcomes nem tracking.
      const beforeReplay = strategySnapshot(store, project.id);
      const replay = recordPlanResult(store, project.id, plan.id, step.id, { ...input });
      expect(replay?.idempotent).toBe(true);
      expect(strategySnapshot(store, project.id)).toEqual(beforeReplay);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
