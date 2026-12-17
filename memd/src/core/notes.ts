import type { NoteRow, ProjectRow, SlotRow, Store } from "../db.ts";
import { jaccard, normalizeWs, now, redact, randomId, sha1 } from "../util.ts";
import { ensureEmbedding, removeEmbedding } from "./embeddings.ts";
import { invalidateStable } from "./projects.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { maybeScheduleSnapshotRefresh } from "../snapshot-scheduler.ts";
import { searchNotes } from "./search.ts";
import type { EvidenceType, NoteProposal, NoteStatus, NoteType, Scope } from "./types.ts";
import { NOTE_TYPES } from "./types.ts";
import { authorityOf, classifyStatus, existingFiles, inferTypeFromText, locateEvidence, stripMemoryPrefix, supportCheck } from "./verify.ts";
import { sensitiveContentReason } from "./confidentiality.ts";

export interface EmbeddingOptions {
  mode: "off" | "hash" | "semantic-local";
  dim: number;
}

const NUMBER_UNIT_RE = /\b\d+(?:[.,]\d+)?\s*(?:%|por\s*cento|dias?|horas?|minutos?|segundos?|semanas?|meses?|anos?|vezes?)?/gi;
const NEGATION_RE = /\b(n[aã]o|nunca|jamais|evite|sem|proibido)\b/i;

function valueTokens(text: string): string[] {
  const matches = text.match(NUMBER_UNIT_RE) ?? [];
  return [...new Set(matches.map((item) => normalizeWs(item.toLowerCase()).replace(/,/g, ".").replace(/\s+/g, "")))].sort();
}

