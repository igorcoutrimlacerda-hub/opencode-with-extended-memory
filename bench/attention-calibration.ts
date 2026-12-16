/**
 * Benchmark determinístico da calibração do Attention & Focus Manager (AFM).
 * Gera históricos reais em attention_decisions via APIs do AFM:
 *  - projeto "thrashing": trocas improdutivas + exploração excessiva → sugestões de ajuste;
 *  - projeto "saudável": trocas seguidas de progresso verificado → sem ajuste de histerese.
 * Verifica que sugestões são limitadas, consultivas e nunca alteram a config automaticamente.
 * Uso: bun bench/attention-calibration.ts [--json]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../memd/src/config.ts";
import { Store } from "../memd/src/db.ts";
import { ensureProject } from "../memd/src/core/projects.ts";
import { createPlan } from "../memd/src/core/plans.ts";
import {
  exploreAttention,
  getAttentionCalibration,
  reassessAttention,
  selectAttention,
} from "../memd/src/core/attention.ts";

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

function initGit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "calibration\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
}

function freshConfig(): ReturnType<typeof defaultConfig> {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  return config;
}

function makePlan(
  store: Store,
  root: string,
  id: string,
  prefixes: string[],
): { projectID: string; planID: string; steps: Array<{ id: string; path: string }> } {
  const dir = join(root, id);
  initGit(dir);
  const project = ensureProject(store, { id, directory: dir });
  const plan = createPlan(store, {
    projectID: project.id,
    sessionID: `ses_${id}`,
    title: `Calibração ${id}`,
    goal: "Simular histórico de decisões de foco",
    steps: prefixes.map((prefix) => ({
      title: `Etapa ${prefix.toUpperCase()}`,
      acceptance: `${prefix}.txt existe`,
      doneWhen: [{ id: prefix, kind: "file_exists", description: `${prefix}.txt existe`, path: `${prefix}.txt` }],
    })),
  });
  return {
    projectID: project.id,
    planID: plan.id,
    steps: plan.steps.map((step, index) => ({ id: step.id, path: join(dir, `${prefixes[index]}.txt`) })),
  };
}

function main(): void {
  const root = mkdtempSync(join(tmpdir(), "memoria-afm-calib-bench-"));
  const store = new Store(":memory:");
  try {
    const config = freshConfig();
    const original = {
      hysteresis: config.attention.hysteresis,
      switchCost: config.attention.weights.switchCost,
      explorationBudget: config.attention.explorationBudget,
    };

    // Thrashing: 4 switches, only the last one produces verified progress; 2 exploration rounds.
    const thrash = makePlan(store, root, "prj_calib_thrash", ["a", "b"]);
    const thrashSession = { projectID: thrash.projectID, sessionID: "ses_prj_calib_thrash", agent: "software-engineer" };
    const stepA = `step:${thrash.planID}:${thrash.steps[0]!.id}`;
    const stepB = `step:${thrash.planID}:${thrash.steps[1]!.id}`;
    selectAttention(store, config, { ...thrashSession, workID: stepA });
    for (const target of [stepB, stepA, stepB]) {
      selectAttention(store, config, { ...thrashSession, workID: target, force: true, checkpoint: "troca improdutiva" });
      reassessAttention(store, config, thrashSession);
    }
    selectAttention(store, config, { ...thrashSession, workID: stepA, force: true, checkpoint: "troca produtiva" });
    writeFileSync(thrash.steps[0]!.path, "ok\n");
    const productive = reassessAttention(store, config, thrashSession);
    if (!productive.ok || productive.progressDelta < 0.9) throw new Error("progresso verificado não detectado");
    exploreAttention(store, config, thrashSession);
    exploreAttention(store, config, thrashSession);
    const thrashReport = getAttentionCalibration(store, config, { projectID: thrash.projectID, minSamples: 2 });

    // Healthy: 3 switches, each followed by verified progress.
    const healthy = makePlan(store, root, "prj_calib_healthy", ["a", "b", "c"]);
    const healthySession = { projectID: healthy.projectID, sessionID: "ses_prj_calib_healthy", agent: "software-engineer" };
    const work = (index: number) => `step:${healthy.planID}:${healthy.steps[index]!.id}`;
    selectAttention(store, config, { ...healthySession, workID: work(0) });
    for (const [targetIndex, createdIndex] of [
      [1, 1],
      [2, 2],
      [0, 0],
    ] as Array<[number, number]>) {
      selectAttention(store, config, {
        ...healthySession,
        workID: work(targetIndex),
        force: true,
        checkpoint: `troca produtiva ${targetIndex}`,
      });
      writeFileSync(healthy.steps[createdIndex]!.path, "ok\n");
      const progress = reassessAttention(store, config, healthySession);
      if (!progress.ok || progress.progressDelta < 0.9) throw new Error("progresso saudável não detectado");
    }
    const healthyReport = getAttentionCalibration(store, config, { projectID: healthy.projectID, minSamples: 2 });

    const thrashParams = thrashReport.suggestions.map((item) => item.parameter);
    const healthyParams = healthyReport.suggestions.map((item) => item.parameter);
    const suggestionsBounded = thrashReport.suggestions.every((item) =>
      item.parameter === "hysteresis"
        ? item.suggested <= 40 && item.suggested > item.current
        : item.parameter === "weights.switchCost"
          ? item.suggested >= -1.5 && item.suggested < item.current
          : item.parameter === "explorationBudget"
            ? item.suggested >= 1 && item.suggested < item.current
            : item.parameter === "maxSuspendedPerAgent"
              ? item.suggested >= 1
              : true,
    );
    const configUnchanged =
      config.attention.hysteresis === original.hysteresis &&
      config.attention.weights.switchCost === original.switchCost &&
      config.attention.explorationBudget === original.explorationBudget;

    const gates: Gate[] = [
      gate("thrash_switch_samples", thrashReport.metrics.switchSamples, 4, "=="),
      gate("thrash_successes", thrashReport.metrics.switchSuccesses, 1, "=="),
      gate("thrash_low_success_rate", thrashReport.metrics.focusSuccessRate, 0.25, "=="),
      gate("thrash_suggests_hysteresis", thrashParams.includes("hysteresis") ? 1 : 0, 1, "=="),
      gate("thrash_suggests_switch_cost", thrashParams.includes("weights.switchCost") ? 1 : 0, 1, "=="),
      gate("thrash_suggests_exploration", thrashParams.includes("explorationBudget") ? 1 : 0, 1, "=="),
      gate("healthy_switch_samples", healthyReport.metrics.switchSamples, 3, "=="),
      gate("healthy_full_success", healthyReport.metrics.focusSuccessRate, 1, "=="),
      gate("healthy_no_hysteresis_suggestion", healthyParams.includes("hysteresis") ? 0 : 1, 1, "=="),
      gate("suggestions_bounded", suggestionsBounded ? 1 : 0, 1, "=="),
      gate("no_auto_apply", thrashReport.applied === false && healthyReport.applied === false && configUnchanged ? 1 : 0, 1, "=="),
    ];
    const passed = gates.every((item) => item.passed);
    const report = {
      benchmark: "attention-calibration",
      passed,
      gates,
      thrash: {
        metrics: thrashReport.metrics,
        suggestions: thrashReport.suggestions,
        advice: thrashReport.advice,
        suggestedPatch: thrashReport.suggestedPatch,
      },
      healthy: {
        metrics: healthyReport.metrics,
        suggestions: healthyReport.suggestions,
        advice: healthyReport.advice,
      },
      configUnchanged,
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark calibração AFM — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const item of gates) console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
      console.log(
        `· thrashing: ${thrashReport.metrics.focusSuccesses}/${thrashReport.metrics.focusSamples} produtivas · sugestões: ${thrashReport.suggestions.map((item) => `${item.parameter} ${item.current}→${item.suggested}`).join(", ") || "nenhuma"}`,
      );
      console.log(
        `· saudável: ${healthyReport.metrics.focusSuccesses}/${healthyReport.metrics.focusSamples} produtivas · sugestões: ${healthyReport.suggestions.map((item) => item.parameter).join(", ") || "nenhuma"}`,
      );
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    store.close?.();
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
