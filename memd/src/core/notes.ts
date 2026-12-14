import type { NoteRow, ProjectRow, SlotRow, Store } from "../db.ts";
import { jaccard, normalizeWs, now, redact, randomId } from "../util.ts";
import { ensureEmbedding, removeEmbedding } from "./embeddings.ts";
import { invalidateStable } from "./projects.ts";
import { searchNotes } from "./search.ts";
import type { EvidenceType, NoteProposal, NoteStatus, NoteType, Scope } from "./types.ts";
import { NOTE_TYPES } from "./types.ts";
import { classifyStatus, existingFiles, inferTypeFromText, locateEvidence, stripMemoryPrefix } from "./verify.ts";

export interface EmbeddingOptions {
  mode: "off" | "hash";
  dim: number;
}

export interface SaveOptions {
  source?: string;
  forceStatus?: NoteStatus;
  allowScopeGlobal?: boolean;
  maxStatement?: number;
}

export interface SaveResult {
  note?: NoteRow;
  duplicate?: boolean;
  rejected?: string;
}

export function noteImportance(note: NoteRow, ts = now()): number {
  const base: Record<string, number> = {
    decisao: 0.7,
    preferencia: 0.65,
    restricao: 0.65,
    comando: 0.6,
    licao: 0.6,
    fato: 0.55,
  };
  let value = base[note.type] ?? 0.5;
  value += 0.15 * (Math.min(note.confirmations, 2) / 2);
  value += 0.1 * (Math.min(note.times_seen, 5) / 5);
  value += 0.1 * (Math.min(note.use_count, 10) / 10);
  if (note.status === "hipotese") value -= 0.15;
  const ageDays = Math.max(0, (ts - note.updated_at) / 86_400_000);
  if (ageDays > 180 && note.use_count === 0) value -= 0.15;
  return Math.max(0.05, Math.min(1, value));
}

function episodeOfSlot(store: Store, slotID: string): string | null {
  return (
    store.get<{ episode_id: string }>("SELECT episode_id FROM episode_slots WHERE slot_id = ? LIMIT 1", [slotID])
      ?.episode_id ?? null
  );
}

function sourcesOf(store: Store, noteID: string): Array<{ slot_id: string; kind: string; evidence_type: string }> {
  return store.all<{ slot_id: string; kind: string; evidence_type: string }>(
    "SELECT slot_id, kind, evidence_type FROM note_sources WHERE note_id = ?",
    [noteID],
  );
}

function addSource(store: Store, noteID: string, slotID: string, kind: string, evidenceType: EvidenceType): void {
  store.run(
    "INSERT OR IGNORE INTO note_sources(note_id, slot_id, kind, evidence_type) VALUES(?, ?, ?, ?)",
    [noteID, slotID, kind, evidenceType],
  );
}

function independentConfirmations(store: Store, note: NoteRow, slotID: string, evidenceType: EvidenceType): boolean {
  const sources = sourcesOf(store, note.id);
  if (sources.length === 0) return false;
  if (sources.some((source) => source.slot_id === slotID)) return false;
  const nextEpisode = episodeOfSlot(store, slotID);
  return sources.some((source) => {
    if (source.evidence_type !== evidenceType) return true;
    const previousEpisode = episodeOfSlot(store, source.slot_id);
    return Boolean(previousEpisode && nextEpisode && previousEpisode !== nextEpisode);
  });
}

export function recalcImportance(store: Store, note: NoteRow): number {
  const importance = noteImportance(note);
  store.run("UPDATE notes SET importance = ? WHERE id = ?", [importance, note.id]);
  return importance;
}

