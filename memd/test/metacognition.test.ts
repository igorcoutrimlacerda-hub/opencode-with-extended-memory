import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan } from "../src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep } from "../src/core/orchestration.ts";
import { recordPlanResult } from "../src/core/plans.ts";
import { buildMetacognitionReport, renderMetacognitionText } from "../src/metacognition.ts";
import { estimateTokens, now, randomId } from "../src/util.ts";
import { createApi } from "../src/http.ts";
import { readFileSync } from "node:fs";

describe("Metacognição determinística baseada em evidências", () => {
  test("agrega sinais de planos/tentativas/ferramentas/modelos/RAG/memória/erros e gera recomendações verificáveis", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-meta-"));
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      const project = ensureProject(store, { id: "prj_meta", directory: join(tmp, "projeto") });
      const baseTs = now();
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_meta",
        title: "Implementar recurso",
        goal: "Validar metacognição",
        steps: [{ title: "Etapa difícil" }],
      });
      const step = plan.steps[0]!;
      acquirePlanLease(store, project.id, plan.id, "ses_meta");
      startPlanStep(store, project.id, plan.id, "ses_meta");
      recordPlanResult(store, project.id, plan.id, step.id, { sessionID: "ses_meta", status: "failed", summary: "falha 1" });
      startPlanStep(store, project.id, plan.id, "ses_meta");
      recordPlanResult(store, project.id, plan.id, step.id, { sessionID: "ses_meta", status: "failed", summary: "falha 2" });
      startPlanStep(store, project.id, plan.id, "ses_meta");
      const blocked = recordPlanResult(store, project.id, plan.id, step.id, {
        sessionID: "ses_meta",
        status: "failed",
        summary: "falha 3",
      });
      expect(blocked?.run?.state).toBe("blocked");

      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "error",
        input: { command: "bun test" },
        output: { error: "1 test failed" },
        commitSha: "",
      });
      for (let i = 0; i < 6; i++) {
        store.run(
          `INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, reasoning_tokens, cache_read, cache_write, cost_usd, latency_ms, finish)
           VALUES(?, ?, ?, ?, 'primary', 'step', 'deepseek', 'deepseek-flash', 1000, 100, 0, 0, 0, 0.01, 500, 'stop')`,
          [randomId("call"), project.id, "ses_meta", baseTs - 1000 + i],
        );
      }
      store.run(
        `INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, reasoning_tokens, cache_read, cache_write, cost_usd, latency_ms, finish)
         VALUES(?, ?, ?, ?, 'aux', 'extract_turn', 'deepseek', 'deepseek-flash', 180000, 1000, 0, 0, 0, 0.05, 800, 'stop')`,
        [randomId("call"), project.id, "ses_meta", baseTs - 500],
      );
      store.run(
        `INSERT INTO rag_channel_stats(project_id, channel, calls, selected_items, tokens_total, last_used_at)
         VALUES(?, 'semantic', 20, 20, 1200, ?), (?, 'episodic', 5, 5, 300, ?)`,
        [project.id, baseTs, project.id, baseTs],
      );
      store.run(
        `INSERT INTO rag_feedback(id, project_id, channel, entity_type, entity_id, query, useful, created_at)
         VALUES(?, ?, 'semantic', 'note', 'note_1', 'q1', 1, ?), (?, ?, 'semantic', 'note', 'note_2', 'q2', 0, ?),
                (?, ?, 'semantic', 'note', 'note_3', 'q3', 0, ?), (?, ?, 'semantic', 'note', 'note_4', 'q4', 0, ?)`,
        [
          randomId("fb"),
          project.id,
          baseTs - 100,
          randomId("fb"),
          project.id,
          baseTs - 100,
          randomId("fb"),
          project.id,
          baseTs - 100,
          randomId("fb"),
          project.id,
          baseTs - 100,
        ],
      );
      for (let i = 0; i < 2; i++) {
        store.run(
          "INSERT INTO slots(id, project_id, session_id, ts, user_text, errors_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
          [randomId("slot"), project.id, "ses_meta", baseTs - 100, "tentativa", JSON.stringify(["TypeError: x is undefined"]), baseTs - 100],
        );
      }
      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen, importance, valid, source, agent_roles, created_at, updated_at)
         VALUES(?, ?, 'projeto', 'comando', ?, 'confirmada', ?, 'usuario', 1, 2, 0.7, 1, 'teste', '["builder"]', ?, ?)`,
        ["note_meta_cand", project.id, "Sempre rodar bun test antes de concluir", "Sempre rodar bun test antes de concluir", baseTs, baseTs],
      );
      store.run(
        "INSERT INTO tasks(id, project_id, title, state, source, created_at, updated_at) VALUES(?, ?, ?, 'aberta', 'teste', ?, ?)",
        ["task_meta", project.id, "Revisar fluxo", baseTs, baseTs],
      );
      store.run(
        "INSERT INTO episodes(id, project_id, session_id, goal, outcome, state, started_at, ended_at, created_at) VALUES(?, ?, ?, ?, ?, 'consolidado', ?, ?, ?)",
        ["ep_meta", project.id, "ses_meta", "g", "o", baseTs, baseTs, baseTs],
      );

      const beforeSpecs = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_specializations")?.n ?? 0;
      const report = buildMetacognitionReport(store, project.id, { days: 30, now: baseTs + 60_000, config });
      const again = buildMetacognitionReport(store, project.id, { days: 30, now: baseTs + 60_000, config });
      expect(report.hash).toBe(again.hash);

      const plans = report.signals.plans as { counts: { total: number }; steps: { bloqueada: number }; runs: { blocked: number; noProgressMax: number } };
      expect(plans.counts.total).toBe(1);
      expect(plans.steps.bloqueada).toBe(1);
      expect(plans.runs.blocked).toBe(1);
      const attempts = report.signals.attempts as { failed: number; stepsAtLimit: number; total: number };
      expect(attempts.failed).toBe(3);
      expect(attempts.stepsAtLimit).toBe(1);
      const tools = report.signals.tools as { testStatus: string; errors: number; testRuns: number };
      expect(tools.testStatus).toBe("failed");
      expect(tools.errors).toBe(1);
      expect(tools.testRuns).toBe(1);
      const models = report.signals.models as { calls: number; cacheHitRate: number; costUsd: number; auxBudget: { tokenRatio: number } };
      expect(models.calls).toBe(7);
      expect(models.cacheHitRate).toBe(0);
      expect(models.costUsd).toBeGreaterThan(0);
      expect(models.auxBudget.tokenRatio).toBeGreaterThanOrEqual(0.8);
      const rag = report.signals.rag as { feedback: { total: number; usefulRate: number; lowUsefulChannels: string[] }; channels: unknown[] };
      expect(rag.feedback.total).toBe(4);
      expect(rag.feedback.usefulRate).toBe(0.25);
      expect(rag.feedback.lowUsefulChannels).toContain("semantic");
      expect(rag.channels.length).toBe(2);
      const memory = report.signals.memory as { notes: { confirmed: number }; episodes: { consolidated: number }; specializationCandidatesEligible: number };
      expect(memory.notes.confirmed).toBe(1);
      expect(memory.episodes.consolidated).toBe(1);
      expect(memory.specializationCandidatesEligible).toBeGreaterThanOrEqual(1);
      const tasks = report.signals.tasks as { counts: { aberta: number } };
      expect(tasks.counts.aberta).toBe(1);
      const errors = report.signals.errors as { total: number; recurring: Array<{ count: number }> };
      expect(errors.total).toBe(2);
      expect(errors.recurring[0]?.count).toBe(2);

      const ids = report.recommendations.map((rec) => rec.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          "replanejar_bloqueio",
          "revisar_tentativas",
          "reexecutar_testes",
          "orcamento_auxiliar",
          "cache_baixo",
          "revisar_rag",
          "revisar_especializacoes",
          "erro_recorrente",
        ]),
      );
      expect(report.recommendations[0]?.severity).toBe("high");

      const text = renderMetacognitionText(report);
      expect(text).toContain("Metacognição");
      expect(text).toContain("Recomendações:");
      expect(text).toContain("Replanejar bloqueios");
      expect(estimateTokens(text)).toBeLessThanOrEqual(270);

      // Metacognition only reports/proposes; it never mutates specializations or identity.
      const afterSpecs = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_specializations")?.n ?? 0;
      expect(afterSpecs).toBe(beforeSpecs);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("endpoint GET /v1/metacognition retorna relatório, texto e tokens", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-meta-http-"));
    const config = defaultConfig();
    config.tokenFile = join(tmp, "token");
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const project = ensureProject(store, { id: "prj_meta_http", directory: join(tmp, "projeto") });
      const token = readFileSync(config.tokenFile, "utf8").trim();
      const response = await fetch(`http://127.0.0.1:${port}/v1/metacognition?projectID=${project.id}&days=7`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { report: { projectID: string; recommendations: unknown[] }; text: string; tokens: number };
      expect(body.report.projectID).toBe(project.id);
      expect(Array.isArray(body.report.recommendations)).toBe(true);
      expect(body.text).toContain("Metacognição (7d)");
      expect(body.tokens).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
