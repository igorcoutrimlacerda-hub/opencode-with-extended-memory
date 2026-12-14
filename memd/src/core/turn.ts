import type { Config } from "../config.ts";
import type { NoteRow, ProjectRow, SlotRow, Store } from "../db.ts";
import { clip, jaccard, normalizeWs, now, randomId, redact } from "../util.ts";
import { recordApplication, recordOutcome } from "./checklist.ts";
import { findForgetCandidates, forgetNotes, saveExplicit } from "./notes.ts";
import { markNotesUsed } from "./search.ts";
import { ensureProject, ensureSession, isExcluded, touchSessionTurn } from "./projects.ts";
import { reflex } from "./search.ts";
import type { ProjectRef, ToolAction } from "./types.ts";
import { fullSlotText, wantsForget, wantsRemember } from "./verify.ts";

export interface StartTurnInput {
  project: ProjectRef;
  sessionID: string;
  slotID?: string;
  messageID?: string;
  text: string;
  branch?: string;
  commit?: string;
  ts?: number;
}

export interface StartTurnResult {
  enabled: boolean;
  slotID: string;
  reflex: { notes: Array<{ id: string; statement: string; status: string; type: string }>; slots: number };
  saved?: Array<{ id: string; statement: string; duplicate: boolean }>;
  forgot?: Array<{ id: string; statement: string }>;
}

function ensureSlot(store: Store, project: ProjectRow, input: StartTurnInput): SlotRow {
  const id = input.slotID ?? (input.messageID ? `slot_${input.messageID}` : randomId("slot"));
  const existing = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id]);
  const ts = input.ts ?? now();
  if (existing) {
    store.run("UPDATE slots SET user_text = ?, branch = ?, commit_sha = ?, ts = ? WHERE id = ?", [
      redact(input.text),
      input.branch ?? existing.branch,
      input.commit ?? existing.commit_sha,
      ts,
      id,
    ]);
    return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id])!;
  }
  const count = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM slots WHERE session_id = ?", [input.sessionID])?.n ?? 0;
  store.run(
    `INSERT INTO slots(id, project_id, session_id, message_id, turn_index, ts, branch, commit_sha, user_text, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      project.id,
      input.sessionID,
      input.messageID ?? null,
      count + 1,
      ts,
      input.branch ?? "",
      input.commit ?? "",
      redact(input.text),
      ts,
    ],
  );
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id])!;
}

export function startTurn(store: Store, config: Config, input: StartTurnInput): StartTurnResult {
  const project = ensureProject(store, input.project);
  if (isExcluded(project.directory, config.exclude) || project.excluded === 1) {
    return { enabled: false, slotID: "", reflex: { notes: [], slots: 0 } };
  }
  ensureSession(store, { sessionID: input.sessionID, projectID: project.id, directory: project.directory });
  let slot = ensureSlot(store, project, input);
  store.run("UPDATE slots SET user_text = ? WHERE id = ?", [redact(input.text), slot.id]);
  slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slot.id])!;

  const result = reflex(store, project.id, input.text);
  const ids = result.notes.map((hit) => hit.note.id);
  store.run("UPDATE slots SET reflex_json = ? WHERE id = ?", [JSON.stringify(ids), slot.id]);

  const saved: NonNullable<StartTurnResult["saved"]> = [];
  if (wantsRemember(input.text)) {
    const save = saveExplicit(store, project, slot, input.text, undefined, config.embeddings);
    if (save.note) saved.push({ id: save.note.id, statement: save.note.statement, duplicate: Boolean(save.duplicate) });
    else if (save.rejected) {
      store.run("INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, ?, ?)", [
        randomId("disc"),
        project.id,
        input.sessionID,
        now(),
        `pedido_explicito:${save.rejected}`,
        JSON.stringify({ text: clip(input.text, 500) }),
      ]);
    }
  }

  const forgot: NonNullable<StartTurnResult["forgot"]> = [];
  if (wantsForget(input.text)) {
    const candidates = findForgetCandidates(store, project.id, input.text, 5);
    const strong = candidates.filter((note) => jaccard(note.statement, input.text) >= 0.4).slice(0, 1);
    for (const note of strong) {
      forgetNotes(store, project.id, [note.id]);
      forgot.push({ id: note.id, statement: note.statement });
    }
  }

  return {
    enabled: true,
    slotID: slot.id,
    reflex: {
      notes: result.notes.slice(0, 8).map((hit) => ({
        id: hit.note.id,
        statement: hit.note.statement,
        status: hit.note.status,
        type: hit.note.type,
      })),
      slots: result.slots.length,
    },
    saved,
    forgot,
  };
}

export interface EndTurnInput {
  project: ProjectRef;
  sessionID: string;
  slotID?: string;
  messageID?: string;
  userText?: string;
  assistantText?: string;
  tools?: ToolAction[];
  branch?: string;
  commit?: string;
  ts?: number;
  checklistIDs?: string[];
  failed?: boolean;
}

function pathsFromTools(tools: ToolAction[]): string[] {
  const files = new Set<string>();
  for (const tool of tools) {
    const input = tool.input ?? {};
    for (const key of ["filePath", "path", "file", "filename"]) {
      const value = input[key];
      if (typeof value !== "string" || !value) continue;
      if (value.length > 260 || value.includes("\n")) continue;
      files.add(value);
    }
  }
  return [...files].slice(0, 40);
}

export function endTurn(store: Store, config: Config, input: EndTurnInput): { slotID: string; queued: boolean } {
  const project = ensureProject(store, input.project);
  if (isExcluded(project.directory, config.exclude) || project.excluded === 1) return { slotID: "", queued: false };
  ensureSession(store, { sessionID: input.sessionID, projectID: project.id, directory: project.directory });
  const id = input.slotID ?? (input.messageID ? `slot_${input.messageID}` : randomId("slot"));
  const existing = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id]);
  const ts = input.ts ?? now();
  const tools = (input.tools ?? []).slice(0, 60).map((tool) => ({
    name: tool.name,
    input: tool.input ?? {},
    status: tool.status ?? "completed",
    error: tool.error ? redact(clip(tool.error, 2000)) : undefined,
    content: tool.content ? redact(clip(tool.content, 2000)) : undefined,
    metadata: tool.metadata,
  }));
  const actions = tools.map((tool) => {
    const command = typeof tool.input.command === "string" ? tool.input.command : "";
    return `${tool.name} ${tool.status}${command ? ` ${command}` : ""}${tool.error ? ` erro: ${tool.error.slice(0, 160)}` : ""}`;
  });
  const commands = tools
    .map((tool) => (typeof tool.input.command === "string" ? tool.input.command : ""))
    .filter(Boolean)
    .slice(0, 40);
  const errors = tools
    .filter((tool) => tool.status === "error" || tool.error)
    .map((tool) => redact(clip(tool.error ?? tool.content ?? "", 2000)))
    .filter(Boolean)
    .slice(0, 20);
  const files = pathsFromTools(tools);
  const assistantText = redact(clip(input.assistantText ?? "", 20_000));
  const userText = redact(input.userText ?? existing?.user_text ?? "");

  if (existing) {
    store.run(
      `UPDATE slots SET project_id = ?, session_id = ?, message_id = COALESCE(?, message_id), ts = ?, branch = ?,
                        commit_sha = ?, user_text = ?, assistant_text = ?, actions_text = ?, tools_json = ?,
                        files_json = ?, commands_json = ?, errors_json = ? WHERE id = ?`,
      [
        project.id,
        input.sessionID,
        input.messageID ?? null,
        ts,
        input.branch ?? existing.branch,
        input.commit ?? existing.commit_sha,
        userText || existing.user_text,
        assistantText,
        actions.join("\n"),
        JSON.stringify(tools),
        JSON.stringify(files),
        JSON.stringify(commands),
        JSON.stringify(errors),
        id,
      ],
    );
  } else {
    store.run(
      `INSERT INTO slots(id, project_id, session_id, message_id, turn_index, ts, branch, commit_sha, user_text,
                         assistant_text, actions_text, tools_json, files_json, commands_json, errors_json, created_at)
       VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        project.id,
        input.sessionID,
        input.messageID ?? null,
        ts,
        input.branch ?? "",
        input.commit ?? "",
        userText,
        assistantText,
        actions.join("\n"),
        JSON.stringify(tools),
        JSON.stringify(files),
        JSON.stringify(commands),
        JSON.stringify(errors),
        ts,
      ],
    );
  }
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id])!;
  store.indexSlot(slot);
  touchSessionTurn(store, input.sessionID, ts);

  let used: string[] = [];
  try {
    used = JSON.parse(existing?.reflex_json ?? "[]") as string[];
  } catch {
    used = [];
  }
  markNotesUsed(store, used.filter((noteID) => typeof noteID === "string"), ts);

  if (input.checklistIDs?.length) {
    recordApplication(store, input.checklistIDs);
    recordOutcome(store, project.id, input.checklistIDs, Boolean(input.failed));
  }

  const unchanged =
    existing &&
    existing.assistant_text === assistantText &&
    existing.actions_text === actions.join("\n") &&
    existing.user_text === (userText || existing.user_text);
  if (unchanged) return { slotID: id, queued: false };
  const payload = JSON.stringify({ slotID: id });
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'extract_turn' AND state IN ('pendente', 'rodando') AND payload = ? LIMIT 1",
    [payload],
  );
  if (!pending) store.enqueue({ kind: "extract_turn", projectID: project.id, sessionID: input.sessionID, payload: { slotID: id } });
  return { slotID: id, queued: !pending };
}

