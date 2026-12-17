import { existsSync, readFileSync, statSync } from "node:fs";
import { expandHome } from "../util.ts";

export interface NeuralLayer {
  weights: number[][];
  bias: number[];
}

export interface AttentionNeuralModel {
  version: 1;
  features: string[];
  mean: number[];
  std: number[];
  hiddenActivation?: "relu" | "tanh";
  outputActivation?: "sigmoid";
  layers: NeuralLayer[];
  metadata?: Record<string, unknown>;
  recommendedWeight?: number;
}

interface CacheEntry {
  path: string;
  mtimeMs: number;
  size: number;
  model: AttentionNeuralModel | undefined;
}

let cache: CacheEntry | undefined;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** NN-01: valida dimensões de uma camada (weights não vazia, bias do tamanho da saída, linhas com input esperado). */
function isValidLayerShape(weights: number[][], bias: number[], expectedInput: number): boolean {
  if (weights.length === 0) return false;
  if (bias.length !== weights.length) return false;
  for (const row of weights) {
    if (row.length !== expectedInput) return false;
  }
  return true;
}

function hasValidShape(model: AttentionNeuralModel): boolean {
  if (!Array.isArray(model.features) || model.features.length === 0) return false;
  if (!Array.isArray(model.mean) || model.mean.length !== model.features.length) return false;
  if (!Array.isArray(model.std) || model.std.length !== model.features.length) return false;
  if (!Array.isArray(model.layers) || model.layers.length === 0) return false;
  let expectedInput = model.features.length;
  for (const layer of model.layers) {
    if (!layer || !Array.isArray(layer.weights) || !Array.isArray(layer.bias)) return false;
    if (!isValidLayerShape(layer.weights, layer.bias, expectedInput)) return false;
    expectedInput = layer.weights.length;
  }
  return true;
}

function validateModel(raw: unknown): AttentionNeuralModel | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  if (!Array.isArray(record.features) || !record.features.every((item) => typeof item === "string")) return undefined;
  const features = record.features as string[];
  if (!Number.isInteger(features.length) || features.length < 1) return undefined;
  if (!Array.isArray(record.mean) || !record.mean.every(isFiniteNumber)) return undefined;
  if (!Array.isArray(record.std) || !record.std.every(isFiniteNumber)) return undefined;
  if (record.mean.length !== features.length || record.std.length !== features.length) return undefined;
  if (!Array.isArray(record.layers) || record.layers.length < 1) return undefined;
  const layers: NeuralLayer[] = [];
  let expectedInput = features.length;
  for (const rawLayer of record.layers) {
    if (!rawLayer || typeof rawLayer !== "object") return undefined;
    const layer = rawLayer as Record<string, unknown>;
    if (!Array.isArray(layer.weights) || !Array.isArray(layer.bias)) return undefined;
    // NN-01: bias e weights não vazios e dimensões compatíveis com a entrada (features ou camada anterior).
    if (layer.bias.length === 0 || !layer.bias.every(isFiniteNumber)) return undefined;
    const weights: number[][] = [];
    for (const row of layer.weights) {
      if (!Array.isArray(row) || row.length === 0 || !row.every(isFiniteNumber)) return undefined;
      weights.push(row as number[]);
    }
    if (!isValidLayerShape(weights, layer.bias as number[], expectedInput)) return undefined;
    layers.push({ weights, bias: layer.bias as number[] });
    expectedInput = weights.length;
  }
  const hiddenActivation = record.hiddenActivation === "relu" ? "relu" : "tanh";
  return {
    version: 1,
    features,
    mean: record.mean as number[],
    std: (record.std as number[]).map((value) => (value === 0 ? 1 : value)),
    hiddenActivation,
    outputActivation: "sigmoid",
    layers,
    metadata:
      record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
        ? (record.metadata as Record<string, unknown>)
        : undefined,
    recommendedWeight: isFiniteNumber(record.recommendedWeight) ? record.recommendedWeight : undefined,
  };
}

/** Carrega o modelo neural de atenção com cache por caminho/mtime; retorna undefined em qualquer falha. */
export function loadAttentionNeuralModel(modelPath: string): AttentionNeuralModel | undefined {
  const path = expandHome(modelPath);
  if (!path || !existsSync(path)) return undefined;
  try {
    const stat = statSync(path);
    if (cache && cache.path === path && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.model;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const model = validateModel(parsed);
    cache = { path, mtimeMs: stat.mtimeMs, size: stat.size, model };
    return model;
  } catch {
    return undefined;
  }
}

function activate(value: number, activation: "relu" | "tanh"): number {
  if (activation === "relu") return value > 0 ? value : 0;
  return Math.tanh(value);
}

/**
 * Avalia o fator neural de atenção em [0,1] a partir dos fatores observáveis do AFM.
 * NN-01: modelo com shape inconsistente não é avaliado com fallback silencioso;
 * retorna o valor neutro documentado 0.5 (mesmo intervalo [0,1]).
 */
export function predictNeuralAttention(model: AttentionNeuralModel, factors: Record<string, number>): number {
  if (!hasValidShape(model)) return 0.5;
  const input = model.features.map((name, index) => {
    const raw = typeof factors[name] === "number" && Number.isFinite(factors[name]) ? factors[name] : 0;
    const std = model.std[index] || 1;
    return (raw - model.mean[index]!) / std;
  });
  let current = input;
  const activation = model.hiddenActivation ?? "tanh";
  for (let layerIndex = 0; layerIndex < model.layers.length; layerIndex++) {
    const layer = model.layers[layerIndex]!;
    const isOutput = layerIndex === model.layers.length - 1;
    const next: number[] = [];
    for (let j = 0; j < layer.weights.length; j++) {
      const row = layer.weights[j]!;
      let sum = layer.bias[j]!;
      for (let i = 0; i < row.length; i++) sum += row[i]! * current[i]!;
      if (isOutput) next.push(1 / (1 + Math.exp(-Math.max(-40, Math.min(40, sum)))));
      else next.push(activate(sum, activation));
    }
    current = next;
  }
  const score = current[0] ?? 0.5;
  return Number(Math.max(0, Math.min(1, score)).toFixed(6));
}