/** Valores/unidades, polaridade e negação precisam coincidir para tratar duas notas como duplicatas. */
export function semanticSignatureCompatible(a: string, b: string): boolean {
  if (valueTokens(a).join("|") !== valueTokens(b).join("|")) return false;
  if (NEGATION_RE.test(a) !== NEGATION_RE.test(b)) return false;
  return true;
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
  if ((options.source ?? "extrator") !== "usuario") {
    const forgotten = store.get<{ statement_hash: string }>(
      "SELECT statement_hash FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [project.id, sha1(normalizeWs(statement).toLowerCase())],
    );
    if (forgotten) return { rejected: "nota_esquecida" };
  }
  const evidence = normalizeWs(redact(proposal.evidence)).slice(0, 600);
  const location = locateEvidence(slot, proposal.evidence);
  if (!location.ok) return { rejected: location.reason ?? "evidencia_invalida" };

  const type: NoteType =
    proposal.type && NOTE_TYPES.includes(proposal.type) ? proposal.type : inferTypeFromText(statement);
  // SEC-06: global requires explicit user/config authority; tool/file evidence can never be global.
  const globalAllowed = options.allowScopeGlobal === true && location.evidenceType !== "ferramenta";
  const scope: Scope = proposal.scope === "global" && globalAllowed ? "global" : "projeto";
  if (scope === "global" && sensitiveContentReason(`${statement}\n${proposal.evidence ?? ""}\n${proposal.conditions ?? ""}`)) {
    return { rejected: "conteudo_sensivel_global" };
  }
  const support = supportCheck(statement, slot);
  const authority = authorityOf(location.evidenceType);
  const VALID_ROLES = new Set(["software-engineer", "planner", "builder"]);
  const proposedRoles = Array.isArray(proposal.roles) ? proposal.roles.filter((role) => VALID_ROLES.has(role)) : [];
  const defaultRoles: string[] =
    proposedRoles.length > 0
      ? [...new Set(proposedRoles)]
      : type === "comando"
        ? ["builder"]
        : type === "decisao" || type === "licao"
          ? ["software-engineer", "planner"]
          : [];
  const agentRoles = JSON.stringify(defaultRoles);
  let replacedNote: NoteRow | undefined;
  if (proposal.replaces) {
    const old = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND project_id = ?", [proposal.replaces, project.id]);
    if (!old || old.valid !== 1) return { rejected: "nota_substituida_invalida" };
    replacedNote = old;
  }
  let status: NoteStatus = options.forceStatus ?? classifyStatus(type, location.evidenceType);
  // SEC-06: tool/file-derived notes stay hypotheses until the user (or a test) confirms them.
  if (location.evidenceType === "ferramenta" && (options.source ?? "extrator") !== "usuario") status = "hipotese";
  const relationalIssue = support.missing.some((item) => item.startsWith("relacao:"));
  // supportCheck não pode, sozinho, promover afirmação com relação invertida ou não verificada.
  if (!support.ok || relationalIssue) status = "hipotese";
  const validation = support.support;
  const files = existingFiles(project.directory, proposal.files ?? []);

  const candidates = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND type = ? AND scope = ? ORDER BY updated_at DESC LIMIT 200",
    [project.id, type, scope],
  );
  const normalizedStatement = normalizeWs(statement).toLowerCase();
  const similar = replacedNote
    ? []
    : candidates.filter(
        (candidate) =>
          normalizeWs(candidate.statement).toLowerCase() === normalizedStatement ||
          jaccard(candidate.statement, statement) >= 0.82,
      );
  const duplicate = similar.find((candidate) => semanticSignatureCompatible(candidate.statement, statement));
  const conflicts = similar.filter((candidate) => !semanticSignatureCompatible(candidate.statement, statement));
  if (conflicts.length > 0) status = "contestada";

  const ts = now();
  if (duplicate && conflicts.length === 0) {
    const independent = independentConfirmations(store, duplicate, slot.id, location.evidenceType);
    // SEC-06: a tool/assistant observation cannot confirm a hypothesis by itself; user/test evidence can.
    const canConfirm =
      location.evidenceType === "usuario" ||
      location.evidenceType === "teste" ||
      (options.source ?? "extrator") === "usuario";
    const confirmed = !relationalIssue && (duplicate.status === "confirmada" || (duplicate.status === "hipotese" && independent && canConfirm));
    const nextStatus: NoteStatus = confirmed ? "confirmada" : "hipotese";
    const confirmingEvidence = canConfirm && independent ? location.evidenceType : null;
    const mergedRoles = (() => {
      try {
        const parsed = JSON.parse(duplicate.agent_roles || "[]") as unknown;
        return new Set([
          ...(Array.isArray(parsed) ? parsed.filter((role): role is string => typeof role === "string") : []),
          ...defaultRoles,
        ]);
      } catch {
        return new Set(defaultRoles);
      }
    })();
    store.run(
      `UPDATE notes SET times_seen = times_seen + 1, confirmations = confirmations + ?,
                        status = ?, updated_at = ?, importance = ?, agent_roles = ?,
                        evidence_type = COALESCE(?, evidence_type) WHERE id = ?`,
      [independent ? 1 : 0, nextStatus, ts, 0, JSON.stringify([...mergedRoles]), confirmingEvidence, duplicate.id],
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
    if ((options.source ?? "extrator") === "usuario") invalidateStable(store, project.id);
    const reinforced = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!;
    recordLedgerEvent(store, {
      projectID: project.id,
      sessionID: slot.session_id,
      kind: "note.updated",
      entityType: "note",
      entityID: reinforced.id,
      payload: { noteID: reinforced.id, duplicate: true, statement: reinforced.statement, type: reinforced.type, status: reinforced.status },
    });
    maybeScheduleSnapshotRefresh(store, project.id);
    return { note: reinforced, duplicate: true };
  }

  const id = randomId("note");
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot,
                       confirmations, times_seen, importance, valid, source, conditions, authority, validation, agent_roles, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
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
        authority,
        validation,
        valid_until: null,
        archived: 0,
        agent_roles: agentRoles,
        created_at: ts,
        updated_at: ts,
        last_used_at: null,
        use_count: 0,
      }),
      options.source ?? "extrator",
      proposal.conditions ? normalizeWs(proposal.conditions).slice(0, 300) : null,
      authority,
      validation,
      agentRoles,
      ts,
      ts,
    ],
  );
  addSource(store, id, slot.id, "origem", location.evidenceType);
  for (const file of files) {
    store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [id, file, slot.commit_sha]);
  }
  const created = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  if (conflicts.length > 0) {
    for (const conflict of conflicts) {
      store.run("UPDATE notes SET status = 'contestada', updated_at = ? WHERE id = ?", [ts, conflict.id]);
      recordLedgerEvent(store, {
        projectID: project.id,
        sessionID: slot.session_id,
        kind: "note.contested",
        entityType: "note",
        entityID: conflict.id,
        payload: { noteID: conflict.id, conflictingNoteID: created.id, reason: "valores_ou_polaridade_incompativeis" },
      });
    }
    invalidateStable(store, project.id);
  }
  store.indexNote(created);
  ensureEmbedding(store, created, embedding.mode, embedding.dim);
  recordLedgerEvent(store, {
    projectID: project.id,
    sessionID: slot.session_id,
    kind: "note.created",
    entityType: "note",
    entityID: created.id,
    payload: { noteID: created.id, statement: created.statement, type: created.type, status: created.status, scope: created.scope, source: created.source },
  });
  if (proposal.replaces) replaceNote(store, proposal.replaces, id);
  if ((options.source ?? "extrator") === "usuario") invalidateStable(store, project.id);
  maybeScheduleSnapshotRefresh(store, project.id);
  return { note: created };
}

