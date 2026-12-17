/**
 * Benchmark determinístico de ganho de experiência multi-projeto/multi-tarefa.
 * Compara três braços em projetos holdout: sem estratégias, com candidatas e com estratégias validadas.
 * Usa o fluxo real de recomendação → seleção → aplicação → verificação (4 estados) do memd.
 * Uso: bun bench/experience.ts [--json]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../memd/src/config.ts";
import { Store } from "../memd/src/db.ts";
import { ensureProject } from "../memd/src/core/projects.ts";
import { createPlan, recordPlanResult } from "../memd/src/core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../memd/src/core/orchestration.ts";
import {
  applyStrategyOutcome,
  createStrategy,
  listStrategies,
  recommendStrategies,
  recordStrategyRecommendations,
  selectStrategyForStep,
} from "../memd/src/core/strategies.ts";
import { estimateTokens } from "../memd/src/util.ts";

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

type Arm = "sem_estrategias" | "candidatas" | "validadas";

interface TaskSpec {
  id: string;
  query: string;
  required: string | null;
}

interface Setup {
  store: Store;
  root: string;
  config: ReturnType<typeof defaultConfig>;
  holdout: Array<{ id: string; directory: string }>;
  ids: { auth: string; db: string; bad: string; candidate: string };
}

function freshConfig(): ReturnType<typeof defaultConfig> {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.agents = { ...config.agents, strategiesTokens: 140 };
  return config;
}

function setupArm(): Setup {
  const root = mkdtempSync(join(tmpdir(), "memoria-exp-bench-"));
  const store = new Store(":memory:");
  const config = freshConfig();
  const training = [0, 1, 2].map((i) =>
    ensureProject(store, { id: `prj_exp_train_${i}`, directory: join(root, `train${i}`) }),
  );
  const holdout = [0, 1].map((i) => {
    const directory = join(root, `holdout${i}`);
    const project = ensureProject(store, { id: `prj_exp_holdout_${i}`, directory });
    return { id: project.id, directory };
  });

  const make = (projectID: string, role: string, title: string, description: string, tags: string[]) => {
    const result = createStrategy(store, {
      projectID,
      role,
      scope: "agente",
      title,
      description,
      contextTags: tags,
    });
    if (!result.ok) throw new Error(`falha ao criar estratégia: ${result.error}`);
    return result.strategy.id;
  };

  const auth = make(
    training[0]!.id,
    "builder",
    "Validar fluxo de autenticação com testes",
    "Sempre testar refresh token e negar armazenamento inseguro.",
    ["autenticacao", "login", "token", "seguranca"],
  );
  const db = make(
    training[1]!.id,
    "builder",
    "Migrar banco com backup e rollback",
    "Sempre criar backup e script de rollback antes de migrar.",
    ["banco", "migracao", "dados", "rollback"],
  );
  const bad = make(
    training[0]!.id,
    "builder",
    "Usar localStorage para token de sessão",
    "Guardar token no navegador sem validação.",
    ["autenticacao", "login", "token"],
  );
  const candidate = make(
    training[1]!.id,
    "builder",
    "Escrever teste mínimo antes de corrigir",
    "Criar um teste reproduzindo o bug antes do fix.",
    ["autenticacao", "token", "testes"],
  );

  let benchRun = 0;
  const applyMeasured = (strategyID: string, projectID: string, outcome: "completed" | "failed" | "blocked") => {
    const sessionID = `ses_exp_bench_${++benchRun}`;
    const plan = createPlan(store, {
      projectID,
      sessionID,
      title: "Bench experiência",
      goal: "Execução medida para benchmark de experiência",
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

  applyMeasured(auth, training[0]!.id, "completed");
  applyMeasured(auth, training[1]!.id, "completed");
  applyMeasured(db, training[1]!.id, "completed");
  applyMeasured(db, training[2]!.id, "completed");
  applyMeasured(bad, training[0]!.id, "completed");
  applyMeasured(bad, training[0]!.id, "failed");
  applyMeasured(bad, training[1]!.id, "failed");
  applyMeasured(candidate, training[1]!.id, "completed");

  return { store, root, config, holdout, ids: { auth, db, bad, candidate } };
}

const TASKS: TaskSpec[] = [
  { id: "auth_1", query: "corrigir autenticacao e refresh token no login", required: "S_AUTH" },
  { id: "auth_2", query: "validar seguranca de token de autenticacao", required: "S_AUTH" },
  { id: "auth_3", query: "testar fluxo de login e token", required: "S_AUTH" },
  { id: "db_1", query: "migrar banco de dados com rollback", required: "S_DB" },
  { id: "db_2", query: "planejar migracao de dados com backup", required: "S_DB" },
  { id: "simple_1", query: "ajustar texto da interface", required: null },
  { id: "simple_2", query: "renomear variável local", required: null },
  { id: "simple_3", query: "formatar documentação", required: null },
];

interface ArmResult {
  arm: Arm;
  success: number;
  total: number;
  successRate: number;
  complexSuccess: number;
  complexTotal: number;
  simpleSuccess: number;
  simpleTotal: number;
  avgStrategyTokens: number;
  trackingFourStates: number;
  falseCredit: number;
  badStatus: string;
  candidateStatus: string;
  tasks: Array<Record<string, unknown>>;
}

function pickCandidate(
  store: Store,
  projectID: string,
  query: string,
): { id: string; title: string; description: string } | undefined {
  const candidates = listStrategies(store, projectID, { role: "builder", status: "candidata", query, limit: 10 });
  return candidates[0]
    ? { id: candidates[0].id, title: candidates[0].title, description: candidates[0].description }
    : undefined;
}

function runArm(arm: Arm): ArmResult {
  const setup = setupArm();
  const { store, holdout, ids } = setup;
  try {
    const aliasToID: Record<string, string> = { S_AUTH: ids.auth, S_DB: ids.db };
    let success = 0;
    let complexSuccess = 0;
    let complexTotal = 0;
    let simpleSuccess = 0;
    let simpleTotal = 0;
    let strategyTokenTotal = 0;
    let strategyTokenCount = 0;
    const tasksOut: Array<Record<string, unknown>> = [];

    TASKS.forEach((task, index) => {
      const project = holdout[index % holdout.length]!;
      const requiredID = task.required ? aliasToID[task.required] ?? null : null;
      let chosen: { id: string; title: string; description: string } | undefined;
      let recommendedIDs: string[] = [];
      if (arm === "candidatas") {
        chosen = pickCandidate(store, project.id, task.query);
        if (chosen) recommendedIDs = [chosen.id];
      } else if (arm === "validadas") {
        const recs = recommendStrategies(store, project.id, { role: "builder", query: task.query, limit: 3 });
        recommendedIDs = recs.map((item) => item.id);
        if (recs[0]) chosen = { id: recs[0].id, title: recs[0].title, description: recs[0].description };
      }
      const isSuccess = task.required === null || (chosen ? chosen.id === requiredID : false);
      if (task.required === null) {
        simpleTotal++;
        if (isSuccess) simpleSuccess++;
      } else {
        complexTotal++;
        if (isSuccess) complexSuccess++;
      }
      if (isSuccess) success++;

      const sessionID = `ses_exp_${arm}_${task.id}`;
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID,
        title: `Tarefa ${task.id}`,
        goal: task.query,
        steps: [
          {
            title: task.query,
            doneWhen: [{ id: "manual_ok", kind: "manual", description: "aceite avaliado no benchmark" }],
          },
        ],
      });
      const step = plan.steps[0]!;
      acquirePlanLease(store, project.id, plan.id, sessionID);
      startPlanStep(store, project.id, plan.id, sessionID);
      if (chosen) {
        recordStrategyRecommendations(store, {
          projectID: project.id,
          sessionID,
          planID: plan.id,
          stepID: step.id,
          strategyIDs: [chosen.id],
        });
        selectStrategyForStep(store, {
          strategyID: chosen.id,
          projectID: project.id,
          planID: plan.id,
          stepID: step.id,
          sessionID,
        });
        strategyTokenTotal += estimateTokens(`- ${chosen.title}: ${chosen.description.slice(0, 140)}`);
        strategyTokenCount++;
      }
      recordPlanResult(store, project.id, plan.id, step.id, {
        sessionID,
        status: isSuccess ? "completed" : "failed",
        summary: isSuccess ? "tarefa bem-sucedida no benchmark" : "tarefa falhou no benchmark",
        ...(isSuccess ? { manualConfirmations: ["manual_ok"] } : {}),
        ...(chosen ? { appliedStrategyIDs: [chosen.id] } : {}),
      });
      tasksOut.push({
        task: task.id,
        required: task.required,
        chosen: chosen?.id ?? null,
        recommended: recommendedIDs,
        success: isSuccess,
      });
    });

    const trackingRows = store.all<{
      recommended_at: number | null;
      selected_at: number | null;
      applied_at: number | null;
      verified_at: number | null;
    }>(
      "SELECT recommended_at, selected_at, applied_at, verified_at FROM strategy_tracking WHERE project_id IN (?, ?)",
      [holdout[0]!.id, holdout[1]!.id],
    );
    const trackingFourStates = trackingRows.filter(
      (row) => row.recommended_at && row.selected_at && row.applied_at && row.verified_at,
    ).length;

    // Recommended-only check: recommendation without appliedStrategyIDs must not credit.
    const proveProject = holdout[0]!;
    const proveSession = `ses_exp_prove_${arm}`;
    const beforeApps =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
        [ids.auth, proveProject.id],
      )?.n ?? 0;
    const beforeHarmful = store.get<{ harmful: number }>("SELECT harmful FROM agent_strategies WHERE id = ?", [ids.auth])!.harmful;
    const provePlan = createPlan(store, {
      projectID: proveProject.id,
      sessionID: proveSession,
      title: "Prova de crédito",
      goal: "Recomendar sem aplicar não deve creditar",
      steps: [{ title: "Sem aplicar" }],
    });
    const proveStep = provePlan.steps[0]!;
    acquirePlanLease(store, proveProject.id, provePlan.id, proveSession);
    startPlanStep(store, proveProject.id, provePlan.id, proveSession);
    recordStrategyRecommendations(store, {
      projectID: proveProject.id,
      sessionID: proveSession,
      planID: provePlan.id,
      stepID: proveStep.id,
      strategyIDs: [ids.auth],
    });
    recordPlanResult(store, proveProject.id, provePlan.id, proveStep.id, {
      sessionID: proveSession,
      status: "failed",
      summary: "recomendada sem aplicação explícita",
    });
    const afterApps =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ? AND project_id = ?",
        [ids.auth, proveProject.id],
      )?.n ?? 0;
    const afterHarmful = store.get<{ harmful: number }>("SELECT harmful FROM agent_strategies WHERE id = ?", [ids.auth])!.harmful;
    const falseCredit = afterApps !== beforeApps || afterHarmful !== beforeHarmful ? 1 : 0;
    const badStatus = store.get<{ status: string }>("SELECT status FROM agent_strategies WHERE id = ?", [ids.bad])?.status ?? "";
    const candidateStatus =
      store.get<{ status: string }>("SELECT status FROM agent_strategies WHERE id = ?", [ids.candidate])?.status ?? "";

    return {
      arm,
      success,
      total: TASKS.length,
      successRate: Number((success / TASKS.length).toFixed(3)),
      complexSuccess,
      complexTotal,
      simpleSuccess,
      simpleTotal,
      avgStrategyTokens: strategyTokenCount > 0 ? Math.round(strategyTokenTotal / strategyTokenCount) : 0,
      trackingFourStates,
      falseCredit,
      badStatus,
      candidateStatus,
      tasks: tasksOut,
    };
  } finally {
    store.close();
    rmSync(setup.root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const results = (["sem_estrategias", "candidatas", "validadas"] as Arm[]).map((arm) => runArm(arm));
  const sem = results.find((r) => r.arm === "sem_estrategias")!;
  const cand = results.find((r) => r.arm === "candidatas")!;
  const val = results.find((r) => r.arm === "validadas")!;
  const falseCredit = results.some((r) => r.falseCredit > 0) ? 1 : 0;
  const gates: Gate[] = [
    gate("validated_success_rate", val.successRate, 0.875, ">="),
    gate("gain_vs_no_strategy", Number((val.successRate - sem.successRate).toFixed(3)), 0.4, ">="),
    gate("gain_vs_candidates", Number((val.successRate - cand.successRate).toFixed(3)), 0.4, ">="),
    gate("candidate_not_better_than_validated", cand.successRate, val.successRate, "<="),
    gate("validated_complex_tasks", val.complexSuccess / Math.max(1, val.complexTotal), 0.9, ">="),
    gate("simple_tasks_baseline", sem.simpleSuccess / Math.max(1, sem.simpleTotal), 1, "=="),
    gate("tracking_four_states", val.trackingFourStates, 1, ">="),
    gate("no_false_credit", falseCredit, 0, "=="),
    gate("bad_candidate_not_validated", val.badStatus === "candidata" ? 1 : 0, 1, "=="),
    gate("promising_candidate_not_auto_validated", val.candidateStatus === "candidata" ? 1 : 0, 1, "=="),
    gate("strategy_tokens_per_task", val.avgStrategyTokens, 140, "<="),
  ];
  const passed = gates.every((item) => item.passed);
  const report = {
    benchmark: "experience",
    passed,
    gates,
    arms: results.map((r) => ({
      arm: r.arm,
      success: r.success,
      total: r.total,
      successRate: r.successRate,
      complexSuccess: r.complexSuccess,
      complexTotal: r.complexTotal,
      simpleSuccess: r.simpleSuccess,
      simpleTotal: r.simpleTotal,
      avgStrategyTokens: r.avgStrategyTokens,
      trackingFourStates: r.trackingFourStates,
      falseCredit: r.falseCredit,
      tasks: r.tasks,
    })),
    comparison: {
      validatedMinusNoStrategy: Number((val.successRate - sem.successRate).toFixed(3)),
      validatedMinusCandidates: Number((val.successRate - cand.successRate).toFixed(3)),
      candidatesMinusNoStrategy: Number((cand.successRate - sem.successRate).toFixed(3)),
    },
  };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Benchmark ganho de experiência — ${passed ? "PASSOU" : "FALHOU"}`);
    for (const item of gates) console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
    for (const arm of report.arms) {
      console.log(
        `· ${arm.arm}: ${arm.success}/${arm.total} (${Math.round(arm.successRate * 100)}%) · complexas ${arm.complexSuccess}/${arm.complexTotal} · simples ${arm.simpleSuccess}/${arm.simpleTotal} · tokens/estratégia ${arm.avgStrategyTokens} · tracking 4 estados ${arm.trackingFourStates}`,
      );
    }
    console.log(`Comparação: ${JSON.stringify(report.comparison)}`);
  }
  process.exitCode = passed ? 0 : 1;
}

if (import.meta.main) void main();
