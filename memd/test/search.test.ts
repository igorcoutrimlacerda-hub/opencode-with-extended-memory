import { describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { searchNotes } from "../src/core/search.ts";
import { cosine, hashEmbedding } from "../src/core/embeddings.ts";
import { expandTerms, randomId, now } from "../src/util.ts";
import { defaultConfig } from "../src/config.ts";
import { llmBlocked, markLLMBlocked } from "../src/llm.ts";

function addSlot(store: Store, projectID: string, userText: string, assistantText = ""): string {
  const id = randomId("slot");
  const ts = now();
  store.run(
    "INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
    [id, projectID, "ses_test", ts, userText, assistantText, ts],
  );
  return id;
}

describe("busca com expansão lexical e ranking", () => {
  test("expande sinônimos PT/EN e alinha embeddings canônicos", () => {
    const terms = expandTerms(["testing", "project"]);
    expect(terms).toContain("teste");
    expect(terms).toContain("testes");
    expect(terms).toContain("projeto");
    const a = hashEmbedding("teste", 512);
    const b = hashEmbedding("testing", 512);
    expect(cosine(a, b)).toBeGreaterThan(0.99);
  });

  test("consulta em inglês recupera nota em português por sinônimo", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_test", directory: "/tmp/prj_test" });
      const text = "Sempre use bun test para validar os testes do projeto.";
      const slotID = addSlot(store, project.id, text);
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const saved = saveVerifiedNote(
        store,
        project,
        slot,
        { statement: text, type: "fato", evidence: text },
        { source: "test" },
        { mode: "hash", dim: 512 },
      );
      expect(saved.note).toBeTruthy();
      const fts = searchNotes(store, { projectID: project.id, query: "bun testing project", limit: 5 });
      expect(fts.some((hit) => hit.note.id === saved.note!.id)).toBe(true);
      const hybrid = searchNotes(store, {
        projectID: project.id,
        query: "bun testing project",
        limit: 5,
        hybrid: true,
      });
      expect(hybrid[0]?.note.id).toBe(saved.note!.id);
    } finally {
      store.close();
    }
  });

  test("nota confirmada supera hipótese concorrente mesmo com termos exatos na hipótese", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_conflict", directory: "/tmp/prj_conflict" });
      const confirmed = "Decidimos guardar o banco de dados local em um arquivo seguro.";
      const slotConfirmed = addSlot(store, project.id, confirmed);
      const confirmedRow = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotConfirmed])!;
      const fact = saveVerifiedNote(
        store,
        project,
        confirmedRow,
        { statement: confirmed, type: "fato", evidence: confirmed },
        { source: "test" },
        { mode: "hash", dim: 512 },
      ).note!;
      const hypothesis = "Hipótese concorrente: database local file safe.";
      const slotHyp = addSlot(store, project.id, "", hypothesis);
      const hypRow = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotHyp])!;
      const hyp = saveVerifiedNote(
        store,
        project,
        hypRow,
        { statement: hypothesis, type: "fato", evidence: hypothesis },
        { source: "test" },
        { mode: "hash", dim: 512 },
      ).note!;
      expect(hyp.status).toBe("hipotese");
      const hits = searchNotes(store, {
        projectID: project.id,
        query: "database local file safe",
        includeHypotheses: true,
        limit: 10,
        hybrid: true,
      });
      const factRank = hits.findIndex((hit) => hit.note.id === fact.id);
      const hypRank = hits.findIndex((hit) => hit.note.id === hyp.id);
      expect(factRank).toBeGreaterThanOrEqual(0);
      expect(factRank).toBeLessThan(hypRank === -1 ? Infinity : hypRank);
    } finally {
      store.close();
    }
  });

  test("aliases semânticos indexados no FTS recuperam nota por termo fora do léxico", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_alias", directory: "/tmp/prj_alias" });
      const text = "O armazenamento local usa SQLite em WAL.";
      const slotID = addSlot(store, project.id, text);
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const note = saveVerifiedNote(
        store,
        project,
        slot,
        { statement: text, type: "fato", evidence: text },
        { source: "test" },
        { mode: "off", dim: 512 },
      ).note!;
      const before = searchNotes(store, { projectID: project.id, query: "persistencia duravel", limit: 5 });
      expect(before.some((hit) => hit.note.id === note.id)).toBe(false);
      store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, ?, ?, ?)", [
        note.id,
        "persistencia duravel storage database",
        "deepseek-flash",
        now(),
      ]);
      store.indexNote(note);
      const after = searchNotes(store, { projectID: project.id, query: "persistencia duravel", limit: 5 });
      expect(after.some((hit) => hit.note.id === note.id)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("bloqueio de LLM é ignorado ao trocar provedor/modelo", () => {
    const store = new Store(":memory:");
    try {
      const opencode = defaultConfig();
      markLLMBlocked(store, now() + 600_000, "free limit", opencode);
      expect(llmBlocked(store, opencode).blocked).toBe(true);
      const deepseek = {
        ...opencode,
        llm: { ...opencode.llm, provider: "deepseek" as const, modelID: "deepseek-flash" },
      };
      expect(llmBlocked(store, deepseek).blocked).toBe(false);
    } finally {
      store.close();
    }
  });
});
