import type { EpisodeRow } from "../db.ts";
import { contentTerms, estimateTokens, norm } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

function shorten(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function retrieveEpisodic(ctx: RagContext): RetrievedItem[] {
  const terms = contentTerms(ctx.query, 8);
  if (terms.length === 0) return [];
  const episodes = ctx.store.all<EpisodeRow>(
    "SELECT * FROM episodes WHERE project_id = ? ORDER BY started_at DESC LIMIT 120",
    [ctx.projectID],
  );
  const scored: Array<{ episode: EpisodeRow; score: number }> = [];
  for (const episode of episodes) {
    const haystack = norm(
      `${episode.goal} ${episode.outcome} ${episode.symptom ?? ""} ${episode.lesson ?? ""} ${episode.conditions ?? ""}`,
    );
    let score = 0;
    for (const term of terms) if (haystack.includes(term)) score++;
    if (score > 0) scored.push({ episode, score });
  }
  scored.sort((a, b) => b.score - a.score || b.episode.started_at - a.episode.started_at);
  return scored.slice(0, 6).map(({ episode, score }, index) => {
    const parts: string[] = [];
    if (episode.goal) parts.push(shorten(episode.goal, 130));
    if (episode.outcome) parts.push(`→ ${shorten(episode.outcome, 130)}`);
    if (episode.symptom) parts.push(`sintoma: ${shorten(episode.symptom, 100)}`);
    if (episode.lesson) parts.push(`lição: ${shorten(episode.lesson, 180)}`);
    const line = `- ${parts.join(" · ") || episode.id}`;
    const slotIDs = ctx.store
      .all<{ slot_id: string }>("SELECT slot_id FROM episode_slots WHERE episode_id = ? ORDER BY slot_id LIMIT 5", [episode.id])
      .map((row) => row.slot_id);
    return {
      channel: "episodic" as const,
      entityType: "episode",
      entityID: episode.id,
      title: episode.goal.slice(0, 120) || episode.id,
      text: line,
      score: score / (index + 1),
      pointers: { episodeID: episode.id, slotIDs },
      authority: "observado",
      validation: "suportada",
      status: episode.lesson ? "hipotese" : "confirmada",
      estimatedTokens: estimateTokens(line) + 6,
      metadata: { state: episode.state },
    };
  });
}
