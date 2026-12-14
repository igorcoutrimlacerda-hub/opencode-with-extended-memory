import type { NoteRow, ProjectRow, SessionRow, SlotRow, Store } from "../db.ts";
import type { Config } from "../config.ts";
import { estimateTokens, now, sha1, shortHash } from "../util.ts";
import { type CheckBlock, activeChecklist } from "./checklist.ts";
import { checkStale, staleFromCache } from "./revalidate.ts";
import { searchNotes } from "./search.ts";
import { openTasks } from "./tasks.ts";
import type { EvidenceType } from "./types.ts";

const PT = {
  stableTitle: "## Memória do projeto (estável)",
  preferences: "### Preferências",
  project: "### Projeto",
  tasks: "### Tarefas abertas",
  dynamicTitle: "## Memória (adendo desta chamada)",
  results: "Resultados da busca local",
  attention: "Atenção",
  checklist: "Checklist aprendido",
  board: "Quadro de trabalho",
  rules:
    "O código, os testes e os arquivos atuais têm precedência sobre qualquer item de memória. " +
    "Itens marcados como hipótese não são fatos: verifique antes de usar. " +
    "Itens marcados [revalidar] apontam para arquivos que mudaram desde o registro.",
  empty: "(sem memória relevante)",
};

const EN = {
  stableTitle: "## Project memory (stable)",
  preferences: "### Preferences",
  project: "### Project",
  tasks: "### Open tasks",
  dynamicTitle: "## Memory (this call only)",
  results: "Local search results",
  attention: "Attention",
  checklist: "Learned checklist",
  board: "Working board",
  rules:
    "Current code, tests and files take precedence over any memory item. " +
    "Items labeled as hypotheses are not facts: verify before use. " +
    "Items marked [revalidate] point to files that changed since they were recorded.",
  empty: "(no relevant memory)",
};

function labels(locale: Config["locale"]) {
  return locale === "en" ? EN : PT;
}

function typeLabel(note: NoteRow): string {
  return note.type;
}

function noteLine(note: NoteRow & { files?: string[] }, stale: boolean, withStatus = true): string {
  const status = withStatus ? (note.status === "confirmada" ? "confirmada" : "hipótese") : "";
  const prefix = status ? `[${status}|${typeLabel(note)}] ` : "";
  const files = note.files?.length ? ` (${note.files.join(", ")})` : "";
  const flag = stale ? " [revalidar]" : "";
  return `- ${prefix}${note.statement}${files}${flag}`;
}

function noteFilePaths(store: Store, noteID: string): string[] {
  return store.all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ?", [noteID]).map((row) => row.path);
}

function withFiles(store: Store, note: NoteRow): NoteRow & { files: string[] } {
  return { ...note, files: noteFilePaths(store, note.id) };
}

function appendLines(budgetTokens: number, header: string, lines: string[]): string[] {
  if (lines.length === 0) return [];
  let used = estimateTokens(header);
  const out = [header];
  for (const line of lines) {
    const cost = estimateTokens(line);
    if (used + cost > budgetTokens) break;
    out.push(line);
    used += cost;
  }
  return out.length > 1 ? out : [];
}

export function stableNotes(store: Store, projectID: string): { preferences: NoteRow[]; facts: NoteRow[] } {
  const notes = store.all<NoteRow>(
    `SELECT * FROM notes
      WHERE valid = 1 AND status = 'confirmada' AND (project_id = ? OR scope = 'global')
      ORDER BY importance DESC, updated_at DESC
      LIMIT 400`,
    [projectID],
  );
  return {
    preferences: notes.filter((note) => note.type === "preferencia"),
    facts: notes.filter((note) => note.type !== "preferencia"),
  };
}

