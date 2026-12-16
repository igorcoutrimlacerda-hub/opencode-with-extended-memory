/**
 * Benchmark de aprendizagem de atenção com projetos sintéticos.
 *
 * Gera projetos/tarefas com DAG e atributos observáveis (os mesmos fatores do AFM),
 * cria trajetórias com desfechos contrafactuais (todos os candidatos de cada estado),
 * treina offline uma regressão logística leve e compara a política aprendida com o
 * score determinístico atual em um holdout de projetos sintéticos.
 *
 * Uso: bun bench/attention-sim.ts [--json] [--out=trajectories.jsonl] [--train=80] [--holdout=60] [--epochs=400]
 */
import { writeFileSync } from "node:fs";
import { defaultConfig } from "../memd/src/config.ts";

type FeatureKey =
  | "importance"
  | "urgency"
  | "impact"
  | "unblock"
  | "effort"
  | "progress"
  | "confidence"
  | "wait"
  | "switchCost"
  | "learning";

const FEATURES: FeatureKey[] = [
  "importance",
  "urgency",
  "impact",
  "unblock",
  "effort",
  "progress",
  "confidence",
  "wait",
  "switchCost",
  "learning",
];
type FeatureVector = Record<FeatureKey, number>;
type WeightVector = Record<FeatureKey, number>;

