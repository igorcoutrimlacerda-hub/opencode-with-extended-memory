import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type NoteRow, type SlotRow } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { startTurn } from "../src/core/turn.ts";
import {
  archiveNotes,
  forgetNotes,
  purgeNotes,
  saveVerifiedNote,
} from "../src/core/notes.ts";
import { supportCheck } from "../src/core/verify.ts";
import { now, sha1, normalizeWs } from "../src/util.ts";

function baseConfig() {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.git = { ...config.git, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  return config;
}

function slotFor(store: Store, projectID: string, directory: string, text: string, sessionID = "ses_e5"): SlotRow {
  const context = baseConfig();
  const started = startTurn(store, context, {
    project: { id: projectID, directory },
    sessionID,
    text,
  });
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
}

function insertNote(
  store: Store,
  input: { id: string; projectID: string; statement: string; scope?: string; status?: string },
): NoteRow {
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen, importance, valid, source, created_at, updated_at)
     VALUES(?, ?, ?, 'decisao', ?, ?, ?, 'usuario', 0, 1, 0.7, 1, 'usuario', ?, ?)`,
    [
      input.id,
      input.projectID,
      input.scope ?? "projeto",
      input.statement,
      input.status ?? "confirmada",
      input.statement,
      ts,
      ts,
    ],
  );
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [input.id])!;
  store.indexNote(note);
  return note;
}

function count(store: Store, sql: string, params: Array<string | number> = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

describe("v0.4.1 E5 — esquecimento e verificação lexical conservadora (MEM-01/MEM-02)", () => {
  test("MEM-01: relação invertida gera conflito duro e paráfrase legítima continua suportada", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-e5-rel-"));
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_e5_rel", directory: root });
      const slot = slotFor(store, project.id, root, "PostgreSQL substitui Redis no cache local.");
      const inverted = supportCheck("Redis substitui PostgreSQL", slot);
      expect(inverted.ok).toBe(false);
      expect(inverted.support).toBe("parcial");
      expect(inverted.missing).toContain("relacao:invertida");

      const legitimate = supportCheck("PostgreSQL substitui Redis", slot);
      expect(legitimate.ok).toBe(true);
      expect(legitimate.support).toBe("suportada");
      expect(legitimate.missing).not.toContain("relacao:invertida");

      // Evidência literal + afirmação invertida não pode virar nota confirmada.
      const saved = saveVerifiedNote(
        store,
        project,
        slot,
        {
          statement: "Redis substitui PostgreSQL",
          type: "fato",
          evidence: "PostgreSQL substitui Redis no cache local.",
        },
        { source: "usuario" },
        { mode: "off", dim: 512 },
      );
      expect(saved.note).toBeDefined();
      expect(saved.note?.status).toBe("hipotese");
      expect(saved.note?.validation).toBe("parcial");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("MEM-02: archive é soft, forget propaga tombstones por projeto sem acumular indevidamente", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-e5-forget-"));
    const store = new Store(":memory:");
    try {
      const projectA = ensureProject(store, { id: "prj_e5_a", directory: join(root, "a") });
      const projectB = ensureProject(store, { id: "prj_e5_b", directory: join(root, "b") });
      const projectC = ensureProject(store, { id: "prj_e5_c", directory: join(root, "c") });

      insertNote(store, { id: "note_e5_arch", projectID: projectA.id, statement: "Nota arquivável E5" });
      const archived = archiveNotes(store, projectA.id, ["note_e5_arch"]);
      expect(archived.archived).toBe(1);
      const archivedRow = store.get<{ valid: number; archived: number }>(
        "SELECT valid, archived FROM notes WHERE id = 'note_e5_arch'",
      );
      expect(archivedRow).toEqual({ valid: 0, archived: 1 });
      expect(
        store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.archived'", [projectA.id]),
      ).toBeDefined();

      insertNote(store, {
        id: "note_e5_global",
        projectID: projectA.id,
        statement: "Regra global E5 para esquecer em todos os projetos",
        scope: "global",
      });
      const forgotten = forgetNotes(store, projectB.id, ["note_e5_global"]);
      expect(forgotten.deleted).toBe(1);
      for (const project of [projectA, projectB, projectC]) {
        expect(
          count(store, "SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
            project.id,
            sha1(normalizeWs("Regra global E5 para esquecer em todos os projetos").toLowerCase()),
          ]),
        ).toBe(1);
      }

      insertNote(store, {
        id: "note_e5_local",
        projectID: projectA.id,
        statement: "Nota local E5 apenas no projeto A",
      });
      forgetNotes(store, projectA.id, ["note_e5_local"]);
      expect(
        store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = ?", [
          projectA.id,
          "Nota local E5 apenas no projeto A",
        ]),
      ).toBeDefined();
      expect(
        store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = ?", [
          projectB.id,
          "Nota local E5 apenas no projeto A",
        ]),
      ).toBeUndefined();
      expect(
        store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = ?", [
          projectC.id,
          "Nota local E5 apenas no projeto A",
        ]),
      ).toBeUndefined();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("MEM-02: purge remove texto de todos os projetos, anonimiza ledger e preserva slots por padrão", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-e5-purge-"));
    const store = new Store(":memory:");
    try {
      const projectA = ensureProject(store, { id: "prj_e5_pa", directory: join(root, "a") });
      const projectB = ensureProject(store, { id: "prj_e5_pb", directory: join(root, "b") });
      const statement = "Segredo expurgável E5 presente em vários artefatos";
      const note = insertNote(store, {
        id: "note_e5_purge",
        projectID: projectA.id,
        statement,
        scope: "global",
      });
      const slot = slotFor(store, projectA.id, projectA.directory, `Turno fonte: ${statement}`);
      store.run("INSERT OR IGNORE INTO slots_fts(slot_id, user_text, assistant_text, actions_text) VALUES(?, ?, '', '')", [
        slot.id,
        slot.user_text,
      ]);
      store.run("INSERT INTO note_sources(note_id, slot_id, kind, evidence_type) VALUES(?, ?, 'origem', 'usuario')", [
        note.id,
        slot.id,
      ]);
      store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, ?, 'teste', ?)", [
        note.id,
        "segredo expurgavel",
        now(),
      ]);
      store.run("INSERT INTO embeddings(note_id, dim, vec, model, updated_at) VALUES(?, 2, ?, 'teste', ?)", [
        note.id,
        Buffer.from(new Float32Array([0.1, 0.2]).buffer),
        now(),
      ]);
      const ts = now();
      for (const [project, stepID] of [
        [projectA, "step_e5_a"],
        [projectB, "step_e5_b"],
      ] as const) {
        store.run(
          `INSERT INTO plan_steps(id, plan_id, project_id, title, note_ids, created_at, updated_at)
           VALUES(?, ?, ?, 'Etapa E5', ?, ?, ?)`,
          [stepID, `plan_${project.id}`, project.id, JSON.stringify([note.id, "note_keep_other"]), ts, ts],
        );
        store.run(
          "INSERT INTO retrieval_usage(id, project_id, session_id, slot_id, note_ids, created_at, updated_at) VALUES(?, ?, 'ses', ?, ?, ?, ?)",
          [`ru_${project.id}`, project.id, `slot_${project.id}`, JSON.stringify([note.id, "note_keep_other"]), ts, ts],
        );
        store.run(
          "INSERT INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)",
          [project.id, sha1(normalizeWs(statement).toLowerCase()), statement, ts],
        );
        store.run(
          "INSERT INTO ledger_events(id, project_id, ts, kind, entity_type, entity_id, payload, created_at, updated_at) VALUES(?, ?, ?, 'note.created', 'note', ?, ?, ?, ?)",
          [
            `evt_${project.id}`,
            project.id,
            ts,
            note.id,
            JSON.stringify({ noteID: note.id, statement, type: "decisao" }),
            ts,
            ts,
          ],
        );
        store.run(
          "INSERT INTO discard_log(id, project_id, ts, reason, payload) VALUES(?, ?, ?, 'teste', ?)",
          [`disc_${project.id}`, project.id, ts, JSON.stringify({ noteID: note.id, statement })],
        );
      }
      // Também removeu no projeto não afetado? Uma nota global afeta A e B; C não existe aqui.
      const purged = purgeNotes(store, projectB.id, [note.id]);
      expect(purged.purged).toBe(1);
      expect(purged.forgottenRemoved).toBeGreaterThanOrEqual(2);
      expect(purged.ledgerEventsRedacted).toBeGreaterThanOrEqual(2);
      expect(purged.referencesRemoved).toBeGreaterThanOrEqual(4);
      expect(purged.slotsDeleted).toBe(0);

      for (const project of [projectA, projectB]) {
        expect(
          count(store, "SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement LIKE ?", [
            project.id,
            `%${statement}%`,
          ]),
        ).toBe(0);
        expect(
          count(store, "SELECT COUNT(*) AS n FROM notes_fts WHERE statement LIKE ?", [`%${statement}%`]),
        ).toBe(0);
        expect(
          count(store, "SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement LIKE ?", [
            project.id,
            `%${statement}%`,
          ]),
        ).toBe(0);
        expect(
          count(store, "SELECT COUNT(*) AS n FROM note_sources WHERE note_id = ?", [note.id]),
        ).toBe(0);
        expect(count(store, "SELECT COUNT(*) AS n FROM note_aliases WHERE note_id = ?", [note.id])).toBe(0);
        expect(count(store, "SELECT COUNT(*) AS n FROM embeddings WHERE note_id = ?", [note.id])).toBe(0);
        const steps = store.all<{ note_ids: string }>("SELECT note_ids FROM plan_steps WHERE project_id = ?", [project.id]);
        expect(steps.every((row) => !row.note_ids.includes(note.id) && row.note_ids.includes("note_keep_other"))).toBe(true);
        const usage = store.all<{ note_ids: string }>("SELECT note_ids FROM retrieval_usage WHERE project_id = ?", [
          project.id,
        ]);
        expect(usage.every((row) => !row.note_ids.includes(note.id))).toBe(true);
        const ledger = store.all<{ payload: string }>("SELECT payload FROM ledger_events WHERE project_id = ?", [project.id]);
        expect(ledger.every((row) => !row.payload.includes(statement))).toBe(true);
        expect(ledger.some((row) => row.payload.includes("[removido]"))).toBe(true);
        const discard = store.all<{ payload: string | null }>("SELECT payload FROM discard_log WHERE project_id = ?", [
          project.id,
        ]);
        expect(discard.every((row) => !(row.payload ?? "").includes(statement))).toBe(true);
      }
      // removeTurns=false (padrão): slot-fonte e FTS de turno permanecem.
      expect(store.get("SELECT 1 AS n FROM slots WHERE id = ?", [slot.id])).toBeDefined();
      expect(
        store.get("SELECT 1 AS n FROM slots_fts WHERE slot_id = ? AND user_text LIKE ?", [slot.id, `%${statement}%`]),
      ).toBeDefined();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("MEM-02: purge com removeTurns=true remove slots-fonte e derivados de turno", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-e5-removeturns-"));
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_e5_rt", directory: root });
      const statement = "Nota com turno fonte E5 para remoção explícita";
      const note = insertNote(store, { id: "note_e5_rt", projectID: project.id, statement });
      const slot = slotFor(store, project.id, root, `Usuário pediu: ${statement}`);
      store.run("INSERT OR IGNORE INTO slots_fts(slot_id, user_text, assistant_text, actions_text) VALUES(?, ?, '', '')", [
        slot.id,
        slot.user_text,
      ]);
      store.run("INSERT INTO note_sources(note_id, slot_id, kind, evidence_type) VALUES(?, ?, 'origem', 'usuario')", [
        note.id,
        slot.id,
      ]);
      const result = purgeNotes(store, project.id, [note.id], { removeTurns: true });
      expect(result.purged).toBe(1);
      expect(result.slotsDeleted).toBe(1);
      expect(store.get("SELECT 1 AS n FROM slots WHERE id = ?", [slot.id])).toBeUndefined();
      expect(store.get("SELECT 1 AS n FROM slots_fts WHERE slot_id = ?", [slot.id])).toBeUndefined();
      expect(count(store, "SELECT COUNT(*) AS n FROM notes_fts WHERE statement LIKE ?", [`%${statement}%`])).toBe(0);
      expect(count(store, "SELECT COUNT(*) AS n FROM forgotten_notes WHERE statement LIKE ?", [`%${statement}%`])).toBe(0);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE entity_id = ? AND payload LIKE ?", [
          note.id,
          `%${statement}%`,
        ]),
      ).toBe(0);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
