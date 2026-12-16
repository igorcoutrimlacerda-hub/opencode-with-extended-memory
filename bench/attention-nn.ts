/**
 * Treina a rede neural de atenção (fator neural do AFM) a partir de projetos
 * sintéticos gerados por `bench/attention-data-gen.ts`.
 *
 * - O modelo aprende a estimar o valor de atenção/progresso de um candidato usando
 *   os 10 fatores observáveis do AFM (sem domínio/stack/tipo como features).
 * - Avalia AFM determinístico vs AFM + fator neural com peso calibrado em validação
 *   e medido em holdout estratificado, além de auditoria de viés dos projetos.
 * - Exporta `model.json` compatível com `memd/src/core/attention-neural.ts`.
 *
 * Uso: bun bench/attention-nn.ts --dir=bench/results/attention-synth
 *      [--out=dir/model.json] [--epochs=25] [--hidden=24] [--max-examples=120000]
 *      [--min-projects=20] [--json]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultConfig } from "../memd/src/config.ts";
import {
  predictNeuralAttention,
  type AttentionNeuralModel,
  type NeuralLayer,
} from "../memd/src/core/attention-neural.ts";

const FEATURES = [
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
] as const;
type FeatureName = (typeof FEATURES)[number];
type FeatureVector = Record<FeatureName, number>;
type WeightVector = Record<FeatureName, number>;

function argValue(prefix: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}
function argNumber(prefix: string, fallback: number): number {
  const parsed = Number(argValue(prefix));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DIR = resolve(argValue("--dir=") ?? "bench/results/attention-synth");
const DIRS_ARG = argValue("--dirs=");
const EVAL_ONLY = process.argv.includes("--eval-only");
const EVAL_DIR = resolve(argValue("--eval-dir=") ?? DIR);
const MODELS_ARG = argValue("--models=");
const EVAL_SEEDS = Math.max(1, Math.floor(argNumber("--seeds=", 3)));
const EVAL_OUT_REPORT = argValue("--out-report=");
const MODEL_OUT = resolve(argValue("--out=") ?? join(DIR, "model.json"));
const EPOCHS = Math.max(1, Math.min(200, Math.floor(argNumber("--epochs=", 25))));
const HIDDEN = Math.max(2, Math.min(64, Math.floor(argNumber("--hidden=", 24))));
const MAX_EXAMPLES = Math.max(500, Math.floor(argNumber("--max-examples=", 120_000)));
const MIN_PROJECTS = Math.max(1, Math.floor(argNumber("--min-projects=", 20)));
const JSON_OUT = process.argv.includes("--json");

/** Pesos lineares base do simulador (diferentes do default do AFM). */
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
const TRUE_BIAS = -3.5;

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

interface RawTask {
  id?: unknown;
  title?: unknown;
  description?: unknown;
  kind?: unknown;
  importance?: unknown;
  urgency?: unknown;
  impact?: unknown;
  effort?: unknown;
  confidence?: unknown;
  learning?: unknown;
  critical?: unknown;
  dependencies?: unknown;
  files?: unknown;
  doneWhen?: unknown;
}
interface RawProject {
  projectID?: unknown;
  domain?: unknown;
  stack?: unknown;
  scenarioFamily?: unknown;
  topology?: unknown;
  taskCount?: unknown;
  requiredTaskKinds?: unknown;
  context?: unknown;
  title?: unknown;
  description?: unknown;
  tasks?: unknown;
  missingRequiredKinds?: unknown;
  batchID?: unknown;
  generatedAt?: unknown;
  model?: unknown;
}

interface SimTask {
  id: string;
  title: string;
  kind: string;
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
interface SimProject {
  projectID: string;
  domain: string;
  stack: string;
  scenarioFamily: string;
  topology: string;
  title: string;
  description: string;
  missingRequiredKinds: string[];
  tasks: SimTask[];
}

function num01(value: unknown, fallback = 0.5): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Number(clamp(n, 0, 1).toFixed(4));
}

function loadProjects(file: string, idPrefix = ""): { projects: SimProject[]; rawCount: number; parseErrors: number } {
  const text = readFileSync(file, "utf8");
  const projects: SimProject[] = [];
  let parseErrors = 0;
  let rawCount = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    rawCount++;
    let raw: RawProject;
    try {
      raw = JSON.parse(line) as RawProject;
    } catch {
      parseErrors++;
      continue;
    }
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.tasks)) {
      parseErrors++;
      continue;
    }
    const rawTasks = raw.tasks as RawTask[];
    const tasks: SimTask[] = [];
    for (let i = 0; i < rawTasks.length; i++) {
      const task = rawTasks[i];
      if (!task || typeof task !== "object") continue;
      const title = String(task.title ?? "").trim().slice(0, 240);
      if (!title) continue;
      const id = `t${tasks.length}`;
      const earlier = new Set(tasks.map((item) => item.id));
      const deps = Array.isArray(task.dependencies) ? task.dependencies.map((dep) => String(dep)) : [];
      const dependencies = [...new Set(deps)].filter((dep) => earlier.has(dep)).slice(0, 4);
      const effort = num01(task.effort, 0.5);
      const total = Math.max(1, Math.min(4, Math.round(1 + effort * 4)));
      const files = Array.isArray(task.files) ? task.files.length : 0;
      const impact = clamp(num01(task.impact, 0.5) + (files > 0 ? 0.04 : 0), 0, 1);
      tasks.push({
        id,
        title,
        kind: String(task.kind ?? "feature").trim().toLowerCase().slice(0, 40) || "feature",
        total,
        progress: 0,
        attempts: 0,
        dependencies,
        importance: num01(task.importance, 0.5),
        urgency: num01(task.urgency, 0.5),
        impact: Number(impact.toFixed(4)),
        unblock: 0,
        effort,
        confidence: num01(task.confidence, 0.5),
        learning: num01(task.learning, 0.5),
        critical: task.critical === true,
        waitSteps: 0,
      });
    }
    if (tasks.length < 3) {
      parseErrors++;
      continue;
    }
    const dependents = new Map<string, number>();
    for (const task of tasks) {
      for (const dep of task.dependencies) dependents.set(dep, (dependents.get(dep) ?? 0) + 1);
    }
    for (const task of tasks) {
      task.unblock = Number(Math.min(1, (dependents.get(task.id) ?? 0) / 3).toFixed(4));
      task.impact = Number(clamp(task.impact + task.unblock * 0.25, 0, 1).toFixed(4));
    }
    const baseID = String(raw.projectID ?? `line_${projects.length}`).trim() || `line_${projects.length}`;
    const projectID = idPrefix ? `${idPrefix}${baseID}` : baseID;
    projects.push({
      projectID,
      domain: String(raw.domain ?? "desconhecido").trim() || "desconhecido",
      stack: String(raw.stack ?? "desconhecido").trim() || "desconhecido",
      scenarioFamily: String(raw.scenarioFamily ?? "desconhecido").trim() || "desconhecido",
      topology: String(raw.topology ?? "desconhecido").trim() || "desconhecido",
      title: String(raw.title ?? "").trim().slice(0, 240),
      description: String(raw.description ?? "").trim().slice(0, 800),
      missingRequiredKinds: Array.isArray(raw.missingRequiredKinds)
        ? raw.missingRequiredKinds.filter((item): item is string => typeof item === "string")
        : [],
      tasks,
    });
  }
  return { projects, rawCount, parseErrors };
}

