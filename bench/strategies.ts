/**
 * Benchmark determinístico da camada de estratégias validadas por experiência.
 * Mede promoção por evidência multi-projeto, isolamento por papel, recomendação por contexto,
 * injeção/atribuição automática, metacognição, aposentadoria e calibração de thresholds.
 * Uso: bun bench/strategies.ts [--json]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../memd/src/config.ts";
import { Store, type SlotRow } from "../memd/src/db.ts";
import { ensureProject, getSession } from "../memd/src/core/projects.ts";
import { createPlan, recordPlanResult } from "../memd/src/core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../memd/src/core/orchestration.ts";
import { startTurn } from "../memd/src/core/turn.ts";
import { inject } from "../memd/src/core/inject.ts";
import {
  applyStrategyOutcome,
  createStrategy,
  listStrategies,
  listStrategyTracking,
  recommendStrategies,
  retireStrategy,
  selectStrategyForStep,
  validateStrategy,
} from "../memd/src/core/strategies.ts";
import { buildMetacognitionReport } from "../memd/src/metacognition.ts";
import { estimateTokens, now } from "../memd/src/util.ts";

interface Gate {
  name: string;
  value: number;
  threshold: number;
  op: ">=" | "<=" | "==";
  passed: boolean;
}
function gate(name: string, value: number, threshold: number, op: Gate["op"] = ">="): Gate {
  const passed = op === ">=" ? value >= threshold : op === "<=" ? value <= threshold : value === threshold;
  return { name, value, threshold, op, passed };
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

interface CalibrationResult {
  rule: string;
  precision: number;
  recall: number;
  f1: number;
  validated: number;
}

function calibrateThresholds(): CalibrationResult[] {
  const rand = seededRandom(42);
  const strategies: Array<{ good: boolean; helpful: number; harmful: number; projects: number }> = [];
  for (let i = 0; i < 60; i++) {
    const good = i % 2 === 0;
    const p = good ? 0.8 : 0.3;
    const trials = 8;
    let helpful = 0;
    let harmful = 0;
    for (let t = 0; t < trials; t++) {
      if (rand() < p) helpful++;
      else harmful++;
    }
    strategies.push({ good, helpful, harmful, projects: 2 });
  }
  const rules: Array<{ name: string; validate: (item: (typeof strategies)[number]) => boolean }> = [
    { name: "atual(h>=2,h>f,proj>=2)", validate: (s) => s.helpful >= 2 && s.helpful > s.harmful && s.projects >= 2 },
    { name: "h>=3,f<=1,proj>=2", validate: (s) => s.helpful >= 3 && s.harmful <= 1 && s.projects >= 2 },
    {
      name: "h>=2,sucesso>=0.6,proj>=2",
      validate: (s) => s.helpful >= 2 && s.helpful / Math.max(1, s.helpful + s.harmful) >= 0.6 && s.projects >= 2,
    },
  ];
  return rules.map((rule) => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let validated = 0;
    for (const item of strategies) {
      const pass = rule.validate(item);
      if (pass) validated++;
      if (pass && item.good) tp++;
      else if (pass && !item.good) fp++;
      else if (!pass && item.good) fn++;
    }
    const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    return {
      rule: rule.name,
      precision: Number(precision.toFixed(3)),
      recall: Number(recall.toFixed(3)),
      f1: Number(f1.toFixed(3)),
      validated,
    };
  });
}

async function main(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "memoria-strategies-bench-"));
  const store = new Store(":memory:");
  try {
    const config = defaultConfig();
    config.llm = { ...config.llm, enabled: false };
    config.git = { ...config.git, enabled: false };
    config.rag = { ...config.rag, enabled: false };
    config.map = { ...config.map, enabled: false, autoRefresh: false };
    config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
    config.embeddings = { ...config.embeddings, mode: "off" };
    config.agents = { ...config.agents, strategiesTokens: 140 };

    const projects = Array.from({ length: 5 }, (_, index) =>
      ensureProject(store, { id: `prj_strat_bench_${index + 1}`, directory: join(home, `p${index + 1}`) }),
    );
    const target = projects[4]!;

    const good = createStrategy(store, {
      projectID: projects[0]!.id,
      role: "builder",
      scope: "agente",
      title: "Validar centavos com testes",
      description: "Sempre rodar testes e conferir aritmética em centavos inteiros.",
      contextTags: ["carrinho", "centavos", "testes"],
    });
    const bad = createStrategy(store, {
      projectID: projects[0]!.id,
      role: "builder",
      scope: "agente",
      title: "Usar ponto flutuante para dinheiro",
      description: "Calcular preços com parseFloat e toFixed.",
      contextTags: ["carrinho", "centavos", "preco"],
    });
    const planner = createStrategy(store, {
      projectID: projects[1]!.id,
      role: "planner",
      scope: "agente",
      title: "Definir contrato antes de implementar",
      description: "Registrar API, entradas e saídas em decisão antes de codar.",
      contextTags: ["arquitetura", "contrato", "planejamento"],
    });
    if (!good.ok || !bad.ok || !planner.ok) throw new Error("falha ao criar estratégias do benchmark");
    const goodID = good.strategy.id;
    const badID = bad.strategy.id;
    const plannerID = planner.strategy.id;

    let benchRun = 0;
    const applyMeasured = (strategyID: string, projectID: string, outcome: "completed" | "failed" | "blocked") => {
      const sessionID = `ses_bench_strat_${++benchRun}`;
      const plan = createPlan(store, {
        projectID,
        sessionID,
        title: "Bench medido",
        goal: "Execução medida para benchmark de estratégias",
        steps: [{ title: "Etapa" }],
      });
      const step = plan.steps[0]!;
      acquirePlanLease(store, projectID, plan.id, sessionID);
      startPlanStep(store, projectID, plan.id, sessionID);
      return applyStrategyOutcome(store, {
        strategyID,
        projectID,
        planID: plan.id,
        stepID: step.id,
        outcome,
        measured: true,
      });
    };

    // Good strategy: 4 successes + 1 failure across 5 projects -> auto-validated.
    for (let i = 0; i < 5; i++) {
      applyMeasured(goodID, projects[i]!.id, i < 4 ? "completed" : "failed");
    }
    // Bad strategy: 1 success + 3 failures across 2 projects -> stays candidata and becomes weak.
    applyMeasured(badID, projects[0]!.id, "completed");
    applyMeasured(badID, projects[0]!.id, "failed");
    applyMeasured(badID, projects[1]!.id, "failed");
    applyMeasured(badID, projects[1]!.id, "failed");
    // Planner strategy: 2 successes across 2 projects -> validated, must not leak to builder.
    applyMeasured(plannerID, projects[1]!.id, "completed");
    applyMeasured(plannerID, projects[2]!.id, "completed");

    const goodRow = store.get<{ status: string; helpful: number; harmful: number; distinct_projects: number; confidence: number }>(
      "SELECT status, helpful, harmful, distinct_projects, confidence FROM agent_strategies WHERE id = ?",
      [goodID],
    )!;
    const badRow = store.get<{ status: string; helpful: number; harmful: number }>(
      "SELECT status, helpful, harmful FROM agent_strategies WHERE id = ?",
      [badID],
    )!;
    const plannerRow = store.get<{ status: string }>("SELECT status FROM agent_strategies WHERE id = ?", [plannerID])!;
    const autoValidated = goodRow.status === "validada" && goodRow.helpful === 4 && goodRow.harmful === 1 && goodRow.distinct_projects === 5 && goodRow.confidence > 0 ? 1 : 0;
    const weakNotValidated = badRow.status === "candidata" && badRow.harmful === 3 && badRow.helpful === 1 ? 1 : 0;
    const plannerValidated = plannerRow.status === "validada" ? 1 : 0;

    const recBuilder = recommendStrategies(store, target.id, { role: "builder", query: "carrinho centavos" });
    const recPlanner = recommendStrategies(store, target.id, { role: "planner", query: "arquitetura contrato" });
    const recommendationPrecision =
      recBuilder.length > 0 && recBuilder[0]!.id === goodID && !recBuilder.some((r) => r.id === badID || r.id === plannerID) ? 1 : 0;
    const roleIsolation = recPlanner.length > 0 && recPlanner[0]!.id === plannerID && !recPlanner.some((r) => r.id === goodID) ? 1 : 0;

    // Global creation/validation requires explicit confirmation.
    const globalBlocked = createStrategy(store, { projectID: projects[0]!.id, scope: "global", title: "Global sem confirmação" });
    const globalCreated = createStrategy(store, {
      projectID: projects[0]!.id,
      scope: "global",
      title: "Sempre registrar evidência de teste",
      confirm: true,
    });
    const globalNeedsConfirm =
      !globalBlocked.ok && globalCreated.ok && !validateStrategy(store, globalCreated.strategy.id).ok &&
      validateStrategy(store, globalCreated.strategy.id, { confirm: true }).ok
        ? 1
        : 0;

    // Injection and automatic attribution on a target project plan step.
    const plan = createPlan(store, {
      projectID: target.id,
      sessionID: "ses_strat_bench",
      title: "Carrinho",
      goal: "Validar estratégia injetada",
      steps: [{ title: "Implementar carrinho" }],
    });
    const step = plan.steps[0]!;
    acquirePlanLease(store, target.id, plan.id, "ses_strat_bench");
    startPlanStep(store, target.id, plan.id, "ses_strat_bench");
    startTurn(store, config, {
      project: { id: target.id, directory: target.directory },
      sessionID: "ses_strat_bench",
      text: "carrinho centavos",
    });
    const session = getSession(store, "ses_strat_bench")!;
    const slot = store.get<SlotRow>("SELECT * FROM slots WHERE session_id = ? ORDER BY ts DESC LIMIT 1", ["ses_strat_bench"])!;
    const injection = inject(
      store,
      { project: target, session, slot, query: "centavos carrinho", agent: "builder", head: "" },
      config,
    );
    const injectionOK =
      injection.dynamic.text.includes("Estratégias recomendadas") &&
      injection.dynamic.text.includes("Validar centavos com testes") &&
      !injection.dynamic.text.includes("Usar ponto flutuante") &&
      !injection.dynamic.text.includes("Definir contrato antes de implementar") &&
      injection.dynamic.strategyIDs.includes(goodID)
        ? 1
        : 0;
    const usage = store.get<{ strategy_ids: string }>(
      "SELECT strategy_ids FROM retrieval_usage WHERE project_id = ? AND session_id = ? ORDER BY updated_at DESC LIMIT 1",
      [target.id, "ses_strat_bench"],
    );
    const usageRecorded = usage?.strategy_ids.includes(goodID) ? 1 : 0;

    const beforeGood = store.get<{ harmful: number }>("SELECT harmful FROM agent_strategies WHERE id = ?", [goodID])!;
    const applicationsBefore = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
      [goodID, target.id],
    )?.n ?? 0;
    // Recommended only: result must NOT credit the strategy.
    recordPlanResult(store, target.id, plan.id, step.id, {
      sessionID: "ses_strat_bench",
      status: "failed",
      summary: "falha sem estratégia declarada aplicada",
    });
    const afterRecommendedOnly = store.get<{ harmful: number }>("SELECT harmful FROM agent_strategies WHERE id = ?", [goodID])!;
    const applicationsAfterRecommended = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
      [goodID, target.id],
    )?.n ?? 0;
    const recommendedOnlyNoCredit =
      afterRecommendedOnly.harmful === beforeGood.harmful && applicationsAfterRecommended === applicationsBefore ? 1 : 0;
    // Explicit select + appliedStrategyIDs: applied and verified credit.
    startPlanStep(store, target.id, plan.id, "ses_strat_bench");
    selectStrategyForStep(store, {
      strategyID: goodID,
      projectID: target.id,
      planID: plan.id,
      stepID: step.id,
      sessionID: "ses_strat_bench",
    });
    recordPlanResult(store, target.id, plan.id, step.id, {
      sessionID: "ses_strat_bench",
      status: "failed",
      summary: "falha de teste usando estratégia aplicada",
      appliedStrategyIDs: [goodID],
    });
    const afterGood = store.get<{ harmful: number }>("SELECT harmful FROM agent_strategies WHERE id = ?", [goodID])!;
    const applications = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ? AND outcome = 'failed'",
      [goodID, target.id],
    )?.n ?? 0;
    const trackingRow = listStrategyTracking(store, target.id, { strategyID: goodID, stepID: step.id })[0];
    const trackingOK =
      trackingRow?.recommendedAt && trackingRow.selectedAt && trackingRow.appliedAt && trackingRow.verifiedAt ? 1 : 0;
    const attributionOK = afterGood.harmful === beforeGood.harmful + 1 && applications >= 1 && trackingOK ? 1 : 0;

    // Metacognition exposes validated/weak strategies and recommendation.
    const report = buildMetacognitionReport(store, target.id, { days: 30, now: now() + 1000, config });
    const learning = report.signals.learning as {
      strategies: { total: number; validated: number; weakCandidates: string[] };
    };
    const metaOK =
      learning.strategies.validated >= 2 &&
      learning.strategies.weakCandidates.includes(badID) &&
      report.recommendations.some((rec) => rec.id === "revisar_estrategias")
        ? 1
        : 0;

    const retired = retireStrategy(store, badID, { reason: "benchmark" });
    const retireOK = retired.ok && !listStrategies(store, target.id, { limit: 100 }).some((s) => s.id === badID) ? 1 : 0;

    const calibration = calibrateThresholds();
    const currentCal = calibration[0]!;

    const gates: Gate[] = [
      gate("strategy_auto_validated", autoValidated, 1, "=="),
      gate("weak_strategy_not_validated", weakNotValidated, 1, "=="),
      gate("planner_strategy_validated", plannerValidated, 1, "=="),
      gate("recommendation_precision", recommendationPrecision, 1, "=="),
      gate("role_isolation", roleIsolation, 1, "=="),
      gate("global_requires_confirm", globalNeedsConfirm, 1, "=="),
      gate("injection_validated_only", injectionOK, 1, "=="),
      gate("retrieval_usage_recorded", usageRecorded, 1, "=="),
      gate("recommended_only_no_credit", recommendedOnlyNoCredit, 1, "=="),
      gate("outcome_attribution", attributionOK, 1, "=="),
      gate("metacognition_strategies", metaOK, 1, "=="),
      gate("retire_removes_from_listing", retireOK, 1, "=="),
      gate("calibration_precision", currentCal.precision, 0.75, ">="),
      gate("calibration_recall", currentCal.recall, 0.7, ">="),
      gate("strategy_tokens_budget", estimateTokens(injection.dynamic.text), config.injection.dynamicTokens, "<="),
    ];
    const passed = gates.every((item) => item.passed);
    const reportOut = {
      benchmark: "strategies",
      passed,
      gates,
      calibration,
      metrics: {
        good_helpful: goodRow.helpful,
        good_harmful: goodRow.harmful,
        good_distinct_projects: goodRow.distinct_projects,
        good_confidence: goodRow.confidence,
        bad_status: badRow.status,
        recommended_builder: recBuilder.map((r) => r.id),
        recommended_planner: recPlanner.map((r) => r.id),
        injection_strategy_ids: injection.dynamic.strategyIDs,
        dynamic_tokens: estimateTokens(injection.dynamic.text),
      },
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(reportOut, null, 2));
    } else {
      console.log(`Benchmark estratégias — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const item of gates) {
        console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
      }
      console.log("Calibração de thresholds:");
      for (const item of calibration) {
        console.log(`  ${item.rule}: precisão ${item.precision} · recall ${item.recall} · f1 ${item.f1} · validadas ${item.validated}`);
      }
      for (const [key, value] of Object.entries(reportOut.metrics)) console.log(`· ${key}: ${JSON.stringify(value)}`);
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) void main();
