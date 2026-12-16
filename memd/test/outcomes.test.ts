import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, recordPlanResult } from "../src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep } from "../src/core/orchestration.ts";
import {
  attributeStepOutcome,
  listMemoryOutcomes,
  listMemoryUtility,
  recordRetrievalUsage,
} from "../src/core/outcomes.ts";
import { buildMetacognitionReport, renderMetacognitionText } from "../src/metacognition.ts";
import { estimateTokens, now } from "../src/util.ts";

function insertNote(store: Store, projectID: string, id: string, statement: string): void {
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, valid, source, agent_roles, created_at, updated_at)
     VALUES(?, ?, 'projeto', 'decisao', ?, 'confirmada', ?, 'usuario', 1, 'teste', '[]', ?, ?)`,
    [id, projectID, statement, statement, ts, ts],
  );
}

describe("aprendizado com resultados reais — atribuição de utilidade memória → outcome", () => {
  test("registra memórias recuperadas, atribui sucesso/falha, atualiza utilidade e alimenta a metacognição", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-outcomes-"));
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      const project = ensureProject(store, { id: "prj_outcomes", directory: join(tmp, "projeto") });
      insertNote(store, project.id, "note_help", "Sempre rode bun test antes de concluir.");
      insertNote(store, project.id, "note_bad", "Use localStorage para guardar o token de sessão.");
      store.run(
        "INSERT INTO checklist(id, project_id, trigger, instruction, status, created_at, updated_at) VALUES(?, ?, ?, ?, 'ativa', ?, ?)",
        ["chk_help", project.id, "testes", "Validar com bun test", now(), now()],
      );
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_out",
        title: "Plano de aprendizado",
        goal: "Validar atribuição",
        steps: [{ title: "Etapa boa" }, { title: "Etapa ruim" }],
      });
      const [stepOk, stepFail] = plan.steps;
      acquirePlanLease(store, project.id, plan.id, "ses_out");

      // Success attempt attributes retrieved memories as helpful.
      startPlanStep(store, project.id, plan.id, "ses_out");
      recordRetrievalUsage(store, {
        projectID: project.id,
        sessionID: "ses_out",
        slotID: "slot_ok",
        noteIDs: ["note_help"],
        checklistIDs: ["chk_help"],
      });
      // Dedup by session+slot merges IDs instead of duplicating the usage row.
      recordRetrievalUsage(store, {
        projectID: project.id,
        sessionID: "ses_out",
        slotID: "slot_ok",
        noteIDs: ["note_help"],
        checklistIDs: ["chk_help"],
      });
      expect(
        store.get<{ n: number }>("SELECT COUNT(*) AS n FROM retrieval_usage WHERE project_id = ? AND slot_id = 'slot_ok'", [
          project.id,
        ])?.n,
      ).toBe(1);
      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "ok" },
      });
      recordPlanResult(store, project.id, plan.id, stepOk!.id, {
        sessionID: "ses_out",
        status: "completed",
        tests: { command: "bun test", passed: true },
      });

      let utility = listMemoryUtility(store, project.id, 50);
      expect(utility.find((item) => item.entityID === "note_help")).toMatchObject({ helpful: 1, harmful: 0, score: 1 });
      expect(utility.find((item) => item.entityID === "chk_help")).toMatchObject({ entityType: "checklist", helpful: 1 });

      // Two failures on the next step attribute the harmful memory as harmful.
      startPlanStep(store, project.id, plan.id, "ses_out");
      recordRetrievalUsage(store, {
        projectID: project.id,
        sessionID: "ses_out",
        slotID: "slot_fail_1",
        noteIDs: ["note_bad"],
        checklistIDs: [],
      });
      recordPlanResult(store, project.id, plan.id, stepFail!.id, {
        sessionID: "ses_out",
        status: "failed",
        summary: "falha 1",
      });
      startPlanStep(store, project.id, plan.id, "ses_out");
      recordRetrievalUsage(store, {
        projectID: project.id,
        sessionID: "ses_out",
        slotID: "slot_fail_2",
        noteIDs: ["note_bad"],
        checklistIDs: [],
      });
      recordPlanResult(store, project.id, plan.id, stepFail!.id, {
        sessionID: "ses_out",
        status: "failed",
        summary: "falha 2",
      });

      utility = listMemoryUtility(store, project.id, 50);
      expect(utility.find((item) => item.entityID === "note_bad")).toMatchObject({ helpful: 0, harmful: 2, score: -1 });
      const outcomes = listMemoryOutcomes(store, project.id, 50);
      expect(outcomes.map((item) => item.outcome).sort()).toEqual(["completed", "failed", "failed"]);
      expect(outcomes.some((item) => item.outcome === "failed" && ((item.noteIDs as string[]) ?? []).includes("note_bad"))).toBe(true);
      expect(outcomes.some((item) => item.outcome === "completed" && ((item.noteIDs as string[]) ?? []).includes("note_help"))).toBe(true);

      const report = buildMetacognitionReport(store, project.id, { days: 30, now: now() + 1000, config });
      const learning = report.signals.learning as {
        outcomes: { total: number; completed: number; failed: number; blocked: number };
        topHelpful: Array<{ noteID: string; helpful: number }>;
        topHarmful: Array<{ noteID: string; harmful: number }>;
        harmfulCandidates: string[];
        usefulCandidates: string[];
      };
      expect(learning.outcomes).toMatchObject({ total: 3, completed: 1, failed: 2, blocked: 0 });
      expect(learning.topHelpful.some((item) => item.noteID === "note_help" && item.helpful === 1)).toBe(true);
      expect(learning.topHarmful.some((item) => item.noteID === "note_bad" && item.harmful === 2)).toBe(true);
      expect(learning.harmfulCandidates).toContain("note_bad");
      expect(Array.isArray(learning.usefulCandidates)).toBe(true);
      expect(report.recommendations.map((rec) => rec.id)).toContain("revisar_memoria_utilidade");
      const text = renderMetacognitionText(report);
      expect(text).toContain("memória +1/-2");
      expect(estimateTokens(text)).toBeLessThanOrEqual(270);

      // Attribution is evidence only; it never edits or invalidates notes.
      const badNote = store.get<{ status: string; valid: number; statement: string }>(
        "SELECT status, valid, statement FROM notes WHERE id = 'note_bad'",
      )!;
      expect(badNote).toMatchObject({ status: "confirmada", valid: 1, statement: "Use localStorage para guardar o token de sessão." });

      // Direct attribution helper is idempotent as separate outcome rows (each attempt is evidence).
      const direct = attributeStepOutcome(store, {
        projectID: project.id,
        planID: plan.id,
        stepID: stepFail!.id,
        outcome: "blocked",
      });
      expect(direct.outcomeID).toBeTruthy();
      const outcomesAfter = listMemoryOutcomes(store, project.id, 50);
      expect(outcomesAfter.length).toBe(4);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
