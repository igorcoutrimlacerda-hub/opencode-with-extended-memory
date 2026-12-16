import type { Config } from "../config.ts";
import { estimateTokens } from "../util.ts";
import type { RetrievedItem } from "./types.ts";

export interface ChannelResult {
  channel: RetrievedItem["channel"];
  items: RetrievedItem[];
}

function rerankBoost(item: RetrievedItem): number {
  let value = 1;
  if (item.status === "confirmada") value *= 1.2;
  else if (item.status === "hipotese") value *= 0.85;
  if (item.authority === "usuario") value *= 1.2;
  else if (item.authority === "observado") value *= 1.08;
  else if (item.authority === "modelo") value *= 0.92;
  if (item.validation === "suportada") value *= 1.05;
  else if (item.validation === "parcial") value *= 0.9;
  if (item.stale) value *= 0.85;
  return value;
}

/** Reciprocal-rank fusion across channels, deduplicated by entity and deterministically reranked. */
export function fuseChannels(results: ChannelResult[], config: Config, channelBoosts: Record<string, number> = {}): RetrievedItem[] {
  const k = Math.max(1, config.rag?.rrfK ?? 60);
  const merged = new Map<string, { item: RetrievedItem; fused: number }>();
  for (const result of results) {
    result.items.forEach((item, index) => {
      const key = `${item.entityType}:${item.entityID}`;
      const rrf = 1 / (k + index + 1);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { item, fused: rrf });
        return;
      }
      existing.fused += rrf;
      if ((item.authority === "usuario" && existing.item.authority !== "usuario") || item.estimatedTokens < existing.item.estimatedTokens) {
        existing.item = item;
      }
    });
  }
  const out = [...merged.values()].map(({ item, fused }) => {
    const reranked = config.rag?.rerank === false ? fused : fused * rerankBoost(item);
    const adaptive = channelBoosts[item.channel] ?? 1;
    return { ...item, score: Number((reranked * adaptive).toFixed(6)) };
  });
  out.sort((a, b) => b.score - a.score || a.estimatedTokens - b.estimatedTokens);
  return out;
}

export function itemTokens(item: RetrievedItem): number {
  return item.estimatedTokens || estimateTokens(item.text) + 6;
}