export function replaceNote(store: Store, oldID: string, newID: string): boolean {
  const old = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [oldID]);
  if (!old) return false;
  store.run("UPDATE notes SET valid = 0, replaced_by = ?, updated_at = ? WHERE id = ?", [newID, now(), oldID]);
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [old.project_id]);
  if (project) invalidateStable(store, project.id);
  recordLedgerEvent(store, {
    projectID: old.project_id,
    kind: "note.replaced",
    entityType: "note",
    entityID: oldID,
    payload: { noteID: oldID, replacedBy: newID },
  });
  return true;
}

export function saveExplicit(
  store: Store,
  project: ProjectRow,
  slot: SlotRow,
  statement: string,
  hint?: { type?: NoteType; scope?: Scope; roles?: string[] },
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
): SaveResult {
  const clean = stripMemoryPrefix(normalizeWs(statement));
  if (!clean) return { rejected: "vazio" };
  const type = hint?.type ?? inferTypeFromText(clean);
  const explicitGlobal = /\b(todos os projetos|em qualquer projeto|em todos os projetos|globalmente)\b/i.test(clean);
  const explicitProject = /\b(neste projeto|deste projeto|neste reposit[oó]rio|para este projeto|aqui)\b/i.test(clean);
  if (!hint?.scope && explicitGlobal && explicitProject) return { rejected: "escopo_ambiguo" };
  const scope: Scope = hint?.scope ?? (explicitGlobal ? "global" : "projeto");
  const evidence = normalizeWs(slot.user_text).includes(clean) ? clean : normalizeWs(slot.user_text).slice(0, 400);
  return saveVerifiedNote(
    store,
    project,
    slot,
    { statement: clean, type, scope, evidence, files: [], roles: hint?.roles },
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
  const affectedProjects = new Set<string>([projectID]);
  for (const id of noteIDs) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND (project_id = ? OR scope = 'global')", [id, projectID]);
    if (!note) continue;
    notes.push(note);
    // Tombstones e remoção devem cobrir apenas os projetos afetados por esta nota:
    // uma nota global afeta todos; uma nota local afeta apenas o próprio projeto.
    const noteProjects = new Set<string>([note.project_id]);
    if (note.scope === "global") {
      for (const row of store.all<{ id: string }>("SELECT id FROM projects")) noteProjects.add(row.id);
    }
    noteProjects.add(projectID);
    for (const project of noteProjects) affectedProjects.add(project);
    const sources = sourcesOf(store, id);
    store.run("DELETE FROM note_sources WHERE note_id = ?", [id]);
    store.run("DELETE FROM note_files WHERE note_id = ?", [id]);
    store.run("DELETE FROM note_aliases WHERE note_id = ?", [id]);
    store.run("DELETE FROM notes WHERE id = ?", [id]);
    const hash = sha1(normalizeWs(note.statement).toLowerCase());
    for (const project of noteProjects) {
      store.run("INSERT OR IGNORE INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)", [
        project,
        hash,
        note.statement,
        now(),
      ]);
    }
    recordLedgerEvent(store, {
      projectID: note.project_id,
      kind: "note.forgotten",
      entityType: "note",
      entityID: note.id,
      payload: { noteID: note.id, statement: note.statement, type: note.type, status: note.status, scope: note.scope },
    });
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
  for (const project of affectedProjects) invalidateStable(store, project);
  maybeScheduleSnapshotRefresh(store, projectID);
  return { preview: false, notes, deleted: notes.length, slotsDeleted };
}

function stripNoteIDs(raw: string, ids: Set<string>): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const filtered = parsed.filter((item) => !(typeof item === "string" && ids.has(item)));
    if (filtered.length === parsed.length) return null;
    return JSON.stringify(filtered);
  } catch {
    return null;
  }
}

const PURGE_MARKER = "[removido]";