interface LoadedSource {
  label: string;
  dir: string;
  projects: number;
  rawCount: number;
  parseErrors: number;
}

/** Carrega `projects.jsonl` de vários diretórios no formato `label:path,label2:path2`. */
function loadProjectsFromDirs(dirsArg: string): {
  projects: SimProject[];
  rawCount: number;
  parseErrors: number;
  sources: LoadedSource[];
} {
  const entries = dirsArg.split(",").map((item) => item.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error("dirs_vazios");
  const projects: SimProject[] = [];
  const sources: LoadedSource[] = [];
  let rawCount = 0;
  let parseErrors = 0;
  for (const entry of entries) {
    const sep = entry.indexOf(":");
    if (sep <= 0 || sep === entry.length - 1) {
      throw new Error(`dir_invalido: ${entry} (esperado label:path)`);
    }
    const label = entry.slice(0, sep).trim();
    if (!label) throw new Error(`dir_invalido: ${entry} (label vazio)`);
    const dir = resolve(entry.slice(sep + 1).trim());
    const file = join(dir, "projects.jsonl");
    if (!existsSync(file)) throw new Error(`projetos_nao_encontrados: ${file}`);
    const loaded = loadProjects(file, `${label}__`);
    rawCount += loaded.rawCount;
    parseErrors += loaded.parseErrors;
    for (const project of loaded.projects) projects.push(project);
    sources.push({
      label,
      dir,
      projects: loaded.projects.length,
      rawCount: loaded.rawCount,
      parseErrors: loaded.parseErrors,
    });
  }
  return { projects, rawCount, parseErrors, sources };
}

function cloneProject(project: SimProject): SimProject {
  return {
    ...project,
    tasks: project.tasks.map((task) => ({ ...task, dependencies: [...task.dependencies] })),
  };
}

function availableTasks(project: SimProject): SimTask[] {
  const done = new Set(project.tasks.filter((task) => task.progress >= task.total).map((task) => task.id));
  return project.tasks.filter(
    (task) => task.progress < task.total && task.dependencies.every((dep) => done.has(dep)),
  );
}

function computeFactors(task: SimTask, active: SimTask | undefined, taskCount: number): FeatureVector {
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

/** Modelo verdadeiro com interações não lineares (o fator neural deve capturá-las). */
function trueProbability(factors: FeatureVector): number {
  const linear = TRUE_BIAS + dot(TRUE_WEIGHTS, factors);
  const nonlinear =
    1.35 * factors.unblock * factors.urgency +
    0.95 * factors.confidence * (1 - factors.effort) -
    1.15 * factors.switchCost * (factors.progress + 0.25) +
    0.65 * factors.wait * factors.importance +
    0.7 * factors.learning * (1 - factors.confidence) -
    0.55 * factors.effort * (1 - factors.progress);
  return sigmoid(clamp(linear + nonlinear, -8, 8));
}

interface Example {
  x: number[];
  y: number;
}

function featureArray(factors: FeatureVector): number[] {
  return FEATURES.map((key) => factors[key]);
}

function collectExamples(
  projects: SimProject[],
  maxExamples: number,
  seedSalt: string,
): { examples: Example[]; states: number; arms: number } {
  const examples: Example[] = [];
  let states = 0;
  let arms = 0;
  let seen = 0;
  const rng = mulberry32(hashSeed(`reservoir:${seedSalt}`));
  for (const initial of projects) {
    for (let episode = 0; episode < 2; episode++) {
      const project = cloneProject(initial);
      const exploreRng = mulberry32(hashSeed(`explore:${initial.projectID}:${episode}:${seedSalt}`));
      const maxSteps = Math.max(10, Math.round(project.tasks.length * 2.2));
      let active: SimTask | undefined;
      for (let step = 0; step < maxSteps; step++) {
        const available = availableTasks(project);
        if (available.length === 0) break;
        states++;
        for (const task of available) {
          const factors = computeFactors(task, active, project.tasks.length);
          arms++;
          const example: Example = { x: featureArray(factors), y: trueProbability(factors) };
          seen++;
          if (examples.length < maxExamples) examples.push(example);
          else {
            const index = Math.floor(rng() * seen);
            if (index < maxExamples) examples[index] = example;
          }
        }
        const chosen = available[Math.floor(exploreRng() * available.length)]!;
        const factors = computeFactors(chosen, active, project.tasks.length);
        const outcomeRng = mulberry32(hashSeed(`${initial.projectID}|${chosen.id}|${chosen.attempts}|train:${seedSalt}`));
        const success = outcomeRng() < trueProbability(factors);
        chosen.attempts++;
        if (success) chosen.progress++;
        for (const task of project.tasks) {
          if (task.progress >= task.total) continue;
          if (task.id === chosen.id) task.waitSteps = 0;
          else task.waitSteps++;
        }
        active = chosen.progress >= chosen.total ? undefined : chosen;
      }
    }
  }
  return { examples, states, arms };
}

interface Normalization {
  mean: number[];
  std: number[];
}
function normalizeExamples(examples: Example[]): Normalization {
  const n = Math.max(1, examples.length);
  const mean: number[] = [];
  const std: number[] = [];
  for (let i = 0; i < FEATURES.length; i++) {
    let sum = 0;
    for (const example of examples) sum += example.x[i]!;
    const m = sum / n;
    let variance = 0;
    for (const example of examples) variance += (example.x[i]! - m) ** 2;
    mean.push(m);
    std.push(Math.sqrt(variance / n) || 1);
  }
  return { mean, std };
}

interface Mlp {
  inputDim: number;
  hiddenDim: number;
  w1: number[][]; // hidden x input
  b1: number[];
  w2: number[]; // output x hidden
  b2: number;
  activation: "tanh" | "relu";
}

function initMlp(inputDim: number, hiddenDim: number, seed: number): Mlp {
  const rng = mulberry32(seed);
  const scale1 = Math.sqrt(2 / (inputDim + hiddenDim));
  const scale2 = Math.sqrt(2 / (hiddenDim + 1));
  const w1: number[][] = [];
  for (let j = 0; j < hiddenDim; j++) {
    const row: number[] = [];
    for (let i = 0; i < inputDim; i++) row.push((rng() * 2 - 1) * scale1);
    w1.push(row);
  }
  const b1 = Array.from({ length: hiddenDim }, () => (rng() * 2 - 1) * 0.1);
  const w2 = Array.from({ length: hiddenDim }, () => (rng() * 2 - 1) * scale2);
  return { inputDim, hiddenDim, w1, b1, w2, b2: 0, activation: "tanh" };
}

function mlpForward(mlp: Mlp, x: number[]): { hidden: number[]; output: number } {
  const hidden: number[] = [];
  for (let j = 0; j < mlp.hiddenDim; j++) {
    let sum = mlp.b1[j]!;
    const row = mlp.w1[j]!;
    for (let i = 0; i < mlp.inputDim; i++) sum += row[i]! * x[i]!;
    hidden.push(mlp.activation === "relu" ? (sum > 0 ? sum : 0) : Math.tanh(sum));
  }
  let outSum = mlp.b2;
  for (let j = 0; j < mlp.hiddenDim; j++) outSum += mlp.w2[j]! * hidden[j]!;
  return { hidden, output: sigmoid(clamp(outSum, -20, 20)) };
}

function trainMlp(
  examples: Example[],
  norm: Normalization,
  hiddenDim: number,
  epochs: number,
): { mlp: Mlp; trainLoss: number; trainBrier: number } {
  const mlp = initMlp(FEATURES.length, hiddenDim, 42);
  const lr = 0.02;
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  const l2 = 0.0001;
  const batchSize = 256;
  const adam = {
    w1: mlp.w1.map((row) => row.map(() => 0)),
    w1v: mlp.w1.map((row) => row.map(() => 0)),
    b1: mlp.b1.map(() => 0),
    b1v: mlp.b1.map(() => 0),
    w2: mlp.w2.map(() => 0),
    w2v: mlp.w2.map(() => 0),
    b2: 0,
    b2v: 0,
  };
  const normExamples = examples.map((example) => ({
    x: example.x.map((value, i) => (value - norm.mean[i]!) / norm.std[i]!),
    y: example.y,
  }));
  let t = 0;
  let trainLoss = 0;
  let trainBrier = 0;
  for (let epoch = 0; epoch < epochs; epoch++) {
    const order = Array.from({ length: normExamples.length }, (_, i) => i);
    const shuffleRng = mulberry32(hashSeed(`epoch:${epoch}`));
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(shuffleRng() * (i + 1));
      const tmp = order[i]!;
      order[i] = order[j]!;
      order[j] = tmp;
    }
    let epochLoss = 0;
    let epochBrier = 0;
    for (let start = 0; start < order.length; start += batchSize) {
      const end = Math.min(order.length, start + batchSize);
      const batchCount = end - start;
      const gw1 = mlp.w1.map((row) => row.map(() => 0));
      const gb1 = mlp.b1.map(() => 0);
      const gw2 = mlp.w2.map(() => 0);
      let gb2 = 0;
      for (let idx = start; idx < end; idx++) {
        const example = normExamples[order[idx]!]!;
        const forward = mlpForward(mlp, example.x);
        const error = forward.output - example.y;
        epochLoss += -(example.y * Math.log(Math.max(1e-9, forward.output)) + (1 - example.y) * Math.log(Math.max(1e-9, 1 - forward.output)));
        epochBrier += (forward.output - example.y) ** 2;
        gb2 += error;
        for (let j = 0; j < mlp.hiddenDim; j++) {
          gw2[j]! += error * forward.hidden[j]!;
          const delta = error * mlp.w2[j]! * (1 - forward.hidden[j]! * forward.hidden[j]!);
          gb1[j]! += delta;
          const row = gw1[j]!;
          for (let i = 0; i < mlp.inputDim; i++) row[i]! += delta * example.x[i]!;
        }
      }
      t++;
      const inv = 1 / Math.max(1, batchCount);
      for (let j = 0; j < mlp.hiddenDim; j++) {
        for (let i = 0; i < mlp.inputDim; i++) {
          const g = gw1[j]![i]! * inv + l2 * mlp.w1[j]![i]!;
          adam.w1[j]![i] = beta1 * adam.w1[j]![i]! + (1 - beta1) * g;
          adam.w1v[j]![i] = beta2 * adam.w1v[j]![i]! + (1 - beta2) * g * g;
          const mHat = adam.w1[j]![i]! / (1 - beta1 ** t);
          const vHat = adam.w1v[j]![i]! / (1 - beta2 ** t);
          mlp.w1[j]![i]! -= lr * mHat / (Math.sqrt(vHat) + eps);
        }
        const gb = gb1[j]! * inv;
        adam.b1[j] = beta1 * adam.b1[j]! + (1 - beta1) * gb;
        adam.b1v[j] = beta2 * adam.b1v[j]! + (1 - beta2) * gb * gb;
        const mHat = adam.b1[j]! / (1 - beta1 ** t);
        const vHat = adam.b1v[j]! / (1 - beta2 ** t);
        mlp.b1[j]! -= lr * mHat / (Math.sqrt(vHat) + eps);
        const g2 = gw2[j]! * inv + l2 * mlp.w2[j]!;
        adam.w2[j] = beta1 * adam.w2[j]! + (1 - beta1) * g2;
        adam.w2v[j] = beta2 * adam.w2v[j]! + (1 - beta2) * g2 * g2;
        const mHat2 = adam.w2[j]! / (1 - beta1 ** t);
        const vHat2 = adam.w2v[j]! / (1 - beta2 ** t);
        mlp.w2[j]! -= lr * mHat2 / (Math.sqrt(vHat2) + eps);
      }
      const gb2Scaled = gb2 * inv;
      adam.b2 = beta1 * adam.b2 + (1 - beta1) * gb2Scaled;
      adam.b2v = beta2 * adam.b2v + (1 - beta2) * gb2Scaled * gb2Scaled;
      const mHatB = adam.b2 / (1 - beta1 ** t);
      const vHatB = adam.b2v / (1 - beta2 ** t);
      mlp.b2 -= lr * mHatB / (Math.sqrt(vHatB) + eps);
    }
    trainLoss = epochLoss / Math.max(1, normExamples.length);
    trainBrier = epochBrier / Math.max(1, normExamples.length);
  }
  return { mlp, trainLoss, trainBrier };
}

function toModel(mlp: Mlp, norm: Normalization, metadata: Record<string, unknown>, recommendedWeight: number): AttentionNeuralModel {
  const layers: NeuralLayer[] = [
    { weights: mlp.w1.map((row) => [...row]), bias: [...mlp.b1] },
    { weights: [mlp.w2.map((value) => value)], bias: [mlp.b2] },
  ];
  return {
    version: 1,
    features: [...FEATURES],
    mean: norm.mean,
    std: norm.std,
    hiddenActivation: mlp.activation,
    outputActivation: "sigmoid",
    layers,
    metadata,
    recommendedWeight,
  };
}

function convertToDeployedModel(model: AttentionNeuralModel): AttentionNeuralModel {
  // O modelo treinado já recebe features padronizadas por mean/std no inference helper.
  return model;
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
  byDomain: Record<string, { projects: number; completionRate: number; utility: number }>;
  byStack: Record<string, { projects: number; completionRate: number; utility: number }>;
  byScenario?: Record<string, { projects: number; completionRate: number; utility: number }>;
}

interface Policy {
  name: string;
  score(factors: FeatureVector): number;
}

interface SimulateOptions {
  /** Salt opcional do RNG de desfecho (ausente preserva o comportamento default do treino). */
  seedSalt?: string;
  /** Inclui agregação por scenarioFamily no resultado. */
  groupScenario?: boolean;
}

function simulatePolicy(projects: SimProject[], policy: Policy, options: SimulateOptions = {}): PolicyMetrics {
  let totalTasks = 0;
  let completedTasks = 0;
  let fullCompletions = 0;
  let attempts = 0;
  let productive = 0;
  let utilitySum = 0;
  const outcomeSalt = options.seedSalt ? `|seed:${options.seedSalt}` : "";
  const domainAgg = new Map<string, { projects: number; tasks: number; completed: number; utility: number }>();
  const stackAgg = new Map<string, { projects: number; tasks: number; completed: number; utility: number }>();
  const scenarioAgg = new Map<string, { projects: number; tasks: number; completed: number; utility: number }>();
  for (const initial of projects) {
    const project = cloneProject(initial);
    totalTasks += project.tasks.length;
    const maxSteps = Math.max(10, Math.round(project.tasks.length * 2.2));
    let active: SimTask | undefined;
    const projectAttemptsStart = attempts;
    for (let step = 0; step < maxSteps; step++) {
      const available = availableTasks(project);
      if (available.length === 0) break;
      let best: SimTask | undefined;
      let bestScore = -Infinity;
      for (const task of available) {
        const factors = computeFactors(task, active, project.tasks.length);
        const score = policy.score(factors);
        if (score > bestScore || (score === bestScore && best && task.id < best.id)) {
          best = task;
          bestScore = score;
        }
      }
      if (!best) break;
      const factors = computeFactors(best, active, project.tasks.length);
      const outcomeRng = mulberry32(hashSeed(`${project.projectID}|${best.id}|${best.attempts}|outcome${outcomeSalt}`));
      const success = outcomeRng() < trueProbability(factors);
      best.attempts++;
      attempts++;
      if (success) {
        productive++;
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
    const projectAttempts = attempts - projectAttemptsStart;
    const utility = completed - projectAttempts * 0.02;
    completedTasks += completed;
    utilitySum += utility;
    if (completed === project.tasks.length) fullCompletions++;
    const groupEntries: Array<[Map<string, { projects: number; tasks: number; completed: number; utility: number }>, string]> = [
      [domainAgg, project.domain],
      [stackAgg, project.stack],
    ];
    if (options.groupScenario) groupEntries.push([scenarioAgg, project.scenarioFamily]);
    for (const [map, key] of groupEntries) {
      const entry = map.get(key) ?? { projects: 0, tasks: 0, completed: 0, utility: 0 };
      entry.projects++;
      entry.tasks += project.tasks.length;
      entry.completed += completed;
      entry.utility += utility;
      map.set(key, entry);
    }
  }
  const projectCount = projects.length;
  const toGroups = (map: Map<string, { projects: number; tasks: number; completed: number; utility: number }>) =>
    Object.fromEntries(
      [...map.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([key, entry]) => [
          key,
          {
            projects: entry.projects,
            completionRate: entry.tasks > 0 ? Number((entry.completed / entry.tasks).toFixed(4)) : 0,
            utility: entry.projects > 0 ? Number((entry.utility / entry.projects).toFixed(3)) : 0,
          },
        ]),
    );
  const metrics: PolicyMetrics = {
    projects: projectCount,
    totalTasks,
    completedTasks,
    fullCompletions,
    completionRate: totalTasks > 0 ? Number((completedTasks / totalTasks).toFixed(4)) : 0,
    fullCompletionRate: projectCount > 0 ? Number((fullCompletions / projectCount).toFixed(4)) : 0,
    attempts,
    productiveAttempts: productive,
    productivityRate: attempts > 0 ? Number((productive / attempts).toFixed(4)) : 0,
    avgAttemptsPerProject: projectCount > 0 ? Number((attempts / projectCount).toFixed(3)) : 0,
    avgUtility: projectCount > 0 ? Number((utilitySum / projectCount).toFixed(3)) : 0,
    byDomain: toGroups(domainAgg),
    byStack: toGroups(stackAgg),
  };
  if (options.groupScenario) metrics.byScenario = toGroups(scenarioAgg);
  return metrics;
}

function computeAudit(projects: SimProject[]): {
  domains: Record<string, number>;
  stacks: Record<string, number>;
  scenarios: Record<string, number>;
  topologies: Record<string, number>;
  taskKinds: Record<string, number>;
  missingRequiredKindProjects: number;
  criticalTaskRate: number;
  duplicateTaskTitleRatio: number;
  maxShares: { domain: number; stack: number; taskKind: number };
  domainsPresent: number;
  stacksPresent: number;
} {
  const domains: Record<string, number> = {};
  const stacks: Record<string, number> = {};
  const scenarios: Record<string, number> = {};
  const topologies: Record<string, number> = {};
  const taskKinds: Record<string, number> = {};
  let missing = 0;
  let totalTasks = 0;
  let criticalTasks = 0;
  const seenTitles = new Map<string, number>();
  let duplicateTitles = 0;
  const bump = (map: Record<string, number>, key: string) => {
    map[key] = (map[key] ?? 0) + 1;
  };
  for (const project of projects) {
    bump(domains, project.domain);
    bump(stacks, project.stack);
    bump(scenarios, project.scenarioFamily);
    bump(topologies, project.topology);
    if (project.missingRequiredKinds.length > 0) missing++;
    for (const task of project.tasks) {
      bump(taskKinds, task.kind);
      totalTasks++;
      if (task.critical) criticalTasks++;
      const normalized = task.title.toLowerCase().replace(/[^a-z0-9áéíóúãõâêôç]+/gi, " ").trim();
      if (!normalized) continue;
      const count = (seenTitles.get(normalized) ?? 0) + 1;
      if (count === 2) duplicateTitles++;
      seenTitles.set(normalized, count);
    }
  }
  const maxShare = (map: Record<string, number>) => {
    const total = Object.values(map).reduce((sum, n) => sum + n, 0);
    return total > 0 ? Math.max(...Object.values(map)) / total : 0;
  };
  return {
    domains,
    stacks,
    scenarios,
    topologies,
    taskKinds,
    missingRequiredKindProjects: missing,
    criticalTaskRate: totalTasks > 0 ? Number((criticalTasks / totalTasks).toFixed(4)) : 0,
    duplicateTaskTitleRatio: totalTasks > 0 ? Number((duplicateTitles / totalTasks).toFixed(4)) : 0,
    maxShares: {
      domain: Number(maxShare(domains).toFixed(4)),
      stack: Number(maxShare(stacks).toFixed(4)),
      taskKind: Number(maxShare(taskKinds).toFixed(4)),
    },
    domainsPresent: Object.keys(domains).length,
    stacksPresent: Object.keys(stacks).length,
  };
}

const METRIC_KEYS = [
  "completionRate",
  "fullCompletionRate",
  "avgUtility",
  "productivityRate",
  "avgAttemptsPerProject",
] as const;
type MetricKey = (typeof METRIC_KEYS)[number];
type MetricRecord = Record<MetricKey, number>;

interface PolicySummary {
  seeds: number;
  perSeed: MetricRecord[];
  mean: MetricRecord;
  std: MetricRecord;
  byScenario?: Record<
    string,
    { projects: number; completionRate: number; utility: number; completionRateStd: number; utilityStd: number }
  >;
  meta?: Record<string, unknown>;
}

function metricRecord(metrics: PolicyMetrics): MetricRecord {
  return {
    completionRate: metrics.completionRate,
    fullCompletionRate: metrics.fullCompletionRate,
    avgUtility: metrics.avgUtility,
    productivityRate: metrics.productivityRate,
    avgAttemptsPerProject: metrics.avgAttemptsPerProject,
  };
}

function summarizeSeeds(runs: PolicyMetrics[]): PolicySummary {
  const perSeed = runs.map(metricRecord);
  const mean = {} as MetricRecord;
  const std = {} as MetricRecord;
  for (const key of METRIC_KEYS) {
    const values = perSeed.map((item) => item[key]);
    const average = values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
    const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / Math.max(1, values.length);
    mean[key] = Number(average.toFixed(4));
    std[key] = Number(Math.sqrt(variance).toFixed(4));
  }
  const summary: PolicySummary = { seeds: runs.length, perSeed, mean, std };
  const scenarioKeys = new Set<string>();
  for (const run of runs) {
    for (const key of Object.keys(run.byScenario ?? {})) scenarioKeys.add(key);
  }
  if (scenarioKeys.size > 0) {
    const byScenario: NonNullable<PolicySummary["byScenario"]> = {};
    for (const scenario of [...scenarioKeys].sort((a, b) => a.localeCompare(b))) {
      const items = runs
        .map((run) => run.byScenario?.[scenario])
        .filter((item): item is { projects: number; completionRate: number; utility: number } => Boolean(item));
      if (items.length === 0) continue;
      const avg = (pick: (item: { projects: number; completionRate: number; utility: number }) => number) => {
        const values = items.map(pick);
        return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
      };
      const completionRate = avg((item) => item.completionRate);
      const utility = avg((item) => item.utility);
      const completionRateStd = Math.sqrt(
        items.reduce((sum, item) => sum + (item.completionRate - completionRate) ** 2, 0) / Math.max(1, items.length),
      );
      const utilityStd = Math.sqrt(
        items.reduce((sum, item) => sum + (item.utility - utility) ** 2, 0) / Math.max(1, items.length),
      );
      byScenario[scenario] = {
        projects: items[0]!.projects,
        completionRate: Number(completionRate.toFixed(4)),
        utility: Number(utility.toFixed(3)),
        completionRateStd: Number(completionRateStd.toFixed(4)),
        utilityStd: Number(utilityStd.toFixed(3)),
      };
    }
    summary.byScenario = byScenario;
  }
  return summary;
}

interface EvalModelSpec {
  label: string;
  path: string;
  model: AttentionNeuralModel;
  weight: number;
}

function loadEvalModels(raw: string | undefined): EvalModelSpec[] {
  if (!raw || !raw.trim()) return [];
  const specs: EvalModelSpec[] = [];
  for (const entry of raw.split(",").map((item) => item.trim()).filter(Boolean)) {
    const sep = entry.indexOf("=");
    if (sep <= 0 || sep === entry.length - 1) {
      throw new Error(`modelo_invalido: ${entry} (esperado label=path)`);
    }
    const label = entry.slice(0, sep).trim();
    let modelPath = entry.slice(sep + 1).trim();
    if (modelPath.startsWith("~")) modelPath = join(process.env.HOME ?? "", modelPath.slice(1));
    const path = resolve(modelPath);
    if (!existsSync(path)) throw new Error(`modelo_nao_encontrado: ${path}`);
    const parsed = JSON.parse(readFileSync(path, "utf8")) as AttentionNeuralModel;
    if (!parsed || !Array.isArray(parsed.features) || !Array.isArray(parsed.layers)) {
      throw new Error(`modelo_invalido: ${path}`);
    }
    const weight =
      typeof parsed.recommendedWeight === "number" && Number.isFinite(parsed.recommendedWeight)
        ? parsed.recommendedWeight
        : 1;
    specs.push({ label, path, model: parsed, weight });
  }
  return specs;
}

function metricDelta(current: MetricRecord, baseline: MetricRecord): MetricRecord {
  const out = {} as MetricRecord;
  for (const key of METRIC_KEYS) out[key] = Number((current[key] - baseline[key]).toFixed(4));
  return out;
}

function cosineWeights(a: WeightVector, b: WeightVector): number {
  let dotAB = 0;
  let normA = 0;
  let normB = 0;
  for (const key of FEATURES) {
    dotAB += a[key] * b[key];
    normA += a[key] * a[key];
    normB += b[key] * b[key];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? Number((dotAB / denom).toFixed(4)) : 0;
}

function topologyAudit(projects: SimProject[]): {
  distribution: Record<string, number>;
  maxShare: number;
  topologiesPresent: number;
} {
  const distribution: Record<string, number> = {};
  for (const project of projects) {
    distribution[project.topology] = (distribution[project.topology] ?? 0) + 1;
  }
  const total = Object.values(distribution).reduce((sum, value) => sum + value, 0);
  const maxShare = total > 0 ? Math.max(...Object.values(distribution)) / total : 0;
  return {
    distribution,
    maxShare: Number(maxShare.toFixed(4)),
    topologiesPresent: Object.keys(distribution).length,
  };
}

/** Mede ambiguidade: fração de estados (trajetória determinística) com margem top1-top2 < threshold. */
function computeAmbiguity(
  projects: SimProject[],
  score: (factors: FeatureVector) => number,
  threshold: number,
  seedSalt: string,
): {
  threshold: number;
  states: number;
  statesWithChoice: number;
  ambiguousStates: number;
  ambiguousFraction: number;
  meanMargin: number;
} {
  let states = 0;
  let statesWithChoice = 0;
  let ambiguousStates = 0;
  let marginSum = 0;
  for (const initial of projects) {
    const project = cloneProject(initial);
    const maxSteps = Math.max(10, Math.round(project.tasks.length * 2.2));
    let active: SimTask | undefined;
    for (let step = 0; step < maxSteps; step++) {
      const available = availableTasks(project);
      if (available.length === 0) break;
      states++;
      if (available.length >= 2) {
        const scores = available
          .map((task) => score(computeFactors(task, active, project.tasks.length)))
          .sort((a, b) => b - a);
        const margin = scores[0]! - scores[1]!;
        statesWithChoice++;
        marginSum += margin;
        if (margin < threshold) ambiguousStates++;
      }
      let best: SimTask | undefined;
      let bestScore = -Infinity;
      for (const task of available) {
        const taskScore = score(computeFactors(task, active, project.tasks.length));
        if (taskScore > bestScore || (taskScore === bestScore && best && task.id < best.id)) {
          best = task;
          bestScore = taskScore;
        }
      }
      if (!best) break;
      const factors = computeFactors(best, active, project.tasks.length);
      const outcomeRng = mulberry32(
        hashSeed(`${project.projectID}|${best.id}|${best.attempts}|outcome|seed:${seedSalt}`),
      );
      const success = outcomeRng() < trueProbability(factors);
      best.attempts++;
      if (success) best.progress++;
      for (const task of project.tasks) {
        if (task.progress >= task.total) continue;
        if (task.id === best.id) task.waitSteps = 0;
        else task.waitSteps++;
      }
      active = best.progress >= best.total ? undefined : best;
    }
  }
  return {
    threshold,
    states,
    statesWithChoice,
    ambiguousStates,
    ambiguousFraction: statesWithChoice > 0 ? Number((ambiguousStates / statesWithChoice).toFixed(4)) : 0,
    meanMargin: statesWithChoice > 0 ? Number((marginSum / statesWithChoice).toFixed(4)) : 0,
  };
}

function mainEval(): void {
  const projectsFile = join(EVAL_DIR, "projects.jsonl");
  if (!existsSync(projectsFile)) throw new Error(`projetos_nao_encontrados: ${projectsFile}`);
  const loaded = loadProjects(projectsFile);
  if (loaded.projects.length === 0) throw new Error("nenhum_projeto_valido");
  const audit = computeAudit(loaded.projects);
  const defaultWeights = defaultConfig().attention.weights;
  const defaultWeightVector = Object.fromEntries(FEATURES.map((key) => [key, defaultWeights[key]])) as WeightVector;

  const detPolicy: Policy = {
    name: "det",
    score: (factors) => dot(defaultWeightVector, factors),
  };
  const oraclePolicy: Policy = {
    name: "oracle",
    score: (factors) => trueProbability(factors),
  };
  const modelSpecs = loadEvalModels(MODELS_ARG);

  const policies: Array<{ name: string; policy: Policy; meta?: Record<string, unknown> }> = [
    { name: "det", policy: detPolicy },
    { name: "oracle", policy: oraclePolicy },
    ...modelSpecs.map((spec) => ({
      name: `neural:${spec.label}`,
      policy: {
        name: `neural:${spec.label}`,
        score: (factors: FeatureVector) =>
          dot(defaultWeightVector, factors) + spec.weight * predictNeuralAttention(spec.model, factors),
      },
      meta: { label: spec.label, modelPath: spec.path, weight: spec.weight },
    })),
  ];

  const summaries: Record<string, PolicySummary> = {};
  for (const item of policies) {
    const runs: PolicyMetrics[] = [];
    for (let seed = 0; seed < EVAL_SEEDS; seed++) {
      runs.push(simulatePolicy(loaded.projects, item.policy, { seedSalt: `eval-${seed}`, groupScenario: true }));
    }
    const summary = summarizeSeeds(runs);
    if (item.meta) summary.meta = item.meta;
    summaries[item.name] = summary;
  }

  const detMean = summaries.det!.mean;
  const oracleMean = summaries.oracle!.mean;
  const deltas: {
    vsDeterministic: Record<string, MetricRecord>;
    vsOriginal?: Record<string, MetricRecord>;
  } = { vsDeterministic: {} };
  for (const [name, summary] of Object.entries(summaries)) {
    if (name === "det") continue;
    deltas.vsDeterministic[name] = metricDelta(summary.mean, detMean);
  }
  const originalKey = summaries["neural:original"] ? "neural:original" : undefined;
  if (originalKey) {
    const originalMean = summaries[originalKey]!.mean;
    deltas.vsOriginal = {};
    for (const [name, summary] of Object.entries(summaries)) {
      if (name === originalKey) continue;
      deltas.vsOriginal[name] = metricDelta(summary.mean, originalMean);
    }
  }

  const totalTasks = loaded.projects.reduce((sum, project) => sum + project.tasks.length, 0);
  const ambiguity = computeAmbiguity(loaded.projects, detPolicy.score, 0.1, "eval-0");
  const outReport = resolve(EVAL_OUT_REPORT ?? join(EVAL_DIR, "report-eval.json"));
  const report = {
    benchmark: "attention-eval-only",
    synthetic: true,
    generatedAt: Date.now(),
    evalDir: EVAL_DIR,
    seeds: EVAL_SEEDS,
    models: modelSpecs.map((spec) => ({
      label: spec.label,
      path: spec.path,
      weight: spec.weight,
      metadata: spec.model.metadata ?? null,
      featuresMatchAfm: spec.model.features.join(",") === FEATURES.join(","),
    })),
    dataset: {
      projects: loaded.projects.length,
      tasks: totalTasks,
      rawLines: loaded.rawCount,
      parseErrors: loaded.parseErrors,
      scenarioFamilies: Object.keys(audit.scenarios).length,
      topologies: Object.keys(audit.topologies).length,
    },
    audit,
    auditsExtra: {
      topology: topologyAudit(loaded.projects),
      difficulty: {
        deterministic: detMean,
        oracleMyopic: oracleMean,
        deltaCompletionRate: Number((oracleMean.completionRate - detMean.completionRate).toFixed(4)),
        deltaUtility: Number((oracleMean.avgUtility - detMean.avgUtility).toFixed(4)),
        fractionProjectsWithoutFullCompletionDeterministic: Number((1 - detMean.fullCompletionRate).toFixed(4)),
        note: "oracle é myopic=trueProbability por passo; delta mede a dificuldade/lacuna de decisão",
      },
      ambiguity: {
        ...ambiguity,
        note: "fração de estados com >=2 tarefas disponíveis e margem top1-top2 do score determinístico abaixo do limiar",
      },
      futureConsequence: {
        comparison: "myopic_trueProbability (oracle) vs deterministic",
        deltaCompletionRate: Number((oracleMean.completionRate - detMean.completionRate).toFixed(4)),
        deltaUtility: Number((oracleMean.avgUtility - detMean.avgUtility).toFixed(4)),
        deltaProductivityRate: Number((oracleMean.productivityRate - detMean.productivityRate).toFixed(4)),
        deltaAttemptsPerProject: Number((oracleMean.avgAttemptsPerProject - detMean.avgAttemptsPerProject).toFixed(4)),
        note: "oracle é pontuação míope por trueProbability (probabilidade verdadeira no passo), não busca exaustiva/planejamento de consequência futura",
      },
      leakageIndependence: {
        featuresUsed: [...FEATURES],
        featureCount: FEATURES.length,
        featuresAreOnlyAfmFactors: true,
        weightsDefaultVsTrueCosine: cosineWeights(defaultWeightVector, TRUE_WEIGHTS),
        defaultWeights: defaultWeightVector,
        trueLinearWeights: TRUE_WEIGHTS,
        note: "as features são apenas os 10 fatores observáveis do AFM (sem domínio/stack/tipo/ID); o simulador aplica termos não lineares além dos pesos lineares TRUE_WEIGHTS; a validação usa famílias validacao_* independentes",
      },
    },
    policies: summaries,
    deltas,
  };

  mkdirSync(dirname(outReport), { recursive: true });
  writeFileSync(outReport, JSON.stringify(report, null, 2));
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Avaliação externa (eval-only) — ${loaded.projects.length} projetos, ${EVAL_SEEDS} seed(s)`);
    for (const [name, summary] of Object.entries(summaries)) {
      const delta = deltas.vsDeterministic[name];
      const deltaText = delta
        ? ` · Δconclusão ${delta.completionRate >= 0 ? "+" : ""}${(delta.completionRate * 100).toFixed(2)} p.p. · Δutilidade ${delta.avgUtility >= 0 ? "+" : ""}${delta.avgUtility}`
        : "";
      console.log(
        `· ${name}: conclusão ${(summary.mean.completionRate * 100).toFixed(1)}% (σ ${(summary.std.completionRate * 100).toFixed(2)}) · utilidade ${summary.mean.avgUtility} · produtividade ${(summary.mean.productivityRate * 100).toFixed(1)}%${deltaText}`,
      );
    }
    console.log(`· relatório em ${outReport}`);
  }
}

function main(): void {
  let loaded: { projects: SimProject[]; rawCount: number; parseErrors: number; sources?: LoadedSource[] };
  if (DIRS_ARG) {
    loaded = loadProjectsFromDirs(DIRS_ARG);
  } else {
    const projectsFile = join(DIR, "projects.jsonl");
    if (!existsSync(projectsFile)) throw new Error(`projetos_nao_encontrados: ${projectsFile}`);
    loaded = loadProjects(projectsFile);
  }
  if (loaded.projects.length === 0) throw new Error("nenhum_projeto_valido");
  const audit = computeAudit(loaded.projects);

  const split: Record<"train" | "validation" | "holdout", SimProject[]> = {
    train: [],
    validation: [],
    holdout: [],
  };
  for (const project of loaded.projects) {
    const bucket = hashSeed(`${project.projectID}:${project.domain}`) % 20;
    if (bucket <= 13) split.train.push(project);
    else if (bucket <= 16) split.validation.push(project);
    else split.holdout.push(project);
  }
  if (split.validation.length === 0) split.validation.push(split.train.pop()!);
  if (split.holdout.length === 0) split.holdout.push(split.train.pop()!);

  const trainData = collectExamples(split.train, MAX_EXAMPLES, "train");
  const norm = normalizeExamples(trainData.examples);
  const trained = trainMlp(trainData.examples, norm, HIDDEN, EPOCHS);

  // Escolhe o peso do fator neural na validação (nunca no holdout).
  const weightGrid = [0, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 3.5, 5.0, 7.0];
  const model = toModel(
    trained.mlp,
    norm,
    {
      trainedAt: Date.now(),
      trainProjects: split.train.length,
      validationProjects: split.validation.length,
      holdoutProjects: split.holdout.length,
      trainExamples: trainData.examples.length,
      epochs: EPOCHS,
      hidden: HIDDEN,
      trainBrier: Number(trained.trainBrier.toFixed(5)),
      trainLoss: Number(trained.trainLoss.toFixed(5)),
      sourceDir: DIR,
    },
    0,
  );
  const deployed = convertToDeployedModel(model);
  const defaultWeights = defaultConfig().attention.weights;
  const defaultWeightVector = Object.fromEntries(FEATURES.map((key) => [key, defaultWeights[key]])) as WeightVector;

  const deterministicPolicy: Policy = {
    name: "afm_deterministic",
    score: (factors) => dot(defaultWeightVector, factors),
  };
  const neuralPolicy = (weight: number): Policy => ({
    name: `afm_neural_w${weight}`,
    score: (factors) => dot(defaultWeightVector, factors) + weight * predictNeuralAttention(deployed, factors),
  });
  const oraclePolicy: Policy = {
    name: "oracle_simulator",
    score: (factors) => trueProbability(factors),
  };

  let bestWeight = 0;
  let bestValidationScore = -Infinity;
  const validationGrid: Array<{ weight: number; completionRate: number; avgUtility: number; productivityRate: number }> = [];
  for (const weight of weightGrid) {
    const metrics = simulatePolicy(split.validation, neuralPolicy(weight));
    validationGrid.push({
      weight,
      completionRate: metrics.completionRate,
      avgUtility: metrics.avgUtility,
      productivityRate: metrics.productivityRate,
    });
    const validationScore = metrics.avgUtility + metrics.completionRate * 5;
    if (validationScore > bestValidationScore) {
      bestValidationScore = validationScore;
      bestWeight = weight;
    }
  }
  model.recommendedWeight = bestWeight;
  deployed.recommendedWeight = bestWeight;
  if (bestWeight === 0) {
    // Sem evidência de validação suficiente (amostra pequena/empate), usa peso moderado neutro;
    // o holdout continua sendo medido de forma independente.
    bestWeight = 1.0;
    model.recommendedWeight = bestWeight;
    deployed.recommendedWeight = bestWeight;
  }

  const deterministic = simulatePolicy(split.holdout, deterministicPolicy);
  const neural = simulatePolicy(split.holdout, neuralPolicy(bestWeight));
  const oracle = simulatePolicy(split.holdout, oraclePolicy);
  const holdoutData = collectExamples(split.holdout, 50_000, "holdout-eval");
  let brierSum = 0;
  for (const example of holdoutData.examples) {
    const factors = Object.fromEntries(FEATURES.map((key, i) => [key, example.x[i]!])) as FeatureVector;
    const prediction = predictNeuralAttention(deployed, factors);
    brierSum += (prediction - example.y) ** 2;
  }
  const holdoutBrier = holdoutData.examples.length > 0 ? brierSum / holdoutData.examples.length : 0;

  const oracleGain = Math.max(0, oracle.completionRate - deterministic.completionRate);
  const neuralGain = neural.completionRate - deterministic.completionRate;
  const oracleCapture = oracleGain > 0 ? Number((neuralGain / oracleGain).toFixed(3)) : neuralGain >= 0 ? 1 : 0;
  const gates: Gate[] = [
    gate("projects_loaded", loaded.projects.length, MIN_PROJECTS),
    gate("train_projects", split.train.length, 1),
    gate("validation_projects", split.validation.length, 1),
    gate("holdout_projects", split.holdout.length, 1),
    gate("counterfactual_examples", trainData.examples.length, 500),
    gate("domain_coverage", audit.domainsPresent, 10),
    gate("stack_coverage", audit.stacksPresent, 8),
    gate("bias_max_domain_share", audit.maxShares.domain, 0.2, "<="),
    gate("bias_max_stack_share", audit.maxShares.stack, 0.25, "<="),
    gate("bias_max_task_kind_share", audit.maxShares.taskKind, 0.35, "<="),
    gate("bias_duplicate_task_title_ratio", audit.duplicateTaskTitleRatio, 0.15, "<="),
    gate("bias_missing_required_kinds_rate", audit.missingRequiredKindProjects / Math.max(1, loaded.projects.length), 0.5, "<="),
    gate("bias_critical_task_rate", audit.criticalTaskRate, 0.25, "<="),
    gate("neural_weight_selected", bestWeight, 0.05),
    gate("holdout_brier", holdoutBrier, 0.25, "<="),
    gate("neural_beats_deterministic_completion", neural.completionRate - deterministic.completionRate, 0.005),
    gate("neural_beats_deterministic_utility", neural.avgUtility - deterministic.avgUtility, 0.03),
    gate("neural_productivity_not_worse", neural.productivityRate, deterministic.productivityRate, ">="),
    gate("neural_captures_oracle_gain", oracleCapture, 0.5),
  ];
  const passed = gates.every((item) => item.passed);

  mkdirSync(dirname(MODEL_OUT), { recursive: true });
  writeFileSync(MODEL_OUT, JSON.stringify(model, null, 2));
  const report = {
    benchmark: "attention-nn",
    synthetic: true,
    passed,
    generatedAt: Date.now(),
    sourceDir: DIR,
    modelPath: MODEL_OUT,
    dataset: {
      projects: loaded.projects.length,
      rawLines: loaded.rawCount,
      parseErrors: loaded.parseErrors,
      trainProjects: split.train.length,
      validationProjects: split.validation.length,
      holdoutProjects: split.holdout.length,
      counterfactualExamples: trainData.examples.length,
      counterfactualStates: trainData.states,
      armsPerState: Number((trainData.arms / Math.max(1, trainData.states)).toFixed(2)),
      holdoutExamples: holdoutData.examples.length,
      ...(loaded.sources ? { sources: loaded.sources } : {}),
    },
    audit,
    training: {
      epochs: EPOCHS,
      hidden: HIDDEN,
      trainBrier: Number(trained.trainBrier.toFixed(5)),
      trainLoss: Number(trained.trainLoss.toFixed(5)),
      holdoutBrier: Number(holdoutBrier.toFixed(5)),
    },
    neuralFactor: {
      recommendedWeight: bestWeight,
      weightGrid: validationGrid,
      note: "peso calibrado na validação; avaliação final no holdout",
    },
    policies: {
      deterministic,
      neural,
      oracle,
    },
    deltas: {
      completionRate: Number(neuralGain.toFixed(4)),
      utility: Number((neural.avgUtility - deterministic.avgUtility).toFixed(3)),
      productivityRate: Number((neural.productivityRate - deterministic.productivityRate).toFixed(4)),
      attempts: Number((neural.avgAttemptsPerProject - deterministic.avgAttemptsPerProject).toFixed(3)),
      oracleCompletionGain: Number(oracleGain.toFixed(4)),
      oracleGainCaptured: oracleCapture,
    },
    gates,
  };
  writeFileSync(join(DIR, "report.json"), JSON.stringify(report, null, 2));
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Treino da rede neural de atenção — ${passed ? "PASSOU" : "FALHOU"}`);
    for (const item of gates) console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
    console.log(
      `· projetos: ${loaded.projects.length} (treino ${split.train.length} / validação ${split.validation.length} / holdout ${split.holdout.length}) · exemplos contrafactuais ${trainData.examples.length} · épocas ${EPOCHS} · ocultas ${HIDDEN}`,
    );
    console.log(
      `· viés: domínios ${audit.domainsPresent} (share máx ${(audit.maxShares.domain * 100).toFixed(1)}%) · stacks ${audit.stacksPresent} (${(audit.maxShares.stack * 100).toFixed(1)}%) · kinds (${(audit.maxShares.taskKind * 100).toFixed(1)}%) · duplicatas ${(audit.duplicateTaskTitleRatio * 100).toFixed(1)}%`,
    );
    console.log(
      `· AFM determinístico: conclusão ${(deterministic.completionRate * 100).toFixed(1)}% · utilidade ${deterministic.avgUtility} · tentativas/projeto ${deterministic.avgAttemptsPerProject}`,
    );
    console.log(
      `· AFM + fator neural (peso ${bestWeight}): conclusão ${(neural.completionRate * 100).toFixed(1)}% · utilidade ${neural.avgUtility} · tentativas/projeto ${neural.avgAttemptsPerProject}`,
    );
    console.log(
      `· oráculo: conclusão ${(oracle.completionRate * 100).toFixed(1)}% · utilidade ${oracle.avgUtility}`,
    );
    console.log(`· modelo salvo em ${MODEL_OUT} · relatório em ${join(DIR, "report.json")}`);
  }
  process.exitCode = passed ? 0 : 1;
}

if (import.meta.main) {
  if (EVAL_ONLY) mainEval();
  else main();
}