export function buildStableBlock(store: Store, project: ProjectRow, config: Config): string {
  const t = labels(config.locale);
  const { preferences, facts } = stableNotes(store, project.id);
  const tasks = openTasks(store, project.id, 20);
  const lines: string[] = [t.stableTitle];

  const prefLines = preferences
    .slice(0, 24)
    .map((note) => noteLine(withFiles(store, note), false, note.status === "confirmada"));
  lines.push(...appendLines(config.injection.preferenceTokens, t.preferences, prefLines));

  const factLines = facts
    .slice(0, 60)
    .map((note) => noteLine(withFiles(store, note), false, note.status === "confirmada"));
  lines.push(...appendLines(config.injection.projectTokens, t.project, factLines));

  const taskLines = tasks
    .slice(0, 12)
    .map((task) => `- ${task.title}${task.next_steps ? ` — ${task.next_steps}` : ""}`);
  lines.push(...appendLines(config.injection.taskTokens, t.tasks, taskLines));

  return lines.join("\n");
}

export interface DynamicInput {
  project: ProjectRow;
  session: SessionRow;
  slot?: SlotRow | null;
  reflexNoteIDs?: string[];
  query?: string;
  attention?: string;
  head?: string;
  /** Stable block already in the prompt; notes it contains are not repeated in the addendum. */
  stableText?: string;
  hybrid?: boolean;
}

export interface DynamicBlock {
  text: string;
  noteIDs: string[];
  checklistIDs: string[];
  hash: string;
  tokens: number;
}

export function buildDynamicBlock(store: Store, input: DynamicInput, config: Config): DynamicBlock {
  const t = labels(config.locale);
  const query = input.query ?? input.slot?.user_text ?? "";
  const noteIDs = new Set<string>();
  const lines: string[] = [t.dynamicTitle];

  let hits: NoteRow[] = [];
  const candidateIDs = input.reflexNoteIDs ?? [];
  if (candidateIDs.length > 0) {
    hits = candidateIDs
      .map((id) => store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]))
      .filter((note): note is NoteRow => Boolean(note));
  } else if (input.slot) {
    try {
      const ids = JSON.parse(input.slot.reflex_json) as string[];
      if (Array.isArray(ids) && ids.length > 0) {
        hits = ids
          .map((id) => store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]))
          .filter((note): note is NoteRow => Boolean(note));
      }
    } catch {
      hits = [];
    }
  }
  if (hits.length === 0 && query) {
    hits = searchNotes(store, {
      projectID: input.project.id,
      query,
      includeHypotheses: true,
      includeGlobal: true,
      limit: 12,
      hybrid: input.hybrid ?? false,
    }).map((hit) => hit.note);
  }

  const budget = { remaining: 10 };
  const rendered: string[] = [];
  let used = estimateTokens(t.dynamicTitle) + estimateTokens(t.results);
  for (const note of hits.slice(0, 12)) {
    if (input.stableText?.includes(note.statement)) continue;
    const full = withFiles(store, note);
    const stale = checkStale(store, note, input.project.directory, input.head ?? "", budget).stale;
    const line = noteLine(full, stale, true);
    const cost = estimateTokens(line);
    if (used + cost > config.injection.dynamicTokens * 0.55) break;
    rendered.push(line);
    used += cost;
    noteIDs.add(note.id);
  }
  if (rendered.length > 0) lines.push("", t.results, ...rendered);

  const attentionLines: string[] = [];
  if (input.attention) attentionLines.push(input.attention);
  const triggers = store.all<{ note_ids: string }>(
    "SELECT note_ids FROM trigger_events WHERE session_id = ? AND outcome = 'pendente' ORDER BY ts DESC LIMIT 3",
    [input.session.id],
  );
  for (const trigger of triggers) {
    try {
      const ids = JSON.parse(trigger.note_ids) as string[];
      for (const id of ids) {
        const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]);
        if (!note || noteIDs.has(note.id)) continue;
        if (input.stableText?.includes(note.statement)) continue;
        const stale = staleFromCache(store, note.id, input.head ?? "");
        attentionLines.push(noteLine(withFiles(store, note), stale));
        noteIDs.add(note.id);
      }
    } catch {
      // ignore malformed payload
    }
  }
  if (attentionLines.length > 0) lines.push("", t.attention, ...attentionLines);

  const checks = activeChecklist(store, input.project.id, 7);
  const checklistIDs = checks.map((check) => check.id);
  if (checks.length > 0) {
    lines.push("", t.checklist);
    for (const check of checks) lines.push(`- ${check.instruction}${check.trigger ? ` _(quando: ${check.trigger})_` : ""}`);
  }

  const board = store.get<{ content: string }>(
    "SELECT content FROM whiteboard WHERE project_id = ? AND session_id = ?",
    [input.project.id, input.session.id],
  );
  if (board?.content.trim()) {
    lines.push("", t.board, board.content.trim().slice(0, config.injection.whiteboardTokens * 4));
  }

  if (lines.length === 1) return { text: "", noteIDs: [], checklistIDs: [], hash: "", tokens: 0 };
  lines.push("", t.rules);
  const text = lines.join("\n");
  return { text, noteIDs: [...noteIDs], checklistIDs, hash: shortHash(text), tokens: estimateTokens(text) };
}