function replaceStatementsDeep(value: unknown, statements: string[]): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    let next = value;
    let changed = false;
    for (const statement of statements) {
      if (!statement || !next.includes(statement)) continue;
      next = next.split(statement).join(PURGE_MARKER);
      changed = true;
    }
    return { value: changed ? next : value, changed };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const result = replaceStatementsDeep(item, statements);
      changed = changed || result.changed;
      return result.value;
    });
    return { value: changed ? mapped : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const result = replaceStatementsDeep(item, statements);
      changed = changed || result.changed;
      out[key] = result.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

function redactPayloadStatement(raw: string, statements: string[]): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = replaceStatementsDeep(parsed, statements);
    return result.changed ? JSON.stringify(result.value) : null;
  } catch {
    let next = raw;
    let changed = false;
    for (const statement of statements) {
      if (!statement || !next.includes(statement)) continue;
      next = next.split(statement).join(PURGE_MARKER);
      changed = true;
    }
    return changed ? next : null;
  }
}

export interface PurgeResult {
  purged: number;
  notes: NoteRow[];
  forgottenRemoved: number;
  ledgerEventsRedacted: number;
  referencesRemoved: number;
  slotsDeleted: number;
}

export function purgeNotes(
  store: Store,
  projectID: string,
  noteIDs: string[],
  options: { removeTurns?: boolean } = {},
): PurgeResult {
  const byID = new Map<string, NoteRow>();
  for (const id of noteIDs) {
    if (byID.has(id)) continue;
    const note = store.get<NoteRow>(
      "SELECT * FROM notes WHERE id = ? AND (project_id = ? OR scope = 'global')",
      [id, projectID],
    );
    if (note) byID.set(id, note);
  }
  const notes = [...byID.values()];
  if (notes.length === 0) {
    return { purged: 0, notes: [], forgottenRemoved: 0, ledgerEventsRedacted: 0, referencesRemoved: 0, slotsDeleted: 0 };
  }
  const ids = new Set(notes.map((note) => note.id));
  const affectedProjects = new Set<string>([projectID]);
  for (const note of notes) {
    affectedProjects.add(note.project_id);
    if (note.scope === "global") {
      for (const row of store.all<{ id: string }>("SELECT id FROM projects")) affectedProjects.add(row.id);
    }
  }

  // Remove referências de note_ids em colunas JSON/índices derivados por projeto.
  let referencesRemoved = 0;
  const jsonColumns: Array<{ table: string; column: string; hasUpdatedAt: boolean }> = [
    { table: "plan_steps", column: "note_ids", hasUpdatedAt: true },
    { table: "retrieval_usage", column: "note_ids", hasUpdatedAt: true },
    { table: "memory_outcomes", column: "note_ids", hasUpdatedAt: false },
    { table: "trigger_events", column: "note_ids", hasUpdatedAt: false },
    { table: "agent_strategies", column: "source_note_ids", hasUpdatedAt: true },
    { table: "slots", column: "reflex_json", hasUpdatedAt: true },
  ];
  for (const project of affectedProjects) {
    for (const target of jsonColumns) {
      const rows = store.all<{ id: string; value: string }>(
        `SELECT id, ${target.column} AS value FROM ${target.table} WHERE project_id = ?`,
        [project],
      );
      for (const row of rows) {
        const next = stripNoteIDs(row.value, ids);
        if (next === null) continue;
        if (target.hasUpdatedAt) {
          store.run(`UPDATE ${target.table} SET ${target.column} = ?, updated_at = ? WHERE id = ?`, [next, now(), row.id]);
        } else {
          store.run(`UPDATE ${target.table} SET ${target.column} = ? WHERE id = ?`, [next, row.id]);
        }
        referencesRemoved++;
      }
    }
    for (const noteID of ids) {
      const nodes = store.all<{ id: string }>(
        "SELECT id FROM graph_nodes WHERE project_id = ? AND node_type = 'note' AND entity_id = ?",
        [project, noteID],
      );
      for (const node of nodes) {
        store.run("DELETE FROM graph_edges WHERE project_id = ? AND (from_node_id = ? OR to_node_id = ?)", [
          project,
          node.id,
          node.id,
        ]);
        store.run("DELETE FROM graph_nodes WHERE id = ?", [node.id]);
        referencesRemoved++;
      }
      store.run("DELETE FROM memory_utility WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
        project,
        noteID,
      ]);
      store.run("DELETE FROM rag_feedback WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
        project,
        noteID,
      ]);
      store.run("DELETE FROM discard_log WHERE project_id = ? AND payload LIKE ?", [project, `%${noteID}%`]);
    }
  }
  for (const noteID of ids) {
    store.run("DELETE FROM agent_specializations WHERE note_id = ?", [noteID]);
    store.run("DELETE FROM revalidate_cache WHERE note_id = ?", [noteID]);
  }

  const forgotten = forgetNotes(store, projectID, notes.map((note) => note.id), {
    removeTurns: Boolean(options.removeTurns),
  });

  // Purge remove o marcador em todos os projetos afetados (inclusive para nota global).
  let forgottenRemoved = 0;
  for (const note of notes) {
    const hash = sha1(normalizeWs(note.statement).toLowerCase());
    for (const project of affectedProjects) {
      const count =
        store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
          project,
          hash,
        ])?.n ?? 0;
      if (count === 0) continue;
      store.run("DELETE FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [project, hash]);
      forgottenRemoved += count;
    }
  }

  // Anonimiza o enunciado em eventos de auditoria sem apagar o histórico inteiro.
  const statements = notes.map((note) => note.statement).filter(Boolean).sort((a, b) => b.length - a.length);
  let ledgerEventsRedacted = 0;
  for (const project of affectedProjects) {
    for (const row of store.all<{ id: string; payload: string }>("SELECT id, payload FROM ledger_events WHERE project_id = ?", [
      project,
    ])) {
      const next = redactPayloadStatement(row.payload, statements);
      if (next === null) continue;
      store.run("UPDATE ledger_events SET payload = ? WHERE id = ?", [next, row.id]);
      ledgerEventsRedacted++;
    }
    for (const row of store.all<{ id: string; payload: string | null }>(
      "SELECT id, payload FROM discard_log WHERE project_id = ? AND payload IS NOT NULL",
      [project],
    )) {
      if (!row.payload) continue;
      const next = redactPayloadStatement(row.payload, statements);
      if (next === null) continue;
      store.run("UPDATE discard_log SET payload = ? WHERE id = ?", [next, row.id]);
    }
  }
  maybeScheduleSnapshotRefresh(store, projectID);
  return {
    purged: notes.length,
    notes,
    forgottenRemoved,
    ledgerEventsRedacted,
    referencesRemoved,
    slotsDeleted: forgotten.slotsDeleted,
  };
}

