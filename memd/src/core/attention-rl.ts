import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { now } from "../util.ts";

export interface AttentionRLState {
  projectID: string;
  weights: number[];
  bias: number;
  baseline: number;
  updates: number;
  updatedAt: number;
}

const KEYS = ["importance", "urgency", "impact", "unblock", "effort", "progress", "confidence", "wait", "switchCost", "learning"] as const;
type Factors = Record<string, number>;

function loadState(store: Store, projectID: string): AttentionRLState {
  const row = store.get<{ weights_json: string; bias: number; baseline: number; updates: number; updated_at: number }>(
    "SELECT weights_json, bias, baseline, updates, updated_at FROM attention_rl_state WHERE project_id = ?",
    [projectID],
  );
  if (!row) {
    return { projectID, weights: KEYS.map(() => 0), bias: 0, baseline: 0, updates: 0, updatedAt: 0 };
  }
  let weights: number[] = KEYS.map(() => 0);
  try {
    const parsed = JSON.parse(row.weights_json) as unknown;
    if (Array.isArray(parsed)) weights = KEYS.map((_, i) => (typeof parsed[i] === "number" && Number.isFinite(parsed[i]) ? parsed[i] : 0));
  } catch {}
  return { projectID, weights, bias: row.bias ?? 0, baseline: row.baseline ?? 0, updates: row.updates ?? 0, updatedAt: row.updated_at ?? 0 };
}

function saveState(store: Store, state: AttentionRLState): void {
  const ts = now();
  state.updatedAt = ts;
  store.run(
    `INSERT INTO attention_rl_state(project_id, weights_json, bias, baseline, updates, updated_at)
     VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET weights_json = excluded.weights_json, bias = excluded.bias,
       baseline = excluded.baseline, updates = excluded.updates, updated_at = excluded.updated_at`,
    [state.projectID, JSON.stringify(state.weights), state.bias, state.baseline, state.updates, ts],
  );
}

/** Correção neural online específica do projeto (política residual inicializada em zero). */
export function predictAttentionRL(store: Store, config: Config, projectID: string, factors: Factors): number {
  const rl = config.attention?.neural?.rl;
  if (!rl?.enabled) return 0;
  const state = loadState(store, projectID);
  let value = state.bias;
  for (let i = 0; i < KEYS.length; i++) value += state.weights[i]! * (factors[KEYS[i]!] ?? 0);
  return Math.max(-rl.maxAdjustment, Math.min(rl.maxAdjustment, value));
}

/**
 * Atualização RL/bandit contextual por projeto a partir de recompensa verificada.
 * Usa advantage = recompensa - baseline EMA e gradiente de política linear bounded.
 * Não altera o modelo global; cada projeto tem seu próprio estado persistido.
 */
export function updateAttentionRL(
  store: Store,
  config: Config,
  projectID: string,
  input: { factors: Factors; reward: number },
): AttentionRLState | undefined {
  const rl = config.attention?.neural?.rl;
  if (!rl?.enabled) return undefined;
  const reward = Math.max(-1, Math.min(1, Number.isFinite(input.reward) ? input.reward : 0));
  const state = loadState(store, projectID);
  const advantage = reward - state.baseline;
  state.baseline = state.baseline + 0.1 * (reward - state.baseline);
  for (let i = 0; i < KEYS.length; i++) {
    const feature = (input.factors[KEYS[i]!] ?? 0) - 0.5;
    const next = state.weights[i]! * 0.999 + rl.learningRate * advantage * feature;
    state.weights[i] = Math.max(-rl.maxAbsWeight, Math.min(rl.maxAbsWeight, next));
  }
  state.bias = Math.max(-rl.maxAdjustment, Math.min(rl.maxAdjustment, state.bias + rl.learningRate * advantage * 0.1));
  state.updates += 1;
  saveState(store, state);
  return state;
}

export function getAttentionRLState(store: Store, projectID: string): AttentionRLState {
  return loadState(store, projectID);
}
