import type { EpisodeRow, SlotRow, Store } from "../db.ts";
import { clip, jaccard, normalizeWs, now, randomId } from "../util.ts";
import { candidateFromEpisode } from "./checklist.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { parseTools, toolText } from "./verify.ts";
import type { EpisodeLesson } from "./types.ts";

const GAP_MS = 30 * 60_000;
const MAX_TURNS = 40;

function slotErrors(slot: SlotRow): string[] {
  try {
    const parsed = JSON.parse(slot.errors_json) as string[];
    return Array.isArray(parsed) ? parsed.map((error) => normalizeWs(error)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function segmentEpisodes(store: Store, projectID: string, maxSlots = 200): number {
  const slots = store.all<SlotRow>(
    "SELECT * FROM slots WHERE project_id = ? AND consolidated = 0 ORDER BY ts ASC LIMIT ?",
    [projectID, maxSlots],
  );
  if (slots.length === 0) return 0;
  const groups: SlotRow[][] = [];
  let current: SlotRow[] = [];
  let previous: SlotRow | undefined;
  for (const slot of slots) {
    const gap = previous ? slot.ts - previous.ts : 0;
    const topicShift =
      previous &&
      previous.user_text.length > 40 &&
      slot.user_text.length > 40 &&
      jaccard(previous.user_text, slot.user_text) < 0.1;
    if (current.length > 0 && (slot.session_id !== previous?.session_id || gap > GAP_MS || topicShift || current.length >= MAX_TURNS)) {
      groups.push(current);
      current = [];
    }
    current.push(slot);
    previous = slot;
  }
  if (current.length > 0) groups.push(current);

  let created = 0;
  for (const group of groups) {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const text = group.reduce((sum, slot) => sum + slot.user_text.length + slot.assistant_text.length, 0);
    const hasActivity = group.some((slot) => parseTools(slot).length > 0 || slotErrors(slot).length > 0);
    if (text < 120 && !hasActivity) {
      store.run(
        `UPDATE slots SET consolidated = 1 WHERE id IN (${group.map(() => "?").join(",")})`,
        group.map((slot) => slot.id),
      );
      continue;
    }
    const id = randomId("ep");
    const ts = now();
    const goal = clip(normalizeWs(first.user_text), 240);
    const outcome = clip(normalizeWs(last.assistant_text), 240);
    const symptom = group.flatMap(slotErrors)[0]?.slice(0, 240) ?? null;
    store.run(
      `INSERT INTO episodes(id, project_id, session_id, goal, outcome, state, symptom, started_at, ended_at, created_at)
       VALUES(?, ?, ?, ?, ?, 'fechado', ?, ?, ?, ?)`,
      [id, projectID, first.session_id, goal, outcome, symptom, first.ts, last.ts, ts],
    );
    for (const slot of group) {
      store.run("INSERT OR IGNORE INTO episode_slots(episode_id, slot_id) VALUES(?, ?)", [id, slot.id]);
    }
    store.run(
      `UPDATE slots SET consolidated = 1 WHERE id IN (${group.map(() => "?").join(",")})`,
      group.map((slot) => slot.id),
    );
    recordLedgerEvent(store, {
      projectID,
      sessionID: first.session_id,
      kind: "episode.created",
      entityType: "episode",
      entityID: id,
      payload: { episodeID: id, goal, outcome, slots: group.length },
    });
    created++;
  }
  return created;
}

export function listEpisodes(store: Store, projectID: string, limit = 30): EpisodeRow[] {
  return store.all<EpisodeRow>(
    "SELECT * FROM episodes WHERE project_id = ? ORDER BY started_at DESC LIMIT ?",
    [projectID, limit],
  );
}

export function episodeSlots(store: Store, episodeID: string): SlotRow[] {
  return store.all<SlotRow>(
    "SELECT s.* FROM episode_slots e JOIN slots s ON s.id = e.slot_id WHERE e.episode_id = ? ORDER BY s.ts",
    [episodeID],
  );
}

function evidenceInEpisode(store: Store, episodeID: string, evidence: string): SlotRow | undefined {
  if (!evidence.trim()) return undefined;
  const needle = normalizeWs(evidence).toLowerCase();
  for (const slot of episodeSlots(store, episodeID)) {
    const haystack = normalizeWs(
      [slot.user_text, slot.assistant_text, slot.actions_text, toolText(parseTools(slot))].join("\n"),
    ).toLowerCase();
    if (haystack.includes(needle)) return slot;
  }
  return undefined;
}

export function repeatedErrors(store: Store, episodeID: string): { count: number; error: string } {
  const counts = new Map<string, { count: number; raw: string }>();
  for (const slot of episodeSlots(store, episodeID)) {
    for (const error of slotErrors(slot)) {
      const key = error.toLowerCase().replace(/\d+/g, "#").slice(0, 160);
      if (key.length < 12) continue;
      const existing = counts.get(key);
      if (existing) existing.count++;
      else counts.set(key, { count: 1, raw: error.slice(0, 200) });
    }
  }
  let best = { count: 0, error: "" };
  for (const value of counts.values()) if (value.count > best.count) best = { count: value.count, error: value.raw };
  return best;
}

export function applyEpisodeLesson(
  store: Store,
  episodeID: string,
  lesson: EpisodeLesson,
): { updated: boolean; checklist?: string; rejected?: string } {
  const episode = store.get<EpisodeRow>("SELECT * FROM episodes WHERE id = ?", [episodeID]);
  if (!episode) return { updated: false, rejected: "episodio_inexistente" };
  let evidence = lesson.evidence ?? "";
  let sourceSlot = evidence ? evidenceInEpisode(store, episodeID, evidence) : undefined;
  if (evidence && !sourceSlot) return { updated: false, rejected: "evidencia_nao_encontrada" };
  if (!sourceSlot) {
    sourceSlot = episodeSlots(store, episodeID)[0];
    evidence = sourceSlot ? clip(normalizeWs(sourceSlot.user_text), 300) : "";
  }
  store.run(
    `UPDATE episodes SET goal = ?, outcome = ?, symptom = COALESCE(?, symptom), lesson = COALESCE(?, lesson),
                         conditions = COALESCE(?, conditions), evidence = ?, evidence_slot = ?, state = 'consolidado'
     WHERE id = ?`,
    [
      normalizeWs(lesson.goal ?? episode.goal).slice(0, 300),
      normalizeWs(lesson.outcome ?? episode.outcome).slice(0, 300),
      lesson.symptom ? normalizeWs(lesson.symptom).slice(0, 240) : null,
      lesson.lesson ? normalizeWs(lesson.lesson).slice(0, 300) : null,
      lesson.conditions ? normalizeWs(lesson.conditions).slice(0, 300) : null,
      evidence || null,
      sourceSlot?.id ?? null,
      episodeID,
    ],
  );
  let checklistID: string | undefined;
  const repeated = repeatedErrors(store, episodeID);
  if (lesson.lesson && (repeated.count >= 2 || lesson.trigger)) {
    const candidate = candidateFromEpisode(store, episode.project_id, episodeID, {
      trigger: lesson.trigger ?? repeated.error,
      instruction: lesson.instruction ?? lesson.lesson,
      evidence: evidence || undefined,
      evidenceSlot: sourceSlot?.id,
      conditions: lesson.conditions,
    });
    if (candidate) {
      checklistID = candidate.id;
      store.run("UPDATE checklist SET failures_before = ? WHERE id = ?", [repeated.count, candidate.id]);
      store.run("UPDATE episodes SET evidence = COALESCE(evidence, ?), evidence_slot = COALESCE(evidence_slot, ?) WHERE id = ?", [
        evidence || null,
        sourceSlot?.id ?? null,
        episodeID,
      ]);
    }
  }
  recordLedgerEvent(store, {
    projectID: episode.project_id,
    sessionID: episode.session_id,
    kind: "episode.consolidated",
    entityType: "episode",
    entityID: episodeID,
    payload: { episodeID, lesson: lesson.lesson ?? null, checklist: checklistID ?? null },
  });
  return { updated: true, checklist: checklistID };
}
