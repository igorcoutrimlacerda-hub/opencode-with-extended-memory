import type { Config } from "../config.ts";
import { estimateTokens } from "../util.ts";
import type { RetrievedItem } from "./types.ts";

export interface ChannelResult {
  channel: RetrievedItem["channel"];
  items: RetrievedItem[];
}

const AUTHORITY_RANK: Record<string, number> = { usuario: 3, observado: 2, modelo: 1 };
const VALIDATION_RANK: Record<string, number> = { suportada: 3, parcial: 2 };
const STATUS_RANK: Record<string, number> = { confirmada: 2, hipotese: 1 };

function lexicalCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * RAG-02: comparador determinístico de qualidade para deduplicação/desempate.
 * Retorna < 0 quando `a` deve ser preferido sobre `b`.
 * Ordem: authority (usuario > observado > modelo > outros) > validation (suportada > parcial > outros)
 * > status (confirmada > hipotese > outros) > não-stale > menor estimatedTokens > desempate estável.
 */
export function compareRetrievedPriority(a: RetrievedItem, b: RetrievedItem): number {
  const authority = (AUTHORITY_RANK[a.authority ?? ""] ?? 0) - (AUTHORITY_RANK[b.authority ?? ""] ?? 0);
  if (authority !== 0) return -authority;
  const validation = (VALIDATION_RANK[a.validation ?? ""] ?? 0) - (VALIDATION_RANK[b.validation ?? ""] ?? 0);
  if (validation !== 0) return -validation;
  const status = (STATUS_RANK[a.status ?? ""] ?? 0) - (STATUS_RANK[b.status ?? ""] ?? 0);
  if (status !== 0) return -status;
  const stale = (a.stale ? 1 : 0) - (b.stale ? 1 : 0);
  if (stale !== 0) return stale;
  const tokens = (a.estimatedTokens ?? 0) - (b.estimatedTokens ?? 0);
  if (tokens !== 0) return tokens;
  return (
    lexicalCompare(a.entityType, b.entityType) ||
    lexicalCompare(a.entityID, b.entityID) ||
    lexicalCompare(a.channel, b.channel) ||
    lexicalCompare(a.text, b.text)
  );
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
      // RAG-02: escolha determinística por qualidade; authority superior nunca é trocada por item menor.
      if (compareRetrievedPriority(item, existing.item) < 0) existing.item = item;
    });
  }
  const out = [...merged.values()].map(({ item, fused }) => {
    const reranked = config.rag?.rerank === false ? fused : fused * rerankBoost(item);
    const adaptive = channelBoosts[item.channel] ?? 1;
    return { ...item, score: Number((reranked * adaptive).toFixed(6)) };
  });
  out.sort((a, b) => b.score - a.score || compareRetrievedPriority(a, b));
  return out;
}

export function itemTokens(item: RetrievedItem): number {
  return item.estimatedTokens || estimateTokens(item.text) + 6;
}