export interface InjectResult {
  stable: { text: string; hash: string; tokens: number; frozen: boolean };
  dynamic: DynamicBlock;
  now: number;
}

export function inject(store: Store, input: DynamicInput, config: Config): InjectResult {
  let stableText = input.session.stable_text;
  let frozen = true;
  if (stableText === null) {
    stableText = buildStableBlock(store, input.project, config);
    frozen = false;
    const hash = shortHash(stableText);
    store.run("UPDATE sessions SET stable_text = ?, stable_hash = ?, stable_tokens = ? WHERE id = ?", [
      stableText,
      hash,
      estimateTokens(stableText),
      input.session.id,
    ]);
    input.session = { ...input.session, stable_text: stableText, stable_hash: hash };
  }
  const dynamic = buildDynamicBlock(store, { ...input, stableText }, config);
  return {
    stable: {
      text: stableText,
      hash: input.session.stable_hash ?? shortHash(stableText),
      tokens: input.session.stable_tokens ?? estimateTokens(stableText),
      frozen,
    },
    dynamic,
    now: now(),
  };
}

/** Deterministic working-state summary for compaction; no model call. */
export function workingState(store: Store, projectID: string, sessionID: string): string {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  const episode = store.get<{ goal: string; outcome: string; state: string }>(
    "SELECT goal, outcome, state FROM episodes WHERE session_id = ? AND project_id = ? ORDER BY started_at DESC LIMIT 1",
    [sessionID, projectID],
  );
  const tasks = openTasks(store, projectID, 8);
  const slots = store.all<SlotRow>(
    "SELECT * FROM slots WHERE session_id = ? ORDER BY ts DESC LIMIT 12",
    [sessionID],
  );
  const files = new Set<string>();
  const errors: string[] = [];
  for (const slot of slots) {
    try {
      for (const file of JSON.parse(slot.files_json) as string[]) files.add(file);
    } catch {
      // ignore
    }
    try {
      const parsed = JSON.parse(slot.errors_json) as string[];
      for (const error of parsed.slice(0, 2)) if (error) errors.push(error.slice(0, 240));
    } catch {
      // ignore
    }
  }
  const lines: string[] = [];
  lines.push(`Objetivo: ${episode?.goal || slots[slots.length - 1]?.user_text.slice(0, 240) || "não registrado"}`);
  if (episode?.outcome) lines.push(`Resultado até agora: ${episode.outcome}`);
  if (tasks.length) lines.push(`Próximos passos: ${tasks.map((task) => `${task.title}${task.next_steps ? ` (${task.next_steps})` : ""}`).join("; ")}`);
  if (files.size) lines.push(`Arquivos em edição: ${[...files].slice(0, 12).join(", ")}`);
  if (errors.length) lines.push(`Erros recentes: ${errors.slice(0, 4).join(" | ")}`);
  lines.push(`Projeto: ${project?.name ?? projectID}. Preserve as decisões e correções do usuário registradas na memória.`);
  return lines.join("\n");
}

export function evidenceRank(type: EvidenceType): number {
  return type === "teste" ? 4 : type === "ferramenta" ? 3 : type === "usuario" ? 2 : 1;
}

export function stableHash(text: string): string {
  return sha1(text);
}