export function archiveNotes(store: Store, projectID: string, noteIDs: string[]): { archived: number; notes: NoteRow[] } {
  const notes: NoteRow[] = [];
  const ts = now();
  for (const id of noteIDs) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND project_id = ? AND valid = 1", [id, projectID]);
    if (!note) continue;
    store.run("UPDATE notes SET valid = 0, archived = 1, updated_at = ? WHERE id = ?", [ts, id]);
    store.unindexNote(id);
    removeEmbedding(store, id);
    notes.push({ ...note, valid: 0, archived: 1, updated_at: ts });
    recordLedgerEvent(store, {
      projectID,
      kind: "note.archived",
      entityType: "note",
      entityID: id,
      payload: { noteID: id, statement: note.statement },
    });
  }
  if (notes.length) {
    invalidateStable(store, projectID);
    maybeScheduleSnapshotRefresh(store, projectID);
  }
  return { archived: notes.length, notes };
}

export function restoreNotes(
  store: Store,
  projectID: string,
  noteIDs: string[],
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
): { restored: number; notes: NoteRow[] } {
  const notes: NoteRow[] = [];
  const ts = now();
  for (const id of noteIDs) {
    const note = store.get<NoteRow>(
      "SELECT * FROM notes WHERE id = ? AND project_id = ? AND valid = 0 AND archived = 1 AND replaced_by IS NULL",
      [id, projectID],
    );
    if (!note) continue;
    const hash = sha1(normalizeWs(note.statement).toLowerCase());
    // Restauração explícita remove o marcador de esquecimento; sync automático continua bloqueado sem esta ação.
    store.run("DELETE FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, hash]);
    store.run("UPDATE notes SET valid = 1, archived = 0, updated_at = ? WHERE id = ?", [ts, id]);
    const restored = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
    store.indexNote(restored);
    ensureEmbedding(store, restored, embedding.mode, embedding.dim);
    notes.push(restored);
    recordLedgerEvent(store, {
      projectID,
      kind: "note.restored",
      entityType: "note",
      entityID: id,
      payload: { noteID: id, statement: restored.statement, intentional: true },
    });
  }
  if (notes.length) {
    invalidateStable(store, projectID);
    maybeScheduleSnapshotRefresh(store, projectID);
  }
  return { restored: notes.length, notes };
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
      if (dead.has(b.id) || a.type !== b.type || a.scope !== b.scope) continue;
      if (jaccard(a.statement, b.statement) < 0.85) continue;
      if (!semanticSignatureCompatible(a.statement, b.statement)) continue;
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
      recordLedgerEvent(store, {
        projectID,
        kind: "note.merged",
        entityType: "note",
        entityID: winner.id,
        payload: { winnerID: winner.id, loserID: loser.id },
      });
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
