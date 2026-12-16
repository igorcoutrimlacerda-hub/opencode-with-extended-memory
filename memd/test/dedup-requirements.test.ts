import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type SlotRow } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { startTurn } from "../src/core/turn.ts";
import { saveVerifiedNote, mergeDuplicateNotes, semanticSignatureCompatible } from "../src/core/notes.ts";
import { searchNotes } from "../src/core/search.ts";
import { supportCheck } from "../src/core/verify.ts";

function configBase() {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "hash" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.git = { ...config.git, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  return config;
}
function slotFor(store: Store, config: ReturnType<typeof defaultConfig>, projectID: string, dir: string, text: string, session: string): SlotRow {
  const started = startTurn(store, config, { project: { id: projectID, directory: dir }, sessionID: session, text });
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
}

describe("P1-03 — preservar mudanças de requisito na deduplicação", () => {
  test("03A valor: substituição explícita (10% → 15%) tem precedência e é rastreável após consolidação", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-03a-"));
    const config = configBase();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_03a", directory: root });
      const oldText = "Clientes gold recebem 10% nas compras elegíveis.";
      const oldSlot = slotFor(store, config, project.id, root, oldText, "ses_03a");
      const oldSaved = saveVerifiedNote(store, project, oldSlot, { statement: oldText, type: "decisao", evidence: oldText }, { source: "usuario" }, { mode: "hash", dim: 512 });
      expect(oldSaved.note?.status).toBe("confirmada");
      const oldID = oldSaved.note!.id;
      const newText = "Atualização: clientes gold recebem 15% nas compras elegíveis.";
      const newSlot = slotFor(store, config, project.id, root, newText, "ses_03a");
      const newSaved = saveVerifiedNote(store, project, newSlot, { statement: "Clientes gold recebem 15% nas compras elegíveis.", type: "decisao", evidence: newText, replaces: oldID }, { source: "usuario" }, { mode: "hash", dim: 512 });
      expect(newSaved.note?.status).toBe("confirmada");
      expect(newSaved.note?.statement).toContain("15%");
      const oldRow = store.get<{ valid: number; replaced_by: string | null }>("SELECT valid, replaced_by FROM notes WHERE id = ?", [oldID])!;
      expect(oldRow.valid).toBe(0);
      expect(oldRow.replaced_by).toBe(newSaved.note!.id);
      const replacedEvent = store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.replaced' AND entity_id = ?", [project.id, oldID]);
      expect(replacedEvent).toBeDefined();
      // Consolidação não ressuscita/mergeia o valor antigo.
      expect(mergeDuplicateNotes(store, project.id)).toBe(0);
      const hits = searchNotes(store, { projectID: project.id, query: "clientes gold desconto", includeHypotheses: true, limit: 10 });
      expect(hits.some((h) => h.note.id === newSaved.note!.id)).toBe(true);
      expect(hits.some((h) => h.note.id === oldID)).toBe(false);
      // Substituição explícita inválida é rejeitada.
      const badSlot = slotFor(store, config, project.id, root, "Troca para 20%.", "ses_03a");
      const bad = saveVerifiedNote(store, project, badSlot, { statement: "Troca para 20%.", type: "decisao", evidence: "Troca para 20%.", replaces: "note_inexistente" }, { source: "usuario" }, { mode: "hash", dim: 512 });
      expect(bad.rejected).toBe("nota_substituida_invalida");
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("03B condição/negação: regras incompatíveis não somam confirmações e fontes permanecem para revisão", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-03b-"));
    const config = configBase();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_03b", directory: root });
      const s1 = "Clientes gold recebem 10% de desconto em todas as compras elegíveis do projeto.";
      const s2 = "Clientes gold recebem 15% de desconto em todas as compras elegíveis do projeto.";
      const slot1 = slotFor(store, config, project.id, root, s1, "ses_03b");
      const n1 = saveVerifiedNote(store, project, slot1, { statement: s1, type: "decisao", evidence: s1 }, { source: "usuario" }, { mode: "hash", dim: 512 }).note!;
      const slot2 = slotFor(store, config, project.id, root, s2, "ses_03b");
      const n2 = saveVerifiedNote(store, project, slot2, { statement: s2, type: "decisao", evidence: s2 }, { source: "usuario" }, { mode: "hash", dim: 512 }).note!;
      expect(n2.id).not.toBe(n1.id);
      expect(n1.confirmations).toBe(0);
      expect(n2.confirmations).toBe(0);
      expect(store.get<{ status: string }>("SELECT status FROM notes WHERE id = ?", [n1.id])?.status).toBe("contestada");
      expect(store.get<{ status: string }>("SELECT status FROM notes WHERE id = ?", [n2.id])?.status).toBe("contestada");
      expect(store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.contested'", [project.id])).toBeDefined();
      // Unidades e negações diferentes também são incompatíveis (não viram confirmação uma da outra).
      expect(semanticSignatureCompatible("Prazo padrão é 5 dias.", "Prazo padrão é 5 horas.")).toBe(false);
      expect(semanticSignatureCompatible("Sempre use tabs no projeto.", "Nunca use tabs no projeto.")).toBe(false);
      const unitsSlot = slotFor(store, config, project.id, root, "Prazo padrão é 5 dias.", "ses_03b");
      const unitsNote = saveVerifiedNote(store, project, unitsSlot, { statement: "Prazo padrão é 5 dias.", type: "decisao", evidence: "Prazo padrão é 5 dias." }, { source: "usuario" }, { mode: "hash", dim: 512 }).note!;
      const conflictSlot = slotFor(store, config, project.id, root, "Prazo padrão é 5 horas.", "ses_03b");
      const conflictNote = saveVerifiedNote(store, project, conflictSlot, { statement: "Prazo padrão é 5 horas.", type: "decisao", evidence: "Prazo padrão é 5 horas." }, { source: "usuario" }, { mode: "hash", dim: 512 }).note!;
      expect(conflictNote.id).not.toBe(unitsNote.id);
      expect(unitsNote.confirmations).toBe(0);
      expect(conflictNote.confirmations).toBe(0);
      // Escopos diferentes coexistem sem fusão.
      const globalText = "Clientes gold recebem 10% de desconto em todas as compras elegíveis do projeto em todos os projetos.";
      const globalSlot = slotFor(store, config, project.id, root, globalText, "ses_03b");
      const globalSaved = saveVerifiedNote(store, project, globalSlot, { statement: globalText, type: "decisao", scope: "global", evidence: globalText }, { source: "usuario", allowScopeGlobal: true }, { mode: "hash", dim: 512 }).note!;
      expect(globalSaved.scope).toBe("global");
      expect(globalSaved.id).not.toBe(n1.id);
      expect(mergeDuplicateNotes(store, project.id)).toBe(0);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("03C evidência: trecho literal comprova origem, mas valor/polaridade invertidos não elevam a fato", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-03c-"));
    const config = configBase();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_03c", directory: root });
      const slotNeg = slotFor(store, config, project.id, root, "A regra não usa tabs; a regra usa espaços no projeto.", "ses_03c");
      const noteNeg = saveVerifiedNote(store, project, slotNeg, { statement: "A regra usa tabs.", type: "fato", evidence: "A regra não usa tabs" }, {}, { mode: "hash", dim: 512 });
      expect(noteNeg.note).toBeDefined();
      expect(noteNeg.note?.status).toBe("hipotese");
      expect(supportCheck("A regra usa tabs.", slotNeg).ok).toBe(false);
      expect(supportCheck("A regra usa tabs.", slotNeg).missing).toContain("polaridade:negacao");

      const slotVal = slotFor(store, config, project.id, root, "O desconto é 10% no plano gold.", "ses_03c");
      const noteVal = saveVerifiedNote(store, project, slotVal, { statement: "O desconto é 15% no plano gold.", type: "fato", evidence: "O desconto é 10% no plano gold." }, {}, { mode: "hash", dim: 512 });
      expect(noteVal.note).toBeDefined();
      expect(noteVal.note?.status).toBe("hipotese");
      const check = supportCheck("O desconto é 15% no plano gold.", slotVal);
      expect(check.ok).toBe(false);
      expect(check.missing.some((item) => item.startsWith("valor:"))).toBe(true);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