/** Pesos que geram o desfecho "verdadeiro" no simulador (diferentes do default do AFM). */
const TRUE_WEIGHTS: WeightVector = {
  importance: 0.3,
  urgency: 2.2,
  impact: 1.15,
  unblock: 2.4,
  effort: -0.4,
  progress: 0.18,
  confidence: 1.0,
  wait: 0.3,
  switchCost: -1.8,
  learning: 0.6,
};
const TRUE_BIAS = -3.05;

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

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sigmoid(value: number): number {
  if (value >= 0) {
    const exp = Math.exp(-value);
    return 1 / (1 + exp);
  }
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

function dot(weights: WeightVector, factors: FeatureVector): number {
  let sum = 0;
  for (const key of FEATURES) sum += weights[key] * factors[key];
  return sum;
}

interface SyntheticTask {
  id: string;
  title: string;
  total: number;
  progress: number;
  attempts: number;
  dependencies: string[];
  importance: number;
  urgency: number;
  impact: number;
  unblock: number;
  effort: number;
  confidence: number;
  learning: number;
  critical: boolean;
  waitSteps: number;
}

interface SyntheticProject {
  seed: number;
  tasks: SyntheticTask[];
}

function generateProject(seed: number): SyntheticProject {
  const rng = mulberry32(hashSeed(`project:${seed}`));
  const taskCount = 4 + Math.floor(rng() * 5); // 4..8 tarefas
  const tasks: SyntheticTask[] = [];
  for (let i = 0; i < taskCount; i++) {
    const dependencies: string[] = [];
    const possibleDeps = i;
    if (possibleDeps > 0) {
      const depCount = Math.min(possibleDeps, rng() < 0.65 ? 1 + Math.floor(rng() * 2) : 0);
      const pool = Array.from({ length: possibleDeps }, (_, index) => index);
      for (let d = 0; d < depCount && pool.length > 0; d++) {
        const pick = Math.floor(rng() * pool.length);
        const depIndex = pool.splice(pick, 1)[0]!;
        dependencies.push(`task_${depIndex}`);
      }
    }
    const effort = Number(clamp(0.12 + rng() * 0.85, 0, 1).toFixed(3));
    const total = Math.max(1, Math.min(3, Math.round(1 + effort * 2.2)));
    const critical = rng() < 0.12;
    const confidence = Number(clamp(0.15 + rng() * 0.75, 0, 1).toFixed(3));
    tasks.push({
      id: `task_${i}`,
      title: `Tarefa ${i}`,
      total,
      progress: 0,
      attempts: 0,
      dependencies,
      importance: Number(clamp(0.12 + rng() * 0.82 + (critical ? 0.06 : 0), 0, 1).toFixed(3)),
      urgency: Number(clamp(0.08 + rng() * 0.72 + (critical ? 0.2 : 0), 0, 1).toFixed(3)),
      impact: Number(clamp(0.2 + rng() * 0.5, 0, 1).toFixed(3)),
      unblock: 0,
      effort,
      confidence,
      learning: Number(clamp((1 - confidence) * 0.5 + 0.2 + rng() * 0.25, 0, 1).toFixed(3)),
      critical,
      waitSteps: 0,
    });
  }
  const dependents = new Map<string, number>();
  for (const task of tasks) {
    for (const dep of task.dependencies) dependents.set(dep, (dependents.get(dep) ?? 0) + 1);
  }
  for (const task of tasks) {
    task.unblock = Number(Math.min(1, (dependents.get(task.id) ?? 0) / 3).toFixed(3));
    task.impact = Number(clamp(task.impact + task.unblock * 0.35, 0, 1).toFixed(3));
  }
  return { seed, tasks };
}

function cloneProject(project: SyntheticProject): SyntheticProject {
  return {
    seed: project.seed,
    tasks: project.tasks.map((task) => ({ ...task, dependencies: [...task.dependencies] })),
  };
}

function availableTasks(project: SyntheticProject): SyntheticTask[] {
  const done = new Set(project.tasks.filter((task) => task.progress >= task.total).map((task) => task.id));
  return project.tasks.filter(
    (task) => task.progress < task.total && task.dependencies.every((dep) => done.has(dep)),
  );
}

function computeFactors(task: SyntheticTask, active: SyntheticTask | undefined, taskCount: number): FeatureVector {
  const activeUnfinished = active && active.id !== task.id && active.progress < active.total;
  const switchCost = activeUnfinished
    ? clamp(0.18 + active.effort * 0.45 + (active.progress / active.total) * 0.25, 0, 1)
    : 0;
  return {
    importance: task.importance,
    urgency: task.urgency,
    impact: task.impact,
    unblock: task.unblock,
    effort: task.effort,
    progress: task.progress / task.total,
    confidence: task.confidence,
    wait: clamp(task.waitSteps / Math.max(4, taskCount * 2), 0, 1),
    switchCost,
    learning: task.learning,
  };
}

function successProbability(factors: FeatureVector): number {
  return sigmoid(TRUE_BIAS + dot(TRUE_WEIGHTS, factors));
}

interface TrainingExample {
  projectSeed: number;
  step: number;
  taskID: string;
  features: FeatureVector;
  label: number;
}

interface PolicyWeights {
  name: string;
  weights: WeightVector;
}

interface PolicyMetrics {
  projects: number;
  totalTasks: number;
  completedTasks: number;
  fullCompletions: number;
  completionRate: number;
  fullCompletionRate: number;
  attempts: number;
  productiveAttempts: number;
  productivityRate: number;
  avgAttemptsPerProject: number;
  avgUtility: number;
}

function simulatePolicy(
  projects: SyntheticProject[],
  policy: PolicyWeights,
): PolicyMetrics {
  let totalTasks = 0;
  let completedTasks = 0;
  let fullCompletions = 0;
  let attempts = 0;
  let productiveAttempts = 0;
  let utilitySum = 0;
  for (const initial of projects) {
    const project = cloneProject(initial);
    totalTasks += project.tasks.length;
    const maxSteps = Math.max(10, Math.round(project.tasks.length * 2.2));
    let active: SyntheticTask | undefined;
    for (let step = 0; step < maxSteps; step++) {
      const available = availableTasks(project);
      if (available.length === 0) break;
      let best: SyntheticTask | undefined;
      let bestScore = -Infinity;
      for (const task of available) {
        const factors = computeFactors(task, active, project.tasks.length);
        const score = dot(policy.weights, factors);
        if (score > bestScore || (score === bestScore && best && task.id < best.id)) {
          best = task;
          bestScore = score;
        }
      }
      if (!best) break;
      const factors = computeFactors(best, active, project.tasks.length);
      const probability = successProbability(factors);
      const outcomeRng = mulberry32(hashSeed(`${project.seed}|${best.id}|${best.attempts}|outcome`));
      const success = outcomeRng() < probability;
      best.attempts++;
      attempts++;
      if (success) {
        productiveAttempts++;
        best.progress++;
      }
      for (const task of project.tasks) {
        if (task.progress >= task.total) continue;
        if (task.id === best.id) task.waitSteps = 0;
        else task.waitSteps++;
      }
      active = best.progress >= best.total ? undefined : best;
    }
    const completed = project.tasks.filter((task) => task.progress >= task.total).length;
    completedTasks += completed;
    if (completed === project.tasks.length) fullCompletions++;
    utilitySum += completed - attempts * 0.02;
  }
  const projectCount = projects.length;
  return {
    projects: projectCount,
    totalTasks,
    completedTasks,
    fullCompletions,
    completionRate: totalTasks > 0 ? Number((completedTasks / totalTasks).toFixed(4)) : 0,
    fullCompletionRate: projectCount > 0 ? Number((fullCompletions / projectCount).toFixed(4)) : 0,
    attempts,
    productiveAttempts,
    productivityRate: attempts > 0 ? Number((productiveAttempts / attempts).toFixed(4)) : 0,
    avgAttemptsPerProject: projectCount > 0 ? Number((attempts / projectCount).toFixed(3)) : 0,
    avgUtility: projectCount > 0 ? Number((utilitySum / projectCount).toFixed(3)) : 0,
  };
}

/** Gera exemplos contrafactuais: em cada estado, TODOS os candidatos viáveis recebem rótulo amostrado. */
function generateCounterfactualData(projects: SyntheticProject[]): {
  examples: TrainingExample[];
  states: number;
} {
  const examples: TrainingExample[] = [];
  let states = 0;
  for (const initial of projects) {
    for (let episode = 0; episode < 2; episode++) {
      const project = cloneProject(initial);
      const randomRng = mulberry32(hashSeed(`explore:${project.seed}:${episode}`));
      const maxSteps = 30;
      for (let step = 0; step < maxSteps; step++) {
        const available = availableTasks(project);
        if (available.length === 0) break;
        const active = [...project.tasks].reverse().find((task) => task.attempts > 0 && task.progress < task.total);
        states++;
        for (const task of available) {
          const factors = computeFactors(task, active, project.tasks.length);
          const probability = successProbability(factors);
          const labelRng = mulberry32(hashSeed(`label:${project.seed}:${episode}:${step}:${task.id}`));
          const label = labelRng() < probability ? 1 : 0;
          examples.push({
            projectSeed: project.seed,
            step,
            taskID: task.id,
            features: factors,
            label,
          });
        }
        // Política de exploração aleatória para visitar estados variados.
        const chosen = available[Math.floor(randomRng() * available.length)]!;
        const factors = computeFactors(chosen, active, project.tasks.length);
        const outcomeRng = mulberry32(hashSeed(`${project.seed}|${chosen.id}|${chosen.attempts}|trainoutcome`));
        const success = outcomeRng() < successProbability(factors);
        chosen.attempts++;
        if (success) chosen.progress++;
        for (const task of project.tasks) {
          if (task.progress >= task.total) continue;
          if (task.id === chosen.id) task.waitSteps = 0;
          else task.waitSteps++;
        }
      }
    }
  }
  return { examples, states };
}

function trainLogisticRegression(
  examples: TrainingExample[],
  epochs: number,
): { weights: WeightVector; bias: number; trainAccuracy: number; loss: number } {
  const n = examples.length;
  const means: FeatureVector = {} as FeatureVector;
  const stds: FeatureVector = {} as FeatureVector;
  for (const key of FEATURES) {
    let sum = 0;
    for (const example of examples) sum += example.features[key];
    const mean = sum / Math.max(1, n);
    let variance = 0;
    for (const example of examples) variance += (example.features[key] - mean) ** 2;
    const std = Math.sqrt(variance / Math.max(1, n)) || 1;
    means[key] = mean;
    stds[key] = std;
  }
  const w: FeatureVector = {} as FeatureVector;
  for (const key of FEATURES) w[key] = 0;
  let b = 0;
  const lr = 0.6;
  const l2 = 0.002;
  let loss = 0;
  for (let epoch = 0; epoch < epochs; epoch++) {
    const grad: FeatureVector = {} as FeatureVector;
    for (const key of FEATURES) grad[key] = 0;
    let gradBias = 0;
    loss = 0;
    for (const example of examples) {
      let z = b;
      for (const key of FEATURES) {
        const normalized = (example.features[key] - means[key]) / stds[key];
        z += w[key] * normalized;
      }
      const prediction = sigmoid(z);
      const error = prediction - example.label;
      loss += -(example.label * Math.log(Math.max(1e-9, prediction)) + (1 - example.label) * Math.log(Math.max(1e-9, 1 - prediction)));
      for (const key of FEATURES) {
        const normalized = (example.features[key] - means[key]) / stds[key];
        grad[key] += error * normalized;
      }
      gradBias += error;
    }
    loss = loss / Math.max(1, n);
    for (const key of FEATURES) {
      w[key] -= lr * (grad[key] / Math.max(1, n) + l2 * w[key]);
    }
    b -= lr * (gradBias / Math.max(1, n));
  }
  // Converte os pesos padronizados de volta para o espaço original das features.
  const weights: WeightVector = {} as WeightVector;
  let rawBias = b;
  for (const key of FEATURES) {
    weights[key] = Number((w[key] / stds[key]).toFixed(5));
    rawBias -= (w[key] * means[key]) / stds[key];
  }
  let correct = 0;
  for (const example of examples) {
    const prediction = sigmoid(rawBias + dot(weights, example.features));
    if ((prediction >= 0.5 ? 1 : 0) === example.label) correct++;
  }
  return { weights, bias: Number(rawBias.toFixed(5)), trainAccuracy: n > 0 ? correct / n : 0, loss: Number(loss.toFixed(4)) };
}

function main(): void {
  const argValue = (prefix: string, fallback: number): number => {
    const found = process.argv.find((arg) => arg.startsWith(prefix));
    const parsed = found ? Number(found.slice(prefix.length)) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };
  const trainCount = argValue("--train=", 80);
  const holdoutCount = argValue("--holdout=", 60);
  const epochs = argValue("--epochs=", 400);
  const outPath = process.argv.find((arg) => arg.startsWith("--out="))?.slice("--out=".length);

  const trainProjects = Array.from({ length: trainCount }, (_, i) => generateProject(1000 + i));
  const holdoutProjects = Array.from({ length: holdoutCount }, (_, i) => generateProject(5000 + i));
  const dataset = generateCounterfactualData(trainProjects);
  const model = trainLogisticRegression(dataset.examples, epochs);
  if (outPath) {
    writeFileSync(
      outPath,
      `${dataset.examples.map((example) => JSON.stringify(example)).join("\n")}\n`,
    );
  }

  const config = defaultConfig();
  const deterministicPolicy: PolicyWeights = { name: "deterministic_afm", weights: config.attention.weights as WeightVector };
  const learnedPolicy: PolicyWeights = { name: "learned_logistic", weights: model.weights };
  const oraclePolicy: PolicyWeights = { name: "oracle_simulator", weights: TRUE_WEIGHTS };

  const deterministic = simulatePolicy(holdoutProjects, deterministicPolicy);
  const learned = simulatePolicy(holdoutProjects, learnedPolicy);
  const oracle = simulatePolicy(holdoutProjects, oraclePolicy);

  const gates: Gate[] = [
    gate("counterfactual_examples", dataset.examples.length, 2000),
    gate("counterfactual_arms_beyond_states", dataset.examples.length - dataset.states, 1000),
    gate("training_accuracy", model.trainAccuracy, 0.55),
    gate("learned_beats_deterministic_completion", learned.completionRate - deterministic.completionRate, 0.03),
    gate("learned_beats_deterministic_utility", learned.avgUtility - deterministic.avgUtility, 0.05),
    gate("learned_productivity_not_worse", learned.productivityRate, deterministic.productivityRate, ">="),
    gate("learned_attempts_not_worse", learned.avgAttemptsPerProject, deterministic.avgAttemptsPerProject, "<="),
    gate("learned_recovers_unblock_positive", model.weights.unblock, 0, ">="),
    gate("learned_recovers_switchcost_negative", model.weights.switchCost, 0, "<="),
    gate("learned_approaches_oracle", learned.completionRate, Number((oracle.completionRate * 0.85).toFixed(4))),
  ];
  const passed = gates.every((item) => item.passed);
  const report = {
    benchmark: "attention-sim",
    synthetic: true,
    passed,
    gates,
    config: {
      trainProjects: trainCount,
      holdoutProjects: holdoutCount,
      epochs,
      examples: dataset.examples.length,
      states: dataset.states,
      counterfactualRatio: Number((dataset.examples.length / Math.max(1, dataset.states)).toFixed(2)),
      trajectoriesFile: outPath ?? null,
    },
    model: {
      weights: model.weights,
      bias: model.bias,
      trainAccuracy: Number(model.trainAccuracy.toFixed(3)),
      loss: model.loss,
    },
    trueWeights: TRUE_WEIGHTS,
    policies: {
      deterministic,
      learned,
      oracle,
    },
    deltas: {
      completionRate: Number((learned.completionRate - deterministic.completionRate).toFixed(4)),
      utility: Number((learned.avgUtility - deterministic.avgUtility).toFixed(3)),
      attempts: Number((learned.avgAttemptsPerProject - deterministic.avgAttemptsPerProject).toFixed(3)),
      productivityRate: Number((learned.productivityRate - deterministic.productivityRate).toFixed(4)),
    },
  };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Benchmark atenção sintética — ${passed ? "PASSOU" : "FALHOU"}`);
    for (const item of gates) console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
    console.log(
      `· dados: ${dataset.examples.length} exemplos contrafactuais em ${dataset.states} estados (${report.config.counterfactualRatio} braços/estado) · treino ${trainCount} projetos · holdout ${holdoutCount}`,
    );
    console.log(
      `· determinístico: conclusão ${(deterministic.completionRate * 100).toFixed(1)}% · ${deterministic.avgAttemptsPerProject} tentativas/projeto · utilidade ${deterministic.avgUtility}`,
    );
    console.log(
      `· aprendido: conclusão ${(learned.completionRate * 100).toFixed(1)}% · ${learned.avgAttemptsPerProject} tentativas/projeto · utilidade ${learned.avgUtility}`,
    );
    console.log(
      `· oráculo: conclusão ${(oracle.completionRate * 100).toFixed(1)}% · ${oracle.avgAttemptsPerProject} tentativas/projeto · utilidade ${oracle.avgUtility}`,
    );
    console.log(
      `· pesos aprendidos: unblock=${model.weights.unblock} switchCost=${model.weights.switchCost} urgency=${model.weights.urgency} effort=${model.weights.effort} confiança=${model.trainAccuracy}`,
    );
  }
  process.exitCode = passed ? 0 : 1;
}

if (import.meta.main) main();
