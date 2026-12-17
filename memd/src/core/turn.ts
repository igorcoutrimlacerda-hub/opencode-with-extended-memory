import type { Config } from "../config.ts";
import { maybeScheduleSnapshotRefresh } from "../snapshot-scheduler.ts";
import type { NoteRow, ProjectRow, SlotRow, Store } from "../db.ts";
import { clip, jaccard, normalizeWs, now, randomId, redact, sha1 } from "../util.ts";
import { recordApplication, recordOutcome } from "./checklist.ts";
import { findForgetCandidates, saveExplicit } from "./notes.ts";
import { markNotesUsed } from "./search.ts";
import { ensureProject, ensureSession, isExcluded, touchSessionTurn } from "./projects.ts";
import { getProjectMap, maybeScheduleMapRefresh } from "../maps.ts";
import { reflex } from "./search.ts";
import type { ProjectRef, ToolAction } from "./types.ts";
import { fullSlotText, wantsForget, wantsRemember } from "./verify.ts";

const OPEN_SLOT_REUSE_MS = 6 * 60 * 60 * 1000;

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
  forgetCandidates?: Array<{ id: string; statement: string; type: string }>;
}

function findReusableOpenSlot(store: Store, projectID: string, sessionID: string, text: string, ts: number): SlotRow | undefined {
  const normalized = normalizeWs(redact(text));
  if (!normalized) return undefined;
  const candidate = store.get<SlotRow>(
    `SELECT * FROM slots
      WHERE project_id = ? AND session_id = ? AND end_hash IS NULL
        AND (assistant_text = '' OR assistant_text IS NULL)
        AND ts >= ?
      ORDER BY ts DESC LIMIT 1`,
    [projectID, sessionID, ts - OPEN_SLOT_REUSE_MS],
  );
  if (!candidate) return undefined;
  return normalizeWs(candidate.user_text ?? "") === normalized ? candidate : undefined;
}

