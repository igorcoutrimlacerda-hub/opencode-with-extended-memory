import type { Config } from "../config.ts";
import type { Store } from "../db.ts";

export type RagChannelName = "semantic" | "episodic" | "procedural" | "planning" | "temporal" | "code" | "document" | "graph";

export interface RagContext {
  store: Store;
  config: Config;
  projectID: string;
  projectDir: string;
  query: string;
  stableText?: string;
  head?: string;
  hybrid?: boolean;
  reflexNoteIDs?: string[];
}

export interface RagPointers {
  noteIDs?: string[];
  slotIDs?: string[];
  files?: string[];
  modulePaths?: string[];
  commitSha?: string;
  episodeID?: string;
  checklistID?: string;
  planID?: string;
  stepID?: string;
}

export interface RetrievedItem {
  channel: RagChannelName;
  entityType: string;
  entityID: string;
  title: string;
  text: string;
  score: number;
  pointers: RagPointers;
  authority?: string;
  validation?: string;
  status?: string;
  stale?: boolean;
  estimatedTokens: number;
  metadata?: Record<string, unknown>;
}
