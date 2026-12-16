import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, updatePlanStep, setPlanCheckpoint } from "../src/core/plans.ts";
import { retrieveMultiRag } from "../src/rag/orchestrator.ts";
import { buildDynamicBlock } from "../src/core/inject.ts";
import { now, randomId } from "../src/util.ts";

describe("Multi-RAG Fase A", () => {
  test("roteia canais, funde com orçamento e injeta seções", () => {
    const store = new Store(":memory:");
    const config = defaultConfig();
    try {
      const project = ensureProject(store, { id: "prj_rag", directory: "/tmp/prj_rag" });
      const ts = now();
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", ["ses_rag", project.id, project.directory, ts]);
      const slotNote = randomId("slot");
      store.run("INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)", [
        slotNote,
        project.id,
        "ses_rag",
        ts,
        "Corrija o problema de autenticação que voltou a acontecer depois da última atualização.",
        ts,
      ]);
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotNote])!;
      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot, importance, valid, source, created_at, updated_at)
         VALUES('note_rag', ?, 'projeto', 'decisao', 'A autenticação usa rotação de token.', 'confirmada', 'autenticação usa rotação de token', 'usuario', ?, 0.8, 1, 'teste', ?, ?)`,
        [project.id, slotNote, ts, ts],
      );
      store.indexNote({ id: "note_rag", statement: "A autenticação usa rotação de token.", evidence: "autenticação usa rotação de token" });
      store.run(
        `INSERT INTO episodes(id, project_id, session_id, goal, outcome, state, symptom, lesson, started_at, ended_at, created_at)
         VALUES('ep_rag', ?, 'ses_rag', 'Corrigir problema de autenticação', 'Token rotacionado', 'consolidado', 'erro de autenticação', 'Verificar rotação de token', ?, ?, ?)`,
        [project.id, ts, ts, ts],
      );
      store.run(
        `INSERT INTO checklist(id, project_id, trigger, instruction, status, created_at, updated_at)
         VALUES('chk_rag', ?, 'erro de autenticação', 'Validar rotação de token', 'ativa', ?, ?)`,
        [project.id, ts, ts],
      );
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_rag",
        title: "Corrigir autenticação",
        goal: "Corrigir problema de autenticação",
        steps: [{ title: "Verificar rotação de token" }],
      });
      updatePlanStep(store, project.id, plan.id, plan.steps[0]!.id, { status: "fazendo", noteIDs: ["note_rag"] });
      setPlanCheckpoint(store, project.id, plan.id, "Autenticação isolada; verificar rotação.", plan.steps[0]!.id);
      store.run(
        `INSERT INTO ledger_commits(sha, project_id, ts, kind, summary, event_count, created_at)
         VALUES('abc123def456', ?, ?, 'plan.step.updated', 'commit de autenticação', 2, ?)`,
        [project.id, ts, ts],
      );

      const result = retrieveMultiRag(store, config, {
        projectID: project.id,
        projectDir: project.directory,
        query: "Corrija o problema de autenticação que voltou a acontecer depois da última atualização.",
        head: "",
        hybrid: false,
      });
      expect(result.routed).toEqual(expect.arrayContaining(["semantic", "episodic", "planning", "procedural", "temporal"]));
      expect(result.tokens).toBeLessThanOrEqual(config.rag.maxContextTokens);
      expect(result.selected.some((item) => item.channel === "semantic" && item.entityID === "note_rag")).toBe(true);
      expect(result.selected.some((item) => item.channel === "episodic" && item.entityID === "ep_rag")).toBe(true);
      expect(result.selected.some((item) => item.channel === "planning" && item.entityID === plan.id)).toBe(true);

      const session = store.get<import("../src/db.ts").SessionRow>("SELECT * FROM sessions WHERE id = ?", ["ses_rag"])!;
      const dynamic = buildDynamicBlock(store, { project, session, slot, query: "erro autenticação depois da atualização", head: "" }, config);
      expect(dynamic.tokens).toBeLessThanOrEqual(config.injection.dynamicTokens);
      expect(dynamic.text).toContain("Plano ativo");
      expect(dynamic.text).toContain("Experiências anteriores");
      expect(dynamic.text).toContain("Histórico recente");
      expect(dynamic.text).toContain("Checklist aprendido");
      expect(dynamic.checklistIDs).toContain("chk_rag");
    } finally {
      store.close();
    }
  });
});
