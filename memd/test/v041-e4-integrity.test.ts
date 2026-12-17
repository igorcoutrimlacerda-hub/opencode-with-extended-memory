import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, recordPlanResult } from "../src/core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../src/core/orchestration.ts";
import { attributeStepOutcome } from "../src/core/outcomes.ts";
import {
  applyStrategyOutcome,
  createStrategy,
  listStrategyTracking,
} from "../src/core/strategies.ts";

function count(store: Store, sql: string, params: string[] = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

function strategyRow(store: Store, id: string) {
  return store.get<{ helpful: number; harmful: number; neutral: number; status: string; distinct_projects: number }>(
    "SELECT helpful, harmful, neutral, status, distinct_projects FROM agent_strategies WHERE id = ?",
    [id],
  )!;
}

function createMeasuredPlan(
  store: Store,
  projectID: string,
  sessionID: string,
  tag: string,
  options: { manual?: boolean } = {},
) {
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: `Plano ${tag}`,
    goal: "Validar aprendizado estratégico medido",
    steps: [
      {
        title: "Etapa medida",
        ...(options.manual === false
          ? {}
          : { doneWhen: [{ id: "ok", kind: "manual" as const, description: "revisão aprovada" }] }),
      },
    ],
  });
  const step = plan.steps[0]!;
  acquirePlanLease(store, projectID, plan.id, sessionID);
  startPlanStep(store, projectID, plan.id, sessionID);
  return { plan, step };
}

