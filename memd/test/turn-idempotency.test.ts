import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import type { Store } from "../src/db.ts";
import { Store as MemoryStore } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { endTurn, startTurn } from "../src/core/turn.ts";

const PROJECT_ID = "prj_turn_idem";
const SESSION_ID = "ses_turn_idem";
const DIRECTORY = "/tmp/prj_turn_idem";
const TOK = "restauracaoidempotente";
const USER_TEXT = `${TOK} verifica replay determinístico`;
const NOTE_ID = "note_turn_idem";
const CHECK_ID = "chk_turn_idem";
const T0 = 1_700_000_000_000;

function setup(): { store: Store; config: ReturnType<typeof defaultConfig> } {
  const store = new MemoryStore(":memory:");
  const config = defaultConfig();
  config.embeddings.mode = "off";
  config.map.enabled = false;
  config.snapshot.enabled = false;
  const project = ensureProject(store, { id: PROJECT_ID, directory: DIRECTORY });
  ensureSession(store, { sessionID: SESSION_ID, projectID: project.id, directory: project.directory });

  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, source,
                       agent_roles, created_at, updated_at)
     VALUES(?, ?, 'projeto', 'decisao', ?, 'confirmada', 'evidencia', 'assistente', 'extrator', '[]', ?, ?)`,
    [NOTE_ID, project.id, `${TOK} deve ser reutilizado sem duplicar efeitos`, T0, T0],
  );
  store.indexNote({ id: NOTE_ID, statement: `${TOK} deve ser reutilizado sem duplicar efeitos`, evidence: "evidencia" });

  store.run(
    `INSERT INTO checklist(id, project_id, trigger, instruction, status, confirmations, applications,
                           failures_before, failures_after, created_at, updated_at)
     VALUES(?, ?, 'trigger', 'instruction', 'ativa', 2, 0, 0, 0, ?, ?)`,
    [CHECK_ID, project.id, T0, T0],
  );
  return { store, config };
}

function count(store: Store, sql: string): number {
  return store.get<{ n: number }>(sql)?.n ?? 0;
}

function state(store: Store) {
  return {
    slots: count(store, "SELECT COUNT(*) AS n FROM slots"),
    noteUses: store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [NOTE_ID])?.use_count ?? -1,
    applications: store.get<{ applications: number }>("SELECT applications FROM checklist WHERE id = ?", [CHECK_ID])?.applications ?? -1,
    failuresAfter: store.get<{ failures_after: number }>("SELECT failures_after FROM checklist WHERE id = ?", [CHECK_ID])?.failures_after ?? -1,
    lastTurnAt: store.get<{ last_turn_at: number | null }>("SELECT last_turn_at FROM sessions WHERE id = ?", [SESSION_ID])?.last_turn_at ?? null,
    extractJobs: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'"),
    endHash: store.get<{ end_hash: string | null }>("SELECT end_hash FROM slots ORDER BY ts DESC LIMIT 1")?.end_hash ?? null,
  };
}

function endInput(slotID: string, ts: number) {
  return {
    project: { id: PROJECT_ID, directory: DIRECTORY },
    sessionID: SESSION_ID,
    slotID,
    userText: USER_TEXT,
    assistantText: "resposta determinística",
    tools: [{ name: "bash", input: { command: "bun test" }, status: "completed" as const }],
    checklistIDs: [CHECK_ID],
    failed: true,
    ts,
  };
}

describe("P1-04C — replay/reload de turno idempotente", () => {
  test("endTurn repetido com mesmo payload lógico não duplica efeitos colaterais", () => {
    const { store, config } = setup();
    try {
      const started = startTurn(store, config, {
        project: { id: PROJECT_ID, directory: DIRECTORY },
        sessionID: SESSION_ID,
        text: USER_TEXT,
        ts: T0,
      });
      expect(started.enabled).toBe(true);
      expect(started.slotID).toBeTruthy();
      expect(JSON.parse(started.slotID ? (store.get<{ reflex_json: string }>("SELECT reflex_json FROM slots WHERE id = ?", [started.slotID])?.reflex_json ?? "[]") : "[]")).toContain(NOTE_ID);

      const slotID = started.slotID;
      const first = endTurn(store, config, endInput(slotID, T0 + 10));
      expect(first.idempotent).toBe(false);
      expect(first.queued).toBe(true);

      const afterFirst = state(store);
      expect(afterFirst.noteUses).toBe(1);
      expect(afterFirst.applications).toBe(1);
      expect(afterFirst.failuresAfter).toBe(1);
      expect(afterFirst.lastTurnAt).toBe(T0 + 10);
      expect(afterFirst.extractJobs).toBe(1);
      expect(afterFirst.slots).toBe(1);
      expect(afterFirst.endHash).toBeTruthy();

      const replay = endTurn(store, config, endInput(slotID, T0 + 10));
      expect(replay).toEqual({ slotID, queued: false, reused: true, idempotent: true });
      expect(state(store)).toEqual(afterFirst);
    } finally {
      store.close();
    }
  });

  test("startTurn sem ID reutiliza slot aberto; endTurn único produz um turno efetivo", () => {
    const { store, config } = setup();
    try {
      const input = {
        project: { id: PROJECT_ID, directory: DIRECTORY },
        sessionID: SESSION_ID,
        text: USER_TEXT,
        ts: T0,
      };
      const firstStart = startTurn(store, config, input);
      expect(firstStart.enabled).toBe(true);
      expect(count(store, "SELECT COUNT(*) AS n FROM slots")).toBe(1);

      const reloaded = startTurn(store, config, { ...input, ts: T0 + 5 });
      expect(reloaded.slotID).toBe(firstStart.slotID);
      expect(count(store, "SELECT COUNT(*) AS n FROM slots")).toBe(1);

      const ended = endTurn(store, config, endInput(firstStart.slotID, T0 + 20));
      expect(ended.idempotent).toBe(false);
      expect(ended.queued).toBe(true);
      const afterEnd = state(store);
      expect(afterEnd.slots).toBe(1);
      expect(afterEnd.applications).toBe(1);
      expect(afterEnd.failuresAfter).toBe(1);
      expect(afterEnd.extractJobs).toBe(1);
      expect(afterEnd.noteUses).toBe(1);

      // Slot encerrado não é reaproveitado como "aberto".
      const next = startTurn(store, config, { ...input, ts: T0 + 30 });
      expect(next.slotID).not.toBe(firstStart.slotID);
      expect(count(store, "SELECT COUNT(*) AS n FROM slots")).toBe(2);
    } finally {
      store.close();
    }
  });

  test("payload lógico divergente aplica efeitos novamente (turno normal inalterado)", () => {
    const { store, config } = setup();
    try {
      const started = startTurn(store, config, {
        project: { id: PROJECT_ID, directory: DIRECTORY },
        sessionID: SESSION_ID,
        text: USER_TEXT,
        ts: T0,
      });
      const slotID = started.slotID;
      const first = endTurn(store, config, endInput(slotID, T0 + 10));
      expect(first.queued).toBe(true);
      const afterFirst = state(store);

      const changed = endTurn(store, config, { ...endInput(slotID, T0 + 20), assistantText: "resposta diferente" });
      expect(changed.idempotent).toBe(false);
      const afterSecond = state(store);
      expect(afterSecond.applications).toBe(afterFirst.applications + 1);
      expect(afterSecond.failuresAfter).toBe(afterFirst.failuresAfter + 1);
      expect(afterSecond.noteUses).toBe(afterFirst.noteUses + 1);
      // Dedupe existente de extract_turn por payload de slot é preservado.
      expect(afterSecond.extractJobs).toBe(afterFirst.extractJobs);
    } finally {
      store.close();
    }
  });
});