export interface AttentionInput {
  project: ProjectRef;
  sessionID: string;
  signal: string;
  query: string;
}

export function attention(
  store: Store,
  config: Config,
  input: AttentionInput,
): { ids: string[]; text: string } {
  const project = ensureProject(store, input.project);
  ensureSession(store, { sessionID: input.sessionID, projectID: project.id, directory: project.directory });
  const hits = reflex(store, project.id, input.query).notes.slice(0, 5);
  const ids = hits.map((hit) => hit.note.id);
  store.run(
    "INSERT INTO trigger_events(id, project_id, session_id, ts, signal, query, action, outcome, note_ids, created_at) VALUES(?, ?, ?, ?, ?, ?, 'injete', 'pendente', ?, ?)",
    [randomId("trg"), project.id, input.sessionID, now(), input.signal, clip(input.query, 400), JSON.stringify(ids), now()],
  );
  const text = hits
    .map((hit) => {
      const note = hit.note;
      const status = note.status === "confirmada" ? "confirmada" : "hipótese";
      return `- [${status}|${note.type}] ${note.statement}`;
    })
    .join("\n");
  return { ids, text };
}

export function slotContext(store: Store, slotID: string): string {
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
  return slot ? fullSlotText(slot) : "";
}

export function noteSummary(note: NoteRow): string {
  const status = note.status === "confirmada" ? "confirmada" : "hipótese";
  return `[${status}|${note.type}] ${normalizeWs(note.statement)}`;
}