describe("v0.4.1 E4 — aprendizado estratégico idempotente e vinculado a evidência (LEARN-01)", () => {
  test("mesmo attempt aplicado 2× e 3ª vez em outro projeto não duplica nem promove", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e4-idem-"));
    const store = new Store(":memory:");
    try {
      const projectA = ensureProject(store, { id: "prj_e4_idem_a", directory: join(tmp, "a") });
      const projectB = ensureProject(store, { id: "prj_e4_idem_b", directory: join(tmp, "b") });
      const created = createStrategy(store, {
        projectID: projectA.id,
        role: "builder",
        scope: "agente",
        title: "Estratégia idempotente E4",
        description: "Validar idempotência por tentativa.",
        contextTags: ["idempotencia"],
      });
      expect(created.ok).toBe(true);
      const strategyID = created.ok ? created.strategy.id : "";

      const { plan, step } = createMeasuredPlan(store, projectA.id, "ses_e4_idem", "idem");
      recordPlanResult(store, projectA.id, plan.id, step.id, {
        sessionID: "ses_e4_idem",
        status: "completed",
        summary: "primeira aplicação medida",
        manualConfirmations: ["ok"],
        appliedStrategyIDs: [strategyID],
        idempotencyKey: "res_e4_idem_1",
      });
      const attempt = store.get<{ id: string }>(
        "SELECT id FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY rowid DESC LIMIT 1",
        [projectA.id, plan.id, step.id],
      )!;
      expect(attempt?.id).toBeTruthy();

      const before = {
        strategy: strategyRow(store, strategyID),
        applications: count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID]),
        tracking: count(store, "SELECT COUNT(*) AS n FROM strategy_tracking WHERE strategy_id = ?", [strategyID]),
        appliedEvents: count(
          store,
          "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'strategy.applied' AND entity_id = ?",
          [strategyID],
        ),
        validatedEvents: count(
          store,
          "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'strategy.validated' AND entity_id = ?",
          [strategyID],
        ),
      };
      expect(before.strategy).toMatchObject({ helpful: 1, harmful: 0, neutral: 0, status: "candidata", distinct_projects: 1 });
      expect(before.applications).toBe(1);
      expect(before.tracking).toBe(1);

      // 2ª aplicação do MESMO attempt/resultado: replay idempotente, sem novas linhas/contadores/ledger.
      const second = applyStrategyOutcome(store, {
        strategyID,
        projectID: projectA.id,
        planID: plan.id,
        stepID: step.id,
        attemptID: attempt.id,
        outcome: "completed",
        evidence: "replay medido",
        measured: true,
      });
      expect(second.ok).toBe(true);
      if (second.ok) expect(second.idempotent).toBe(true);
      const secondViaAttribution = attributeStepOutcome(store, {
        projectID: projectA.id,
        planID: plan.id,
        stepID: step.id,
        attemptID: attempt.id,
        outcome: "completed",
        strategyIDs: [strategyID],
        dedupeKey: "replay_com_dedupe_diferente",
      });
      expect(secondViaAttribution.strategyIDs).toEqual([strategyID]);
      expect(strategyRow(store, strategyID)).toEqual(before.strategy);
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID])).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_tracking WHERE strategy_id = ?", [strategyID])).toBe(1);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'strategy.applied' AND entity_id = ?", [strategyID]),
      ).toBe(before.appliedEvents);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'strategy.validated' AND entity_id = ?", [strategyID]),
      ).toBe(before.validatedEvents);

      // 3ª tentativa: mesmo attempt/plano/etapa informados em OUTRO projeto → rejeitado sem gravar/promover.
      const third = applyStrategyOutcome(store, {
        strategyID,
        projectID: projectB.id,
        planID: plan.id,
        stepID: step.id,
        attemptID: attempt.id,
        outcome: "completed",
        measured: true,
      });
      expect(third.ok).toBe(false);
      if (!third.ok) expect(third.error).toBe("plano_inexistente_no_projeto");
      expect(strategyRow(store, strategyID)).toMatchObject({
        helpful: 1,
        harmful: 0,
        neutral: 0,
        status: "candidata",
        distinct_projects: 1,
      });
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID])).toBe(1);
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_tracking WHERE strategy_id = ?", [strategyID])).toBe(1);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'strategy.validated' AND entity_id = ?", [strategyID]),
      ).toBe(0);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("POST /v1/strategies/apply registra apenas declaração: não altera contadores nem promove status", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e4-http-"));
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
      const projectA = ensureProject(store, { id: "prj_e4_http_a", directory: join(tmp, "a") });
      const projectB = ensureProject(store, { id: "prj_e4_http_b", directory: join(tmp, "b") });
      const created = createStrategy(store, {
        projectID: projectA.id,
        role: "builder",
        scope: "agente",
        title: "Estratégia declarada sem crédito",
        description: "Declaração HTTP não pode creditar nem validar.",
      });
      expect(created.ok).toBe(true);
      const strategyID = created.ok ? created.strategy.id : "";

      const token = readFileSync(config.tokenFile, "utf8").trim();
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const issue = async (projectID: string, sessionID: string) => {
        const res = await fetch(`${base}/v1/capability/issue`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sessionID, agent: "software-engineer", projectID }),
        });
        const body = (await res.json()) as { capability?: string };
        expect(body.capability).toBeTruthy();
        return { ...headers, "x-memd-capability": body.capability! };
      };
      const postApply = async (projectID: string, capabilityHeaders: Record<string, string>, evidence: string) => {
        const res = await fetch(`${base}/v1/strategies/apply`, {
          method: "POST",
          headers: capabilityHeaders,
          body: JSON.stringify({
            strategyID,
            projectID,
            outcome: "completed",
            evidence,
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          strategy: { helpful: number; harmful: number; neutral: number; status: string };
          declared: boolean;
        };
      };

      const capA = await issue(projectA.id, "ses_e4_http_a");
      const capB = await issue(projectB.id, "ses_e4_http_b");
      const declaredA = await postApply(projectA.id, capA, "declarado no projeto A");
      expect(declaredA.declared).toBe(true);
      expect(declaredA.strategy).toMatchObject({ helpful: 0, harmful: 0, neutral: 0, status: "candidata" });
      const declaredB = await postApply(projectB.id, capB, "declarado no projeto B");
      expect(declaredB.strategy).toMatchObject({ helpful: 0, harmful: 0, neutral: 0, status: "candidata" });

      // Reenvio idempotente da declaração no mesmo projeto/etapa também não promove nem credita.
      const replayA = await postApply(projectA.id, capA, "declarado no projeto A");
      expect(replayA.strategy).toMatchObject({ helpful: 0, harmful: 0, neutral: 0, status: "candidata" });

      expect(strategyRow(store, strategyID)).toMatchObject({
        helpful: 0,
        harmful: 0,
        neutral: 0,
        status: "candidata",
        distinct_projects: 0,
      });
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID])).toBe(0);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'strategy.validated' AND entity_id = ?", [strategyID]),
      ).toBe(0);
      const tracking = listStrategyTracking(store, projectA.id, { strategyID });
      expect(tracking[0]?.appliedAt).toBeTruthy();
      expect(tracking[0]?.verifiedAt).toBeFalsy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("atribuição automática via plano concluído/falhado é idempotente e promove só com helpful>=2 e distinct>=2 medidos", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e4-medido-"));
    const store = new Store(":memory:");
    try {
      const projectA = ensureProject(store, { id: "prj_e4_med_a", directory: join(tmp, "a") });
      const projectB = ensureProject(store, { id: "prj_e4_med_b", directory: join(tmp, "b") });

      const create = (projectID: string, title: string) => {
        const created = createStrategy(store, {
          projectID,
          role: "builder",
          scope: "agente",
          title,
          description: "Estratégia para atribuição medida.",
          contextTags: ["medido"],
        });
        expect(created.ok).toBe(true);
        return created.ok ? created.strategy.id : "";
      };

      // Estratégia 1: dois sucessos no MESMO projeto (distinct=1) não promovem.
      const sameProject = create(projectA.id, "Estratégia mesmo projeto");
      const run1 = createMeasuredPlan(store, projectA.id, "ses_e4_med_1", "m1");
      recordPlanResult(store, projectA.id, run1.plan.id, run1.step.id, {
        sessionID: "ses_e4_med_1",
        status: "completed",
        summary: "sucesso 1",
        manualConfirmations: ["ok"],
        appliedStrategyIDs: [sameProject],
        idempotencyKey: "res_e4_same_1",
      });
      const run2 = createMeasuredPlan(store, projectA.id, "ses_e4_med_2", "m2");
      recordPlanResult(store, projectA.id, run2.plan.id, run2.step.id, {
        sessionID: "ses_e4_med_2",
        status: "completed",
        summary: "sucesso 2",
        manualConfirmations: ["ok"],
        appliedStrategyIDs: [sameProject],
        idempotencyKey: "res_e4_same_2",
      });
      expect(strategyRow(store, sameProject)).toMatchObject({
        helpful: 2,
        harmful: 0,
        neutral: 0,
        status: "candidata",
        distinct_projects: 1,
      });

      // Estratégia 2: promoção apenas com 2 projetos distintos e 2 sucessos medidos.
      const crossProject = create(projectA.id, "Estratégia entre projetos medida");
      const runA = createMeasuredPlan(store, projectA.id, "ses_e4_cross_a", "cross_a");
      recordPlanResult(store, projectA.id, runA.plan.id, runA.step.id, {
        sessionID: "ses_e4_cross_a",
        status: "completed",
        summary: "sucesso A",
        manualConfirmations: ["ok"],
        appliedStrategyIDs: [crossProject],
        idempotencyKey: "res_e4_cross_a",
      });
      expect(strategyRow(store, crossProject)).toMatchObject({
        helpful: 1,
        harmful: 0,
        status: "candidata",
        distinct_projects: 1,
      });

      const runB = createMeasuredPlan(store, projectB.id, "ses_e4_cross_b", "cross_b");
      recordPlanResult(store, projectB.id, runB.plan.id, runB.step.id, {
        sessionID: "ses_e4_cross_b",
        status: "completed",
        summary: "sucesso B",
        manualConfirmations: ["ok"],
        appliedStrategyIDs: [crossProject],
        idempotencyKey: "res_e4_cross_b",
      });
      expect(strategyRow(store, crossProject)).toMatchObject({
        helpful: 2,
        harmful: 0,
        neutral: 0,
        status: "validada",
        distinct_projects: 2,
      });

      const afterValidated = {
        row: strategyRow(store, crossProject),
        apps: count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [crossProject]),
        outcomes: count(store, "SELECT COUNT(*) AS n FROM memory_outcomes WHERE strategy_ids LIKE ?", [`%${crossProject}%`]),
        tracking: count(store, "SELECT COUNT(*) AS n FROM strategy_tracking WHERE strategy_id = ?", [crossProject]),
        ledger: count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE entity_id = ? AND kind LIKE 'strategy.%'", [crossProject]),
      };
      expect(afterValidated.apps).toBe(2);
      expect(afterValidated.outcomes).toBe(2);

      // Replay idempotente do resultado B não duplica crédito, aplicações, tracking nem ledger.
      const replayB = recordPlanResult(store, projectB.id, runB.plan.id, runB.step.id, {
        sessionID: "ses_e4_cross_b",
        status: "completed",
        summary: "sucesso B",
        manualConfirmations: ["ok"],
        appliedStrategyIDs: [crossProject],
        idempotencyKey: "res_e4_cross_b",
      });
      expect(replayB?.idempotent).toBe(true);
      expect(strategyRow(store, crossProject)).toEqual(afterValidated.row);
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [crossProject])).toBe(
        afterValidated.apps,
      );
      expect(count(store, "SELECT COUNT(*) AS n FROM memory_outcomes WHERE strategy_ids LIKE ?", [`%${crossProject}%`])).toBe(
        afterValidated.outcomes,
      );
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_tracking WHERE strategy_id = ?", [crossProject])).toBe(
        afterValidated.tracking,
      );
      expect(
        count(
          store,
          "SELECT COUNT(*) AS n FROM ledger_events WHERE entity_id = ? AND kind LIKE 'strategy.%'",
          [crossProject],
        ),
      ).toBe(afterValidated.ledger);

      // Resultado real falhado incrementa harmful (medido) e não converte explicitamente em sucesso.
      const failOnly = create(projectA.id, "Estratégia apenas com falha medida");
      const failPlan = createMeasuredPlan(store, projectB.id, "ses_e4_fail", "fail");
      recordPlanResult(store, projectB.id, failPlan.plan.id, failPlan.step.id, {
        sessionID: "ses_e4_fail",
        status: "failed",
        summary: "falha medida",
        appliedStrategyIDs: [failOnly],
        idempotencyKey: "res_e4_fail_1",
      });
      expect(strategyRow(store, failOnly)).toMatchObject({
        helpful: 0,
        harmful: 1,
        neutral: 0,
        status: "candidata",
        distinct_projects: 1,
      });
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("aplicação sem plano/etapa/tentativa/evidência válidos é rejeitada com erro explícito sem gravar", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e4-reject-"));
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_e4_reject", directory: tmp });
      const created = createStrategy(store, {
        projectID: project.id,
        role: "builder",
        scope: "agente",
        title: "Estratégia sem execução",
        description: "Não pode receber crédito sem execução demonstrada.",
      });
      expect(created.ok).toBe(true);
      const strategyID = created.ok ? created.strategy.id : "";

      const noContext = applyStrategyOutcome(store, {
        strategyID,
        projectID: project.id,
        outcome: "completed",
        measured: true,
      });
      expect(noContext.ok).toBe(false);
      if (!noContext.ok) expect(noContext.error).toBe("execucao_nao_demonstrada");

      const bogusEvidence = applyStrategyOutcome(store, {
        strategyID,
        projectID: project.id,
        outcome: "completed",
        evidence: "texto solto sem evidência persistida",
        measured: true,
      });
      expect(bogusEvidence.ok).toBe(false);
      if (!bogusEvidence.ok) expect(bogusEvidence.error).toBe("execucao_nao_demonstrada");

      const bogusPlan = applyStrategyOutcome(store, {
        strategyID,
        projectID: project.id,
        planID: "plan_inexistente",
        stepID: "step_inexistente",
        outcome: "completed",
        measured: true,
      });
      expect(bogusPlan.ok).toBe(false);
      if (!bogusPlan.ok) expect(bogusPlan.error).toBe("plano_inexistente_no_projeto");

      const valid = createMeasuredPlan(store, project.id, "ses_e4_reject", "reject", { manual: false });
      const bogusAttempt = applyStrategyOutcome(store, {
        strategyID,
        projectID: project.id,
        planID: valid.plan.id,
        stepID: valid.step.id,
        attemptID: "att_inexistente",
        outcome: "completed",
        measured: true,
      });
      expect(bogusAttempt.ok).toBe(false);
      if (!bogusAttempt.ok) expect(bogusAttempt.error).toBe("tentativa_inexistente_ou_incoerente");

      expect(strategyRow(store, strategyID)).toMatchObject({
        helpful: 0,
        harmful: 0,
        neutral: 0,
        status: "candidata",
        distinct_projects: 0,
      });
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID])).toBe(0);
      expect(count(store, "SELECT COUNT(*) AS n FROM strategy_tracking WHERE strategy_id = ?", [strategyID])).toBe(0);
      expect(
        count(
          store,
          "SELECT COUNT(*) AS n FROM ledger_events WHERE entity_id = ? AND kind IN ('strategy.applied','strategy.validated','strategy.verified')",
          [strategyID],
        ),
      ).toBe(0);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("índice UNIQUE aditivo aceita DB legado com duplicatas sem falhar abertura", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e4-legacy-"));
    const dbPath = join(tmp, "legacy.db");
    let store: Store | undefined;
    try {
      store = new Store(dbPath);
      store.db.exec("DROP INDEX IF EXISTS strategy_applications_unique");
      const ts = Date.now();
      for (const id of ["sapp_dup_1", "sapp_dup_2"]) {
        store.run(
          `INSERT INTO strategy_applications(id, strategy_id, project_id, plan_id, step_id, attempt_id, outcome, evidence, created_at)
           VALUES(?, 'strat_legacy', 'prj_legacy', 'plan_legacy', 'step_legacy', 'att_legacy', 'completed', '', ?)`,
          [id, ts],
        );
      }
      store.close();
      store = undefined;

      // Reabertura: CREATE UNIQUE INDEX falha por duplicatas legadas, mas a Store continua abrindo.
      const reopened = new Store(dbPath);
      store = reopened;
      expect(count(reopened, "SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = 'strat_legacy'")).toBe(2);
    } finally {
      store?.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