function ensureSlot(store: Store, project: ProjectRow, input: StartTurnInput): SlotRow {
  const explicitID = input.slotID ?? (input.messageID ? `slot_${input.messageID}` : undefined);
  const ts = input.ts ?? now();
  if (explicitID) {
    const existing = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [explicitID]);
    if (existing) {
      store.run("UPDATE slots SET user_text = ?, branch = ?, commit_sha = ?, ts = ? WHERE id = ?", [
        redact(input.text),
        input.branch ?? existing.branch,
        input.commit ?? existing.commit_sha,
        ts,
        explicitID,
      ]);
      return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [explicitID])!;
    }
  } else {
    const reusable = findReusableOpenSlot(store, project.id, input.sessionID, input.text, ts);
    if (reusable) {
      store.run("UPDATE slots SET user_text = ?, branch = ?, commit_sha = ?, ts = ? WHERE id = ?", [
        redact(input.text),
        input.branch ?? reusable.branch,
        input.commit ?? reusable.commit_sha,
        ts,
        reusable.id,
      ]);
      return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [reusable.id])!;
    }
  }
  const id = explicitID ?? randomId("slot");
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
  const existingMap = getProjectMap(store, project.id);
  if (!existingMap || (input.commit && existingMap.sourceCommitSha && input.commit !== existingMap.sourceCommitSha)) {
    maybeScheduleMapRefresh(store, config, project.id);
  maybeScheduleSnapshotRefresh(store, project.id, config);
  }
  let slot = ensureSlot(store, project, input);
  store.run("UPDATE slots SET user_text = ? WHERE id = ?", [redact(input.text), slot.id]);
  slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slot.id])!;

  const result = reflex(store, project.id, input.text, config.embeddings.mode === "hash");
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
  const forgetCandidates: NonNullable<StartTurnResult["forgetCandidates"]> = [];
  if (wantsForget(input.text)) {
    // Pedido em linguagem natural é apenas pré-visualização: preserva notas e quadro até confirmação por ID.
    const candidates = findForgetCandidates(store, project.id, input.text, 5);
    for (const note of candidates) forgetCandidates.push({ id: note.id, statement: note.statement, type: note.type });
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
    ...(forgetCandidates.length > 0 ? { forgetCandidates } : {}),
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

function endHashFor(input: {
  userText: string;
  assistantText: string;
  actions: string[];
  tools: unknown[];
  files: string[];
  commands: string[];
  errors: string[];
  checklistIDs: string[];
  failed: boolean;
}): string {
  return sha1(
    JSON.stringify({
      userText: input.userText,
      assistantText: input.assistantText,
      actions: input.actions,
      tools: input.tools,
      files: input.files,
      commands: input.commands,
      errors: input.errors,
      checklistIDs: [...input.checklistIDs].sort(),
      failed: Boolean(input.failed),
    }),
  );
}

export function endTurn(store: Store, config: Config, input: EndTurnInput): { slotID: string; queued: boolean; reused?: boolean; idempotent?: boolean } {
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
  const checklistIDs = (input.checklistIDs ?? []).filter((item): item is string => typeof item === "string");
  const endHash = endHashFor({
    userText: userText || existing?.user_text || "",
    assistantText,
    actions,
    tools,
    files,
    commands,
    errors,
    checklistIDs,
    failed: Boolean(input.failed),
  });

  // Idempotência total de replay: mesmo payload lógico final => sem efeitos colaterais.
  // Comparado ANTES de qualquer UPDATE/INSERT para não tocar ts/branch/commit_sha nem reindexar.
  if (existing?.end_hash && existing.end_hash === endHash) {
    return { slotID: id, queued: false, reused: true, idempotent: true };
  }
  // COR-05: não assume nem sobrescreve slot pertencente a outro projeto/sessão.
  if (existing && (existing.project_id !== project.id || (existing.session_id && existing.session_id !== input.sessionID))) {
    return { slotID: id, queued: false };
  }

  const payload = JSON.stringify({ slotID: id });
  const txState: { result: "replay" | "ownership" | "done" } = { result: "done" };

  store.tx(() => {
    const current = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id]);
    if (current?.end_hash && current.end_hash === endHash) {
      txState.result = "replay";
      return;
    }
    if (current && (current.project_id !== project.id || (current.session_id && current.session_id !== input.sessionID))) {
      txState.result = "ownership";
      return;
    }
    if (current) {
      store.run(
        `UPDATE slots SET message_id = COALESCE(?, message_id), ts = ?, branch = ?,
                          commit_sha = ?, user_text = ?, assistant_text = ?, actions_text = ?, tools_json = ?,
                          files_json = ?, commands_json = ?, errors_json = ? WHERE id = ?`,
        [
          input.messageID ?? null,
          ts,
          input.branch ?? current.branch,
          input.commit ?? current.commit_sha,
          userText || current.user_text,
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

    let used: string[] = [];
    try {
      used = JSON.parse((current?.reflex_json ?? slot.reflex_json) || "[]") as string[];
    } catch {
      used = [];
    }
    const usedIDs = used.filter((noteID): noteID is string => typeof noteID === "string");
    touchSessionTurn(store, input.sessionID, ts);
    markNotesUsed(store, usedIDs, ts);
    if (checklistIDs.length) {
      recordApplication(store, checklistIDs);
      recordOutcome(store, project.id, checklistIDs, Boolean(input.failed));
    }
    store.run("UPDATE slots SET end_hash = ?, updated_at = ? WHERE id = ?", [endHash, ts, id]);
  });

  if (txState.result === "replay") return { slotID: id, queued: false, reused: true, idempotent: true };
  if (txState.result === "ownership") return { slotID: id, queued: false };

  // Debounced idempotent refresh: catches shell/bash edits too, without creating commits when nothing changed.
  maybeScheduleMapRefresh(store, config, project.id);
  maybeScheduleSnapshotRefresh(store, project.id, config);

  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'extract_turn' AND state IN ('pendente', 'rodando') AND payload = ? LIMIT 1",
    [payload],
  );
  if (!pending) store.enqueue({ kind: "extract_turn", projectID: project.id, sessionID: input.sessionID, payload: { slotID: id } });
  return { slotID: id, queued: !pending, idempotent: false };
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
  const hits = reflex(store, project.id, input.query, config.embeddings.mode === "hash").notes.slice(0, 5);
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
