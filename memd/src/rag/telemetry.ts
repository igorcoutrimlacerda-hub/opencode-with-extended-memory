import type { Store } from "../db.ts";
import { now } from "../util.ts";
import type { ChannelStats } from "./orchestrator.ts";

export interface RagChannelStatRow {
  channel: string;
  calls: number;
  selectedItems: number;
  tokensTotal: number;
  lastUsedAt: number | null;
}

export function recordRagUsage(store: Store, projectID: string, channels: Record<string, ChannelStats>): void {
  const ts = now();
  for (const [channel, stats] of Object.entries(channels)) {
    if (!stats || stats.selected <= 0) continue;
    store.run(
      `INSERT INTO rag_channel_stats(project_id, channel, calls, selected_items, tokens_total, last_used_at)
       VALUES(?, ?, 1, ?, ?, ?)
       ON CONFLICT(project_id, channel) DO UPDATE SET
         calls = calls + 1, selected_items = selected_items + excluded.selected_items,
         tokens_total = tokens_total + excluded.tokens_total, last_used_at = excluded.last_used_at`,
      [projectID, channel, stats.selected, stats.tokens, ts],
    );
  }
}

export function ragFeedbackBoosts(store: Store, projectID: string): Record<string, number> {
  const boosts: Record<string, number> = {};
  const rows = store.all<{ channel: string; total: number; useful: number }>(
    `SELECT channel, COUNT(*) AS total, COALESCE(SUM(useful), 0) AS useful
       FROM rag_feedback WHERE project_id = ? GROUP BY channel`,
    [projectID],
  );
  for (const row of rows) {
    if (row.total < 2) continue;
    // Bounded adaptive boost: 0.9 (0% useful) .. 1.1 (100% useful).
    boosts[row.channel] = 0.9 + 0.2 * (row.useful / row.total);
  }
  return boosts;
}

export function listRagChannelStats(store: Store, projectID: string): RagChannelStatRow[] {
  return store.all<RagChannelStatRow>(
    `SELECT channel, calls, selected_items AS selectedItems, tokens_total AS tokensTotal, last_used_at AS lastUsedAt
       FROM rag_channel_stats WHERE project_id = ? ORDER BY calls DESC, channel`,
    [projectID],
  );
}
