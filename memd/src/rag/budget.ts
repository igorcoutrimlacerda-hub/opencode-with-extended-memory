import type { Config } from "../config.ts";
import { itemTokens } from "./fusion.ts";
import type { RagChannelName, RetrievedItem } from "./types.ts";

const SHARES: Partial<Record<RagChannelName, number>> = {
  planning: 0.14,
  procedural: 0.07,
  semantic: 0.25,
  episodic: 0.16,
  temporal: 0.06,
  code: 0.15,
  document: 0.07,
  graph: 0.1,
};

export interface BudgetResult {
  selectedByChannel: Partial<Record<RagChannelName, RetrievedItem[]>>;
  selected: RetrievedItem[];
  tokens: number;
}

export function selectWithinBudget(fused: RetrievedItem[], config: Config): BudgetResult {
  const maxTokens = Math.max(0, config.rag?.maxContextTokens ?? config.injection.dynamicTokens);
  const maxPerChannel = Math.max(1, config.rag?.maxItemsPerChannel ?? 4);
  const selectedByChannel: Partial<Record<RagChannelName, RetrievedItem[]>> = {};
  const seen = new Set<string>();
  let used = 0;
  const add = (item: RetrievedItem): boolean => {
    const key = `${item.entityType}:${item.entityID}`;
    // RAG-01: valida todos os limites antes de mutar seen/used/selectedByChannel;
    // item rejeitado nunca consome orçamento nem ocupa vaga do canal.
    if (seen.has(key)) return false;
    const existing = selectedByChannel[item.channel];
    const list = existing ?? [];
    if (list.length >= maxPerChannel) return false;
    const cost = itemTokens(item);
    if (used + cost > maxTokens) return false;
    seen.add(key);
    used += cost;
    list.push(item);
    selectedByChannel[item.channel] = list;
    return true;
  };
  // Pass 1: per-channel shares (reserve space for other channels).
  for (const [channel, share] of Object.entries(SHARES) as Array<[RagChannelName, number]>) {
    if (!share) continue;
    const channelBudget = Math.max(0, Math.floor(maxTokens * share));
    let channelUsed = 0;
    const list = fused.filter((item) => item.channel === channel);
    for (const item of list) {
      const cost = itemTokens(item);
      if ((selectedByChannel[channel]?.length ?? 0) >= maxPerChannel) break;
      if (channelUsed + cost > channelBudget) continue;
      if (add(item)) channelUsed += cost;
    }
  }
  // Pass 2: redistribute leftover budget in fused score order.
  for (const item of fused) if (add(item)) continue;
  const selected = Object.values(selectedByChannel).flat() as RetrievedItem[];
  selected.sort((a, b) => b.score - a.score);
  return { selectedByChannel, selected, tokens: used };
}
