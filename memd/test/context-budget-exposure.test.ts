import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type NoteRow, type SessionRow, type SlotRow } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, setPlanCheckpoint, updatePlanStep } from "../src/core/plans.ts";
import { createStrategy, listStrategyTracking, validateStrategy } from "../src/core/strategies.ts";
import { putBoard } from "../src/core/whiteboard.ts";
import { refreshProjectMap } from "../src/maps.ts";
import { buildProjectSnapshot } from "../src/snapshot.ts";
import { inject } from "../src/core/inject.ts";
import { estimateTokens, now, randomId } from "../src/util.ts";

function parseIDs(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

describe("orçamento de contexto e exposição efetiva (P1-05 05A/05B)", () => {
  test("plano essencial sobrevive a contexto cheio e IDs refletem apenas o texto enviado", () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-budget-exposure-"));
    const store = new Store(":memory:");
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
      writeFileSync(join(dir, "src/auth.ts"), "export function login(token: string) { return token.length > 0; }\n");
      writeFileSync(join(dir, "docs/adr.md"), "# ADR\nAutenticação usa rotação de token.\n");

      const config = defaultConfig();
      config.llm = { ...config.llm, enabled: false };
      config.git = { ...config.git, enabled: false };
      config.injection.dynamicTokens = 700;
      config.injection.maxHypotheses = 1;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 1400, maxItemsPerChannel: 4 };
      config.snapshot = { ...config.snapshot, enabled: true, includeInInject: true, executiveTokens: 420 };
      config.map = { ...config.map, enabled: true, autoRefresh: false };
      config.attention = { ...config.attention, enabled: false };

      const project = ensureProject(store, { id: "prj_budget_exposure", directory: dir });
      refreshProjectMap(store, config, project.id);

      const sessionID = "ses_budget_exposure";
      const slotID = randomId("slot");
      const ts = now();
      store.run(
        "INSERT INTO sessions(id, project_id, directory, stable_text, stable_hash, stable_tokens, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
        [sessionID, project.id, project.directory, "## Memória do projeto (estável)\nRegras fixas.", "stable_test", 10, ts],
      );
      const query = "erro autenticação arquivo documentação relacionado mudou recente";
      store.run(
        "INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
        [slotID, project.id, sessionID, ts, query, "", ts],
      );
      const session = store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [sessionID])!;
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;

      // Plan with all essential pieces explicitly distinct.
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID,
        title: "Plano de contexto cheio",
        goal: "OBJETIVO_ESSENCIAL manter o plano ativo no contexto",
        steps: [
          {
            title: "ETAPA_ATUAL_ESSENCIAL",
            acceptance: "ACEITE_ESSENCIAL",
            doneWhen: [{ id: "c1", kind: "manual", description: "DONE_WHEN_ESSENCIAL" }],
          },
          { title: "PROXIMA_ETAPA_ESSENCIAL" },
        ],
      });
      const currentStep = plan.steps[0]!;
      const nextStep = plan.steps[1]!;
      expect(nextStep.id).not.toBe(currentStep.id);

      // Notes: linked plan note plus several semantic candidates.
      const insertNote = (id: string, statement: string, type = "decisao"): void => {
        store.run(
          `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot, importance, valid, source, created_at, updated_at)
           VALUES(?, ?, 'projeto', ?, ?, 'confirmada', ?, 'usuario', ?, 0.8, 1, 'teste', ?, ?)`,
          [id, project.id, type, statement, statement, slotID, ts, ts],
        );
        store.indexNote({ id, statement, evidence: statement });
      };
      insertNote("note_plan_linked", "NOTA_PLANO_ESSENCIAL ligada à etapa atual");
      const semanticIDs: string[] = [];
      for (let i = 0; i < 6; i++) {
        const id = `note_sem_${i}`;
        semanticIDs.push(id);
        insertNote(
          id,
          `NOTA_SEMANTICA_${i} erro autenticação arquivo documentação relacionado mudou recente ${"detalhe ".repeat(8)}`,
        );
      }
      // Trigger note that is not part of the plan/semantic selected items unless trigger fires.
      insertNote("note_trigger_omitted", "NOTA_TRIGGER_OMITIDA deve aparecer somente se o orçamento permitir");

      updatePlanStep(store, project.id, plan.id, currentStep.id, {
        status: "fazendo",
        noteIDs: ["note_plan_linked"],
        files: ["src/auth.ts"],
        modulePaths: ["src"],
      });
      setPlanCheckpoint(store, project.id, plan.id, "CHECKPOINT_ESSENCIAL conferir testes antes de seguir", currentStep.id);

      // Active checklists with long lines so the budget omits some of them.
      const checklistIDs: string[] = [];
      for (let i = 0; i < 4; i++) {
        const id = `chk_exposure_${i}`;
        checklistIDs.push(id);
        store.run(
          `INSERT INTO checklist(id, project_id, trigger, instruction, status, created_at, updated_at)
           VALUES(?, ?, 'erro autenticação arquivo', ?, 'ativa', ?, ?)`,
          [
            id,
            project.id,
            `CHECKLIST_${i} erro autenticação arquivo validar rotação de token e documentação ${"passo ".repeat(10)}`,
            ts,
            ts,
          ],
        );
      }

      // Validated strategies for the builder role.
      const strategyIDs: string[] = [];
      for (let i = 0; i < 3; i++) {
        const created = createStrategy(store, {
          projectID: project.id,
          role: "builder",
          scope: "agente",
          title: `ESTRATEGIA_${i} validar autenticação`,
          description: `Descrição longa da estratégia ${i} para erro autenticação arquivo documentação ${"contexto ".repeat(8)}`,
          contextTags: ["erro", "autenticação", "arquivo", "documentação"],
        });
        expect(created.ok).toBe(true);
        if (!created.ok) continue;
        validateStrategy(store, created.strategy.id, { reason: "teste" });
        strategyIDs.push(created.strategy.id);
      }

      // Long board and large snapshot.
      putBoard(store, project.id, sessionID, `QUADRO_LONGO ${"linha de trabalho extensa ".repeat(80)}`);
      const built = buildProjectSnapshot(store, project.id);
      expect(built).toBeTruthy();

      // Pending trigger for a note that should only appear if actually included in the final text.
      const triggerID = randomId("trg");
      store.run(
        `INSERT INTO trigger_events(id, project_id, session_id, ts, signal, query, action, outcome, note_ids, created_at)
         VALUES(?, ?, ?, ?, 'teste', ?, 'focus', 'pendente', ?, ?)`,
        [triggerID, project.id, sessionID, ts, query, JSON.stringify(["note_trigger_omitted"]), ts],
      );

      const result = inject(
        store,
        { project, session, slot, query, agent: "builder", head: "", forceSnapshot: true },
        config,
      );
      const dynamic = result.dynamic;

      // 05A: essential plan survives despite full context.
      expect(dynamic.text).toContain("OBJETIVO_ESSENCIAL");
      expect(dynamic.text).toContain("ETAPA_ATUAL_ESSENCIAL");
      expect(dynamic.text).toContain("ACEITE_ESSENCIAL");
      expect(dynamic.text).toContain("DONE_WHEN_ESSENCIAL");
      expect(dynamic.text).toContain("CHECKPOINT_ESSENCIAL");
      expect(dynamic.text).toContain("PROXIMA_ETAPA_ESSENCIAL");

      // Budget enforced without blind trailing slice.
      expect(estimateTokens(dynamic.text)).toBeLessThanOrEqual(config.injection.dynamicTokens);
      expect(dynamic.tokens).toBe(estimateTokens(dynamic.text));

      // 05B: every exposed ID corresponds to content in the final text.
      for (const id of dynamic.noteIDs) {
        const statement = id === "note_trigger_omitted"
          ? "NOTA_TRIGGER_OMITIDA"
          : store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!.statement;
        const needle = statement.startsWith("NOTA_SEMANTICA_") ? statement.slice(0, 20) : statement.slice(0, Math.min(statement.length, 100));
        expect(dynamic.text).toContain(needle);
      }
      for (const id of dynamic.checklistIDs) {
        const instruction = store.get<{ instruction: string }>("SELECT instruction FROM checklist WHERE id = ?", [id])!.instruction;
        expect(dynamic.text).toContain(instruction);
      }
      for (const id of dynamic.strategyIDs) {
        const title = store.get<{ title: string }>("SELECT title FROM agent_strategies WHERE id = ?", [id])!.title;
        expect(dynamic.text).toContain(title);
      }

      // Some items were selected/candidates but omitted by the budget: their IDs must not be exposed.
      const allNoteCandidates = ["note_plan_linked", ...semanticIDs, "note_trigger_omitted"];
      const omittedNotes = allNoteCandidates.filter((id) => !dynamic.noteIDs.includes(id));
      expect(omittedNotes.length).toBeGreaterThan(0);
      const omittedChecklists = checklistIDs.filter((id) => !dynamic.checklistIDs.includes(id));
      expect(omittedChecklists.length).toBeGreaterThan(0);

      // 05B: telemetry records only exposed IDs.
      const usage = store.get<{ note_ids: string; checklist_ids: string; strategy_ids: string }>(
        "SELECT note_ids, checklist_ids, strategy_ids FROM retrieval_usage WHERE project_id = ? AND session_id = ? ORDER BY updated_at DESC LIMIT 1",
        [project.id, sessionID],
      );
      expect(usage).toBeTruthy();
      expect(parseIDs(usage!.note_ids).sort()).toEqual([...dynamic.noteIDs].sort());
      expect(parseIDs(usage!.checklist_ids).sort()).toEqual([...dynamic.checklistIDs].sort());
      expect(parseIDs(usage!.strategy_ids).sort()).toEqual([...dynamic.strategyIDs].sort());
      for (const id of omittedNotes) expect(parseIDs(usage!.note_ids)).not.toContain(id);
      for (const id of omittedChecklists) expect(parseIDs(usage!.checklist_ids)).not.toContain(id);

      // Strategy tracking only records recommendations actually exposed.
      const tracked = listStrategyTracking(store, project.id, { limit: 50 });
      const trackedIDs = [...new Set(tracked.filter((row) => row.recommendedAt).map((row) => row.strategyID))];
      expect(trackedIDs.sort()).toEqual([...dynamic.strategyIDs].sort());
      for (const id of strategyIDs.filter((sid) => !dynamic.strategyIDs.includes(sid))) {
        expect(trackedIDs).not.toContain(id);
      }
      // Avoid unused false positive if trigger note appeared naturally: it must still match text.
      if (dynamic.noteIDs.includes("note_trigger_omitted")) {
        expect(dynamic.text).toContain("NOTA_TRIGGER_OMITIDA");
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
