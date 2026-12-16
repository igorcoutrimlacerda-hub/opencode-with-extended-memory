import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type NoteRow, type SlotRow } from "../src/db.ts";
import { ensureProject, invalidateStable } from "../src/core/projects.ts";
import { startTurn } from "../src/core/turn.ts";
import { saveExplicit, findForgetCandidates, forgetNotes, archiveNotes, purgeNotes, restoreNotes } from "../src/core/notes.ts";
import { searchNotes } from "../src/core/search.ts";
import { putBoard, getBoard } from "../src/core/whiteboard.ts";
import { Worker } from "../src/jobs.ts";
import { extractTurn } from "../src/extraction.ts";
import { enrichAliases } from "../src/semantic.ts";
import { embedNotesSemantic, ensureQueryEmbedding } from "../src/core/embeddings.ts";
import { describeDataDestinations, isExternalProcessingAllowed } from "../src/core/privacy.ts";

function configBase() {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.git = { ...config.git, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  return config;
}
function insertNote(store: Store, id: string, projectID: string, statement: string, scope = "projeto") {
  const ts = Date.now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen, importance, valid, source, created_at, updated_at)
     VALUES(?, ?, ?, 'preferencia', ?, 'confirmada', ?, 'usuario', 0, 1, 0.7, 1, 'usuario', ?, ?)`,
    [id, projectID, scope, statement, statement, ts, ts],
  );
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  store.indexNote(note);
}
function valid(store: Store, id: string): NoteRow | undefined {
  return store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]);
}

describe("P0-02 — esquecimento uniforme, dados e escopo", () => {
  test("02A esquecimento ambíguo: preview preserva notas/quadro e confirmação afeta só o alvo e referências", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-p02-02a-"));
    const config = configBase();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_02a", directory: root });
      insertNote(store, "note_esq_1", project.id, "Use 4 espaços no arquivo A");
      insertNote(store, "note_esq_2", project.id, "Use 4 espaços no arquivo B");
      putBoard(store, project.id, "ses_board", "entrada independente do quadro");
      const started = startTurn(store, config, { project: { id: project.id, directory: root }, sessionID: "ses_board", text: "esqueça as notas de 4 espaços" });
      expect(started.forgetCandidates?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(started.forgot ?? []).toHaveLength(0);
      expect(valid(store, "note_esq_1")).toBeDefined();
      expect(valid(store, "note_esq_2")).toBeDefined();
      expect(getBoard(store, project.id, "ses_board")?.content).toContain("entrada independente");
      const candidates = findForgetCandidates(store, project.id, "4 espaços", 10);
      expect(candidates.length).toBeGreaterThanOrEqual(2);
      expect(candidates.some((n) => n.id === "note_esq_1")).toBe(true);
      expect(candidates.some((n) => n.id === "note_esq_2")).toBe(true);
      const removed = forgetNotes(store, project.id, ["note_esq_1"]);
      expect(removed.deleted).toBe(1);
      expect(valid(store, "note_esq_1")).toBeUndefined();
      expect(valid(store, "note_esq_2")).toBeDefined();
      expect(getBoard(store, project.id, "ses_board")?.content).toContain("entrada independente");
      expect(searchNotes(store, { projectID: project.id, query: "4 espaços", includeHypotheses: true, limit: 10 }).some((h) => h.note.id === "note_esq_1")).toBe(false);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("02B esquecimento persiste entre sessões/projetos e remove nota global da recuperação ativa", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-p02-02b-"));
    const config = configBase();
    const store = new Store(":memory:");
    try {
      const projectA = ensureProject(store, { id: "prj_02b_a", directory: join(root, "a") });
      const projectB = ensureProject(store, { id: "prj_02b_b", directory: join(root, "b") });
      insertNote(store, "note_global_02b", projectA.id, "Regra global única de formatação", "global");
      expect(searchNotes(store, { projectID: projectB.id, query: "formatação", includeGlobal: true, limit: 5 }).some((h) => h.note.id === "note_global_02b")).toBe(true);
      // Sessão aberta em B consulta antes do esquecimento.
      startTurn(store, config, { project: { id: projectB.id, directory: join(root, "b") }, sessionID: "ses_b_open", text: "consultar formatação" });
      const removed = forgetNotes(store, projectB.id, ["note_global_02b"]);
      expect(removed.deleted).toBe(1);
      expect(searchNotes(store, { projectID: projectB.id, query: "formatação", includeGlobal: true, limit: 5 }).some((h) => h.note.id === "note_global_02b")).toBe(false);
      expect(searchNotes(store, { projectID: projectA.id, query: "formatação", includeGlobal: true, limit: 5 }).some((h) => h.note.id === "note_global_02b")).toBe(false);
      // Marcador de esquecimento registrado em ambos os projetos.
      expect(store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = ?", [projectA.id, "Regra global única de formatação"])).toBeDefined();
      expect(store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = ?", [projectB.id, "Regra global única de formatação"])).toBeDefined();
      // Nova sessão não recupera a nota esquecida.
      startTurn(store, config, { project: { id: projectB.id, directory: join(root, "b") }, sessionID: "ses_b_new", text: "consultar formatação" });
      const reindexed = searchNotes(store, { projectID: projectB.id, query: "formatação", includeHypotheses: true, includeGlobal: true, limit: 5 });
      expect(reindexed.some((h) => h.note.id === "note_global_02b")).toBe(false);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("02C arquivar, restaurar, esquecer e expurgar têm efeitos distintos e rastreáveis", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-p02-02c-"));
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_02c", directory: root });
      insertNote(store, "note_arch_02c", project.id, "Nota arquivável de teste");
      const archived = archiveNotes(store, project.id, ["note_arch_02c"]);
      expect(archived.archived).toBe(1);
      expect(valid(store, "note_arch_02c")).toBeUndefined();
      expect(searchNotes(store, { projectID: project.id, query: "arquivável", limit: 5 }).some((h) => h.note.id === "note_arch_02c")).toBe(false);
      const restored = restoreNotes(store, project.id, ["note_arch_02c"]);
      expect(restored.restored).toBe(1);
      expect(valid(store, "note_arch_02c")).toBeDefined();
      expect(searchNotes(store, { projectID: project.id, query: "arquivável", limit: 5 }).some((h) => h.note.id === "note_arch_02c")).toBe(true);
      // Esquecer apaga a linha e mantém marcador; expurgar remove também o marcador.
      insertNote(store, "note_forget_02c", project.id, "Nota esquecível de teste");
      forgetNotes(store, project.id, ["note_forget_02c"]);
      expect(store.get("SELECT * FROM notes WHERE id = 'note_forget_02c'")).toBeUndefined();
      expect(store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = 'Nota esquecível de teste'", [project.id])).toBeDefined();
      insertNote(store, "note_purge_02c", project.id, "Nota expurgável de teste");
      purgeNotes(store, project.id, ["note_purge_02c"]);
      expect(store.get("SELECT * FROM notes WHERE id = 'note_purge_02c'")).toBeUndefined();
      expect(store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement = 'Nota expurgável de teste'", [project.id])).toBeUndefined();
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("02D/F diagnóstico de destinos sem conteúdo, escopo de preferência e modo restrito sem chamadas externas", async () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-p02-02df-"));
    const config = configBase();
    const store = new Store(":memory:");
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    const originalServiceFile = process.env.OPENCODE_SERVICE_FILE;
    try {
      const project = ensureProject(store, { id: "prj_02df", directory: join(root, "proj") });
      const started = startTurn(store, config, { project: { id: project.id, directory: join(root, "proj") }, sessionID: "ses_02d", text: "Use este formato neste projeto." });
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
      const projectPref = saveExplicit(store, project, slot, "Sempre use este formato neste projeto.", { type: "preferencia" }, { mode: "off", dim: 512 });
      expect(projectPref.note?.scope).toBe("projeto");
      const globalPref = saveExplicit(store, project, slot, "Use este formato em todos os projetos.", { type: "preferencia" }, { mode: "off", dim: 512 });
      expect(globalPref.note?.scope).toBe("global");
      const ambiguous = saveExplicit(store, project, slot, "Use este formato neste projeto e em todos os projetos.", { type: "preferencia" }, { mode: "off", dim: 512 });
      expect(ambiguous.rejected).toBe("escopo_ambiguo");

      // Diagnóstico de destinos: intermediário OpenCode + embeddings externos.
      const serviceFile = join(root, "service.json");
      await Bun.write(serviceFile, JSON.stringify({ url: "http://127.0.0.1:5555", password: "segredo-super-secreto" }));
      process.env.OPENCODE_SERVICE_FILE = serviceFile;
      const diagConfig = { ...config, llm: { ...config.llm, enabled: true, provider: "opencode" as const, providerID: "opencode", modelID: "deepseek-v4.1-flash-free", semanticAliases: true }, embeddings: { ...config.embeddings, mode: "semantic-local" as const, provider: "openai-compatible" as const, baseURL: "http://127.0.0.1:9999", model: "emb" } };
      const diag = describeDataDestinations(diagConfig, project.id);
      const serialized = JSON.stringify(diag);
      expect(serialized).not.toContain("segredo-super-secreto");
      expect(serialized).not.toContain("Use este formato");
      expect((diag as any).destinations.extraction.destination.kind).toBe("opencode-service");
      expect((diag as any).destinations.extraction.destination.intermediary).toBe(true);
      expect((diag as any).destinations.embeddings.external).toBe(true);
      expect((diag as any).mainModel.calledByMemd).toBe(false);

      // Modo restrito por projeto: nenhuma chamada de rede em extração, aliases, embeddings ou jobs pendentes.
      globalThis.fetch = (async () => { fetchCalls++; throw new Error("chamada_externa_proibida"); }) as unknown as typeof fetch;
      const restricted = { ...diagConfig, privacy: { restricted: false, restrictedProjects: [project.id] } };
      config.embeddings = { ...config.embeddings, mode: "off" };
      expect(isExternalProcessingAllowed(restricted, project.id)).toBe(false);
      expect(describeDataDestinations(restricted, project.id)).toMatchObject({ externalProcessingAllowed: false });
      const turn = startTurn(store, restricted, { project: { id: project.id, directory: join(root, "proj") }, sessionID: "ses_02e", text: "Preciso validar extração local" });
      await extractTurn(store, restricted, turn.slotID);
      expect(await enrichAliases(store, restricted, project.id)).toMatchObject({ updated: 0, skipped: "processamento_externo_restringido" });
      expect(await embedNotesSemantic(store, restricted, project.id)).toMatchObject({ embedded: 0, failed: 0 });
      expect(await ensureQueryEmbedding(store, restricted, "consulta", project.id)).toBe(false);
      store.enqueue({ kind: "alias_notes", projectID: project.id, payload: {} });
      store.enqueue({ kind: "semantic_embed", projectID: project.id, payload: {} });
      const worker = new Worker(store, restricted);
      await worker.tick();
      expect(fetchCalls).toBe(0);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM model_calls")?.n ?? 0).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalServiceFile === undefined) delete process.env.OPENCODE_SERVICE_FILE;
      else process.env.OPENCODE_SERVICE_FILE = originalServiceFile;
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
