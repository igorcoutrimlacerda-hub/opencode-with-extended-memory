import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { selectWithinBudget } from "./budget.ts";
import { fuseChannels, itemTokens, type ChannelResult } from "./fusion.ts";
import { retrieveEpisodic } from "./episodic.ts";
import { retrievePlanning } from "./planning.ts";
import { retrieveProcedural } from "./procedural.ts";
import { routeChannels } from "./router.ts";
import { retrieveSemantic } from "./semantic.ts";
import { retrieveTemporal } from "./temporal.ts";
import { retrieveCode } from "./code.ts";
import { retrieveDocument } from "./document.ts";
import { retrieveGraph } from "./graph.ts";
import { ragFeedbackBoosts } from "./telemetry.ts";
import type { RagChannelName, RagContext, RetrievedItem } from "./types.ts";

export interface RagRetrievalInput {
  projectID: string;
  projectDir: string;
  query: string;
  stableText?: string;
  head?: string;
  hybrid?: boolean;
  reflexNoteIDs?: string[];
}

export interface ChannelStats {
  candidates: number;
  selected: number;
  tokens: number;
}

export interface RagRetrievalResult {
  routed: RagChannelName[];
  selectedByChannel: Partial<Record<RagChannelName, RetrievedItem[]>>;
  selected: RetrievedItem[];
  tokens: number;
  channels: Record<string, ChannelStats>;
}

const RUNNERS: Partial<Record<RagChannelName, (ctx: RagContext) => RetrievedItem[]>> = {
  semantic: retrieveSemantic,
  procedural: retrieveProcedural,
  planning: retrievePlanning,
  episodic: retrieveEpisodic,
  temporal: retrieveTemporal,
  code: retrieveCode,
  document: retrieveDocument,
  graph: retrieveGraph,
};

export function retrieveMultiRag(store: Store, config: Config, input: RagRetrievalInput): RagRetrievalResult {
  const ctx: RagContext = {
    store,
    config,
    projectID: input.projectID,
    projectDir: input.projectDir,
    query: input.query,
    stableText: input.stableText,
    head: input.head,
    hybrid: input.hybrid,
    reflexNoteIDs: input.reflexNoteIDs,
  };
  const routed = routeChannels(store, config, input.projectID, input.query);
  const results: ChannelResult[] = [];
  for (const channel of routed) {
    const runner = RUNNERS[channel];
    if (!runner) continue;
    try {
      const items = runner(ctx);
      if (items.length > 0) results.push({ channel, items });
    } catch {
      // a failing channel must not break memory injection
    }
  }
  const boosts = config.rag?.adaptiveFeedback === false ? {} : ragFeedbackBoosts(store, input.projectID);
  const fused = fuseChannels(results, config, boosts);
  const budget = selectWithinBudget(fused, config);
  const channels: Record<string, ChannelStats> = {};
  for (const channel of routed) {
    channels[channel] = { candidates: 0, selected: 0, tokens: 0 };
  }
  for (const result of results) {
    if (!channels[result.channel]) channels[result.channel] = { candidates: 0, selected: 0, tokens: 0 };
    channels[result.channel]!.candidates = result.items.length;
  }
  for (const item of budget.selected) {
    const stats = channels[item.channel] ?? (channels[item.channel] = { candidates: 0, selected: 0, tokens: 0 });
    stats.selected++;
    stats.tokens += itemTokens(item);
  }
  return {
    routed,
    selectedByChannel: budget.selectedByChannel,
    selected: budget.selected,
    tokens: budget.tokens,
    channels,
  };
}