export function saveVerifiedNote(
  store: Store,
  project: ProjectRow,
  slot: SlotRow,
  proposal: NoteProposal,
  options: SaveOptions = {},
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
): SaveResult {
  const statement = normalizeWs(redact(proposal.statement)).slice(0, options.maxStatement ?? 300);
  if (statement.length < 6) return { rejected: "afirmacao_curta" };
  const evidence = normalizeWs(redact(proposal.evidence)).slice(0, 600);
  const location = locateEvidence(slot, proposal.evidence);
  if (!location.ok) return { rejected: location.reason ?? "evidencia_invalida" };

  const type: NoteType =
    proposal.type && NOTE_TYPES.includes(proposal.type) ? proposal.type : inferTypeFromText(statement);
  const scope: Scope =
    proposal.scope === "global" ? (options.allowScopeGlobal === false ? "projeto" : "global") : "projeto";
  const status = options.forceStatus ?? classifyStatus(type, location.evidenceType);
  const files = existingFiles(project.directory, proposal.files ?? []);

  const candidates = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND type = ? ORDER BY updated_at DESC LIMIT 200",
    [project.id, type],
  );
  const duplicate = candidates.find(
    (candidate) =>
      normalizeWs(candidate.statement).toLowerCase() === statement.toLowerCase() || jaccard(candidate.statement, statement) >= 0.82,
  );

  const ts = now();
  if (duplicate) {
    const independent = independentConfirmations(store, duplicate, slot.id, location.evidenceType);
    const confirmed = duplicate.status === "confirmada" || (duplicate.status === "hipotese" && independent);
    const nextStatus: NoteStatus = confirmed ? "confirmada" : "hipotese";
    store.run(
      `UPDATE notes SET times_seen = times_seen + 1, confirmations = confirmations + ?,
                        status = ?, updated_at = ?, importance = ? WHERE id = ?`,
      [independent ? 1 : 0, nextStatus, ts, 0, duplicate.id],
    );
    addSource(store, duplicate.id, slot.id, "confirmacao", location.evidenceType);
    for (const file of files) {
      store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [
        duplicate.id,
        file,
        slot.commit_sha,
      ]);
    }
    const updated = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!;
    recalcImportance(store, updated);
    ensureEmbedding(store, store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!, embedding.mode, embedding.dim);
    invalidateStable(store, project.id);
    return { note: store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!, duplicate: true };
  }

  const id = randomId("note");
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot,
                       confirmations, times_seen, importance, valid, source, conditions, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, 1, ?, ?, ?, ?)`,
    [
      id,
      project.id,
      scope,
      type,
      statement,
      status,
      evidence,
      location.evidenceType,
      slot.id,
      noteImportance({
        id,
        project_id: project.id,
        scope,
        type,
        statement,
        status,
        evidence,
        evidence_type: location.evidenceType,
        evidence_slot: slot.id,
        episode_id: null,
        confirmations: 0,
        times_seen: 1,
        importance: 0.5,
        valid: 1,
        replaced_by: null,
        source: options.source ?? "extrator",
        conditions: proposal.conditions ?? null,
        created_at: ts,
        updated_at: ts,
        last_used_at: null,
        use_count: 0,
      }),
      options.source ?? "extrator",
      proposal.conditions ? normalizeWs(proposal.conditions).slice(0, 300) : null,
      ts,
      ts,
    ],
  );
  addSource(store, id, slot.id, "origem", location.evidenceType);
  for (const file of files) {
    store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [id, file, slot.commit_sha]);
  }
  const created = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  store.indexNote(created);
  ensureEmbedding(store, created, embedding.mode, embedding.dim);
  if (proposal.replaces) replaceNote(store, proposal.replaces, id);
  invalidateStable(store, project.id);
  return { note: created };
}

export function replaceNote(store: Store, oldID: string, newID: string): boolean {
  const old = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [oldID]);
  if (!old) return false;
  store.run("UPDATE notes SET valid = 0, replaced_by = ?, updated_at = ? WHERE id = ?", [newID, now(), oldID]);
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [old.project_id]);
  if (project) invalidateStable(store, project.id);
  return true;
}

export function saveExplicit(
  store: Store,
  project: ProjectRow,
  slot: SlotRow,
  statement: string,
  hint?: { type?: NoteType; scope?: Scope },
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
): SaveResult {
  const clean = stripMemoryPrefix(normalizeWs(statement));
  if (!clean) return { rejected: "vazio" };
  const type = hint?.type ?? inferTypeFromText(clean);
  const scope: Scope =
    hint?.scope ?? (/\b(todos os projetos|em qualquer projeto|sempre|globalmente)\b/i.test(clean) ? "global" : "projeto");
  const evidence = normalizeWs(slot.user_text).includes(clean) ? clean : normalizeWs(slot.user_text).slice(0, 400);
  return saveVerifiedNote(
    store,
    project,
    slot,
    { statement: clean, type, scope, evidence, files: [] },
    { source: "usuario", forceStatus: type === "licao" ? "hipotese" : "confirmada", allowScopeGlobal: true },
    embedding,
  );
}

export interface ForgetResult {
  preview: boolean;
  notes: NoteRow[];
  deleted: number;
  slotsDeleted: number;
}

export function findForgetCandidates(store: Store, projectID: string, query: string, limit = 10): NoteRow[] {
  const byID = store.get<NoteRow>("SELECT * FROM notes WHERE id LIKE ? AND valid = 1", [`${query}%`]);
  const hits = searchNotes(store, {
    projectID,
    query,
    includeHypotheses: true,
    includeGlobal: true,
    limit,
  }).map((hit) => hit.note);
  const all = byID ? [byID, ...hits] : hits;
  const seen = new Set<string>();
  return all.filter((note) => (seen.has(note.id) ? false : (seen.add(note.id), true)));
}

export function forgetNotes(
  store: Store,
  projectID: string,
  noteIDs: string[],
  options: { removeTurns?: boolean } = {},
): ForgetResult {
  const notes: NoteRow[] = [];
  let slotsDeleted = 0;
  for (const id of noteIDs) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id]);
    if (!note) continue;
    notes.push(note);
    const sources = sourcesOf(store, id);
    store.run("DELETE FROM note_sources WHERE note_id = ?", [id]);
    store.run("DELETE FROM note_files WHERE note_id = ?", [id]);
    store.run("DELETE FROM notes WHERE id = ?", [id]);
    store.unindexNote(id);
    removeEmbedding(store, id);
    store.run("UPDATE notes SET replaced_by = NULL WHERE replaced_by = ?", [id]);
    if (options.removeTurns) {
      for (const source of sources) {
        const remaining = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_sources WHERE slot_id = ?", [
          source.slot_id,
        ]);
        if ((remaining?.n ?? 0) > 0) continue;
        store.run("DELETE FROM slots WHERE id = ?", [source.slot_id]);
        store.run("DELETE FROM slots_fts WHERE slot_id = ?", [source.slot_id]);
        store.run("DELETE FROM episode_slots WHERE slot_id = ?", [source.slot_id]);
        store.run("DELETE FROM task_slots WHERE slot_id = ?", [source.slot_id]);
        slotsDeleted++;
      }
    }
  }
  store.run("DELETE FROM whiteboard WHERE project_id = ?", [projectID]);
  invalidateStable(store, projectID);
  return { preview: false, notes, deleted: notes.length, slotsDeleted };
}

export function mergeDuplicateNotes(store: Store, projectID: string): number {
  const notes = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 ORDER BY importance DESC LIMIT 1000",
    [projectID],
  );
  let merged = 0;
  const dead = new Set<string>();
  for (let i = 0; i < notes.length; i++) {
    const a = notes[i]!;
    if (dead.has(a.id)) continue;
    for (let j = i + 1; j < notes.length; j++) {
      const b = notes[j]!;
      if (dead.has(b.id) || a.type !== b.type) continue;
      if (jaccard(a.statement, b.statement) < 0.85) continue;
      const winner = a.status === "confirmada" && b.status !== "confirmada" ? a : b.status === "confirmada" ? b : a;
      const loser = winner.id === a.id ? b : a;
      store.run(
        `UPDATE notes SET times_seen = times_seen + ?, confirmations = confirmations + ?,
                          status = ?, updated_at = ? WHERE id = ?`,
        [loser.times_seen, loser.confirmations, winner.status === "confirmada" || loser.status === "confirmada" ? "confirmada" : "hipotese", now(), winner.id],
      );
      for (const source of sourcesOf(store, loser.id)) {
        addSource(store, winner.id, source.slot_id, source.kind === "origem" ? "confirmacao" : source.kind, source.evidence_type as EvidenceType);
      }
      for (const file of store.all<{ path: string; commit_sha: string }>("SELECT path, commit_sha FROM note_files WHERE note_id = ?", [loser.id])) {
        store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [winner.id, file.path, file.commit_sha]);
      }
      store.run("UPDATE notes SET valid = 0, replaced_by = ?, updated_at = ? WHERE id = ?", [winner.id, now(), loser.id]);
      dead.add(loser.id);
      merged++;
    }
  }
  return merged;
}

export function exportMarkdown(store: Store, projectID: string): string {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  const notes = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 ORDER BY status DESC, importance DESC, updated_at DESC",
    [projectID],
  );
  const tasks = store.all<{ title: string; state: string; next_steps: string | null }>(
    "SELECT title, state, next_steps FROM tasks WHERE project_id = ? ORDER BY state, updated_at DESC",
    [projectID],
  );
  const lines: string[] = [`# Memória — ${project?.name ?? projectID}`, ""];
  const groups: Record<string, NoteRow[]> = {};
  for (const note of notes) (groups[note.type] ??= []).push(note);
  for (const [type, items] of Object.entries(groups)) {
    lines.push(`## ${type}`, "");
    for (const note of items) {
      const label = note.status === "confirmada" ? "confirmada" : "hipótese";
      const files = store
        .all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ?", [note.id])
        .map((row) => row.path);
      lines.push(`- [${label}] ${note.statement}${files.length ? ` _(arquivos: ${files.join(", ")})_` : ""}`);
    }
    lines.push("");
  }
  if (tasks.length) {
    lines.push("## tarefas", "");
    for (const task of tasks) lines.push(`- [${task.state}] ${task.title}${task.next_steps ? ` — ${task.next_steps}` : ""}`);
    lines.push("");
  }
  return lines.join("\n");
}
