import { contentTerms, estimateTokens, norm } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

function dateOf(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function eventSummary(payload: string): string {
  try {
    const value = JSON.parse(payload) as Record<string, unknown>;
    for (const key of ["statement", "title", "lesson", "checkpoint", "summary", "goal", "outcome"]) {
      if (typeof value[key] === "string" && value[key]) return String(value[key]).replace(/\s+/g, " ").slice(0, 180);
    }
    return JSON.stringify(value).slice(0, 160);
  } catch {
    return payload.slice(0, 160);
  }
}

export function retrieveTemporal(ctx: RagContext): RetrievedItem[] {
  const terms = contentTerms(ctx.query, 8);
  const commits = ctx.store.all<{ sha: string; ts: number; kind: string; summary: string; event_count: number }>(
    "SELECT sha, ts, kind, summary, event_count FROM ledger_commits WHERE project_id = ? ORDER BY ts DESC LIMIT 8",
    [ctx.projectID],
  );
  const events = ctx.store.all<{ id: string; ts: number; kind: string; entity_type: string; entity_id: string; payload: string; commit_sha: string | null }>(
    "SELECT id, ts, kind, entity_type, entity_id, payload, commit_sha FROM ledger_events WHERE project_id = ? ORDER BY ts DESC LIMIT 24",
    [ctx.projectID],
  );
  const scoreText = (text: string): number => {
    if (terms.length === 0) return 1;
    const hay = norm(text);
    let score = 0;
    for (const term of terms) if (hay.includes(term)) score++;
    return score;
  };
  const items: RetrievedItem[] = [];
  for (const commit of commits) {
    const score = scoreText(`${commit.summary} ${commit.kind}`);
    if (terms.length > 0 && score === 0) continue;
    const line = `- Commit ${commit.sha.slice(0, 10)} (${dateOf(commit.ts)}): ${commit.summary || commit.kind}`;
    items.push({
      channel: "temporal",
      entityType: "commit",
      entityID: commit.sha,
      title: commit.summary.slice(0, 120),
      text: line,
      score: score + commit.event_count * 0.05,
      pointers: { commitSha: commit.sha },
      authority: "observado",
      validation: "suportada",
      status: "confirmada",
      estimatedTokens: estimateTokens(line) + 6,
    });
    if (items.length >= 3) break;
  }
  for (const event of events) {
    const summary = eventSummary(event.payload);
    const score = scoreText(`${event.kind} ${event.entity_type} ${event.entity_id} ${summary}`);
    if (terms.length > 0 && score === 0) continue;
    const line = `- Evento ${event.kind} (${dateOf(event.ts)}): ${summary}`;
    items.push({
      channel: "temporal",
      entityType: "ledger_event",
      entityID: event.id,
      title: event.kind,
      text: line,
      score: score + 0.5,
      pointers: {
        commitSha: event.commit_sha ?? undefined,
        noteIDs: event.entity_type === "note" ? [event.entity_id] : undefined,
      },
      authority: "observado",
      validation: "suportada",
      status: "confirmada",
      estimatedTokens: estimateTokens(line) + 6,
    });
    if (items.length >= 6) break;
  }
  return items;
}
