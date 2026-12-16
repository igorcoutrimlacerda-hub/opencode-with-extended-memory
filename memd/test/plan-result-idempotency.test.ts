import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, recordPlanResult, type PlanResultInput } from "../src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep } from "../src/core/orchestration.ts";
import { createStrategy } from "../src/core/strategies.ts";

function count(store: Store, sql: string, params: string[] = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

/** Estado SQLite relevante; comparado dentro da mesma store para evitar IDs aleatórios entre stores. */
function snapshot(store: Store): Record<string, unknown> {
  return {
    plans: store.all("SELECT id, status, current_step_id, updated_at FROM plans ORDER BY id"),
    steps: store.all("SELECT id, status, result_json, updated_at FROM plan_steps ORDER BY id"),
    runs: store.all(
      "SELECT plan_id, state, current_step_id, no_progress_cycles, last_progress_at, lease_session_id, updated_at FROM plan_runs ORDER BY plan_id",
    ),
    attempts: store.all(
      "SELECT id, attempt, status, summary, result_json, finished_at FROM plan_step_attempts ORDER BY rowid",
    ),
    ledger: store.all("SELECT id, kind, entity_id, payload, status, attempts FROM ledger_events ORDER BY rowid"),
    outcomes: store.all("SELECT id, outcome, note_ids, checklist_ids, strategy_ids, dedupe_key FROM memory_outcomes ORDER BY rowid"),
    utility: store.all(
      "SELECT project_id, entity_type, entity_id, helpful, harmful, neutral, score FROM memory_utility ORDER BY project_id, entity_type, entity_id",
    ),
    strategyApps: store.all("SELECT id, strategy_id, outcome, evidence FROM strategy_applications ORDER BY rowid"),
    strategies: store.all("SELECT id, helpful, harmful, neutral, status FROM agent_strategies ORDER BY id"),
    applications: store.all(
      "SELECT idempotency_key, payload_hash, status, attempt_id, session_id, result_json FROM plan_result_applications ORDER BY rowid",
    ),
  };
}

function setup(tmp: string, projectID: string) {
  const store = new Store(":memory:");
  const project = ensureProject(store, { id: projectID, directory: tmp });
  const plan = createPlan(store, {
    projectID: project.id,
    sessionID: "ses_idem",
    title: "Idempotência de resultado",
    goal: "Validar reenvio sem duplicação de avanço, contadores ou crédito",
    steps: [
      { title: "Etapa 1", acceptance: "teste passa" },
      { title: "Etapa 2", acceptance: "teste passa" },
    ],
  });
  expect(acquirePlanLease(store, project.id, plan.id, "ses_idem").ok).toBe(true);
  expect(startPlanStep(store, project.id, plan.id, "ses_idem").ok).toBe(true);
  recordToolEvidence(store, {
    projectID: project.id,
    sessionID: "ses_builder",
    tool: "bash",
    status: "completed",
    input: { command: "bun test" },
    output: { output: "2 pass" },
  });
  const created = createStrategy(store, {
    projectID: project.id,
    role: "builder",
    scope: "agente",
    title: "Estratégia idempotente",
    description: "Rodar testes antes de registrar resultado.",
    contextTags: ["idempotencia"],
  });
  expect(created.ok).toBe(true);
  const strategyID = created.ok ? created.strategy.id : "";
  const input: PlanResultInput = {
    sessionID: "ses_idem",
    status: "completed",
    summary: "etapa 1 concluída",
    tests: { command: "bun test", passed: true },
    appliedStrategyIDs: [strategyID],
  };
  return { store, project, plan, strategyID, input };
}

describe("P1-04A — reenvio idempotente de resultado de etapa", () => {
  test("replay idêntico com a mesma chave não duplica avanço, tentativas, eventos nem crédito", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-idem-"));
    const { store, project, plan, strategyID, input } = setup(tmp, "prj_idem_replay");
    try {
      const step = plan.steps[0]!;
      const first = recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_replay_1" });
      expect(first?.plan.steps[0]?.status).toBe("concluida");
      expect(first?.idempotent).toBeUndefined();

      const before = snapshot(store);
      const replay = recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_replay_1" });
      expect(replay?.idempotent).toBe(true);
      expect(snapshot(store)).toEqual(before);

      expect(count(store, "SELECT COUNT(*) AS n FROM plan_step_attempts WHERE plan_id = ? AND step_id = ?", [plan.id, step.id])).toBe(1);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'plan.step.result' AND entity_id = ? AND payload LIKE ?", [
          plan.id,
          `%"${step.id}"%`,
        ]),
      ).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID])).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM memory_outcomes WHERE project_id = ? AND step_id = ?", [project.id, step.id])).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM plan_result_applications WHERE idempotency_key = ?", ["res_replay_1"])).toBe(1);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reenvio divergente para a mesma chave/tentativa retorna resultado_conflitante sem mutar estado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-idem-conflict-"));
    const { store, project, plan, input } = setup(tmp, "prj_idem_conflict");
    try {
      const step = plan.steps[0]!;
      const first = recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_conflict_1" });
      expect(first?.plan.steps[0]?.status).toBe("concluida");
      const before = snapshot(store);

      // Mesma chave, status divergente.
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step.id, {
          ...input,
          status: "failed",
          summary: "divergente",
          idempotencyKey: "res_conflict_1",
        }),
      ).toThrow("resultado_conflitante");
      expect(snapshot(store)).toEqual(before);

      // Outra chave apontando para a mesma tentativa já finalizada, com payload divergente.
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step.id, {
          ...input,
          summary: "outra chave na mesma tentativa",
          idempotencyKey: "res_conflict_2",
        }),
      ).toThrow("resultado_conflitante");
      expect(snapshot(store)).toEqual(before);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resposta perdida: segundo envio com resultID produz estado SQLite idêntico ao primeiro", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-idem-lost-"));
    const { store, project, plan, input } = setup(tmp, "prj_idem_lost");
    try {
      const step = plan.steps[0]!;
      const first = recordPlanResult(store, project.id, plan.id, step.id, { ...input, resultID: "res_lost_1" });
      const afterSingleApply = snapshot(store);

      // Simula interrupção após o commit e antes da resposta: mesmo payload/chave é reenviado.
      const replay = recordPlanResult(store, project.id, plan.id, step.id, { ...input, resultID: "res_lost_1" });
      expect(replay?.idempotent).toBe(true);
      expect(replay?.plan.status).toBe(first?.plan.status);
      expect(snapshot(store)).toEqual(afterSingleApply);
      expect(count(store, "SELECT COUNT(*) AS n FROM plan_result_applications WHERE idempotency_key = ?", ["res_lost_1"])).toBe(1);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("compatibilidade: sem chave mantém fluxo atual e chave nova em nova tentativa é aceita", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-idem-compat-"));
    const { store, project, plan, input } = setup(tmp, "prj_idem_compat");
    try {
      const step1 = plan.steps[0]!;
      const step2 = plan.steps[1]!;
      recordPlanResult(store, project.id, plan.id, step1.id, input);
      expect(count(store, "SELECT COUNT(*) AS n FROM plan_result_applications")).toBe(0);

      expect(startPlanStep(store, project.id, plan.id, "ses_idem").ok).toBe(true);
      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "2 pass" },
      });
      const second = recordPlanResult(store, project.id, plan.id, step2.id, {
        ...input,
        summary: "etapa 2 concluída",
        idempotencyKey: "res_step_2",
      });
      expect(second?.plan.status).toBe("concluido");
      expect(second?.run?.state).toBe("completed");
      expect(count(store, "SELECT COUNT(*) AS n FROM plan_result_applications")).toBe(1);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("HTTP propaga idempotencyKey, devolve replay idempotente e 409 para resultado_conflitante", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-idem-http-"));
    const config = defaultConfig();
    config.tokenFile = join(tmp, "token");
    config.embeddings = { ...config.embeddings, mode: "off" };
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const project = ensureProject(store, { id: "prj_idem_http", directory: tmp });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_idem",
        title: "Idempotência HTTP",
        goal: "Validar propagação da chave pelo endpoint",
        steps: [{ title: "Etapa HTTP", acceptance: "teste passa" }],
      });
      expect(acquirePlanLease(store, project.id, plan.id, "ses_idem").ok).toBe(true);
      expect(startPlanStep(store, project.id, plan.id, "ses_idem").ok).toBe(true);
      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "1 pass" },
      });

      const token = readFileSync(config.tokenFile, "utf8").trim();
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const issued = (await (
        await fetch(`${base}/v1/capability/issue`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ sessionID: "ses_idem", agent: "software-engineer", projectID: project.id }),
        })
      ).json()) as { capability: string };
      const writeAuth = { ...auth, "x-memd-capability": issued.capability };
      const post = (body: unknown) =>
        fetch(`${base}/v1/plans/result`, { method: "POST", headers: writeAuth, body: JSON.stringify(body) });

      const body = {
        projectID: project.id,
        planID: plan.id,
        stepID: plan.steps[0]!.id,
        sessionID: "ses_idem",
        status: "completed",
        summary: "etapa http concluída",
        tests: { command: "bun test", passed: true },
        idempotencyKey: "res_http_1",
      };
      const first = await post(body);
      expect(first.status).toBe(200);

      const replay = await post(body);
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as Record<string, unknown>).idempotent).toBe(true);
      expect(count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'plan.step.result' AND entity_id = ?", [plan.id])).toBe(1);

      const conflict = await post({ ...body, status: "failed", summary: "divergente" });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: "resultado_conflitante" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
