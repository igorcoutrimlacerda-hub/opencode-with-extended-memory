import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { addPlanStep, createPlan, getPlan, nextPlanStep, recordPlanResult } from "../src/core/plans.ts";
import {
  MAX_NO_PROGRESS_CYCLES,
  MAX_STEP_ATTEMPTS,
  acquirePlanLease,
  recordToolEvidence,
  releasePlanLease,
  startPlanStep,
} from "../src/core/orchestration.ts";
import { now } from "../src/util.ts";

describe("P1 — máquina de estados, lease e verificação independente", () => {
  test("lease exclusivo, dependências, evidência verificada e conclusão do plano", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-orch-"));
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      void config;
      const project = ensureProject(store, { id: "prj_orch", directory: tmp });
      const created = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_a",
        title: "Plano orquestrado",
        goal: "Validar máquina de estados",
        steps: [{ title: "Etapa 1", acceptance: "teste passa" }],
      });
      const step1 = created.steps[0]!;
      const plan = addPlanStep(store, project.id, created.id, {
        title: "Etapa 2",
        acceptance: "teste passa",
        dependsOn: [step1.id],
      })!;
      const step2 = plan.steps[1]!;
      expect(nextPlanStep(store, project.id, plan.id)?.run?.state).toBe("executing");

      const leaseA = acquirePlanLease(store, project.id, plan.id, "ses_a");
      expect(leaseA.ok).toBe(true);
      const leaseB = acquirePlanLease(store, project.id, plan.id, "ses_b");
      expect(leaseB.ok).toBe(false);
      if (!leaseB.ok) {
        expect(leaseB.error).toBe("plano_em_uso_por_outra_sessao");
        expect(leaseB.leaseSessionID).toBe("ses_a");
      }
      const releaseByB = releasePlanLease(store, project.id, plan.id, "ses_b");
      expect(releaseByB.ok).toBe(false);
      if (!releaseByB.ok) expect(releaseByB.error).toBe("lease_de_outra_sessao");

      // Expired lease can be taken over by another session.
      store.run("UPDATE plan_runs SET lease_expires_at = ? WHERE plan_id = ?", [now() - 1000, plan.id]);
      const takeover = acquirePlanLease(store, project.id, plan.id, "ses_b");
      expect(takeover.ok).toBe(true);
      expect(takeover.ok && takeover.run.lease?.sessionID).toBe("ses_b");
      releasePlanLease(store, project.id, plan.id, "ses_b");
      acquirePlanLease(store, project.id, plan.id, "ses_a");

      const started1 = startPlanStep(store, project.id, plan.id, "ses_a");
      expect(started1.ok).toBe(true);
      if (started1.ok) {
        expect(started1.stepID).toBe(step1!.id);
        expect(started1.attempt).toBe(1);
      }
      const startByB = startPlanStep(store, project.id, plan.id, "ses_b");
      expect(startByB.ok).toBe(false);
      if (!startByB.ok) expect(startByB.error).toBe("plano_em_uso_por_outra_sessao");

      // Cannot start step 2 before dependency step 1 is completed.
      const depBlocked = startPlanStep(store, project.id, plan.id, "ses_a", step2!.id);
      expect(depBlocked.ok).toBe(false);
      if (!depBlocked.ok) expect(depBlocked.error).toBe("dependencia_pendente");

      // Self-reported textual evidence is not enough anymore.
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step1!.id, {
          sessionID: "ses_a",
          status: "completed",
          evidence: "eu digo que passou",
        }),
      ).toThrow("evidencia_textual_nao_verificada");
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step1!.id, {
          sessionID: "ses_a",
          status: "completed",
          tests: { command: "bun test", passed: true },
        }),
      ).toThrow("evidencia_de_teste_nao_verificada");

      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "12 pass" },
      });
      const done1 = recordPlanResult(store, project.id, plan.id, step1!.id, {
        sessionID: "ses_a",
        status: "completed",
        summary: "etapa 1 pronta",
        tests: { command: "bun test", passed: true },
      });
      expect(done1?.plan.steps.find((step) => step.id === step1!.id)?.status).toBe("concluida");
      expect(done1?.run?.state).toBe("executing");
      expect((done1?.plan.steps[0]?.result as { verifiedBy?: string[] } | null)?.verifiedBy?.some((item) => item.startsWith("tool_evidence:"))).toBe(true);

      const started2 = startPlanStep(store, project.id, plan.id, "ses_a");
      expect(started2.ok).toBe(true);
      if (started2.ok) expect(started2.stepID).toBe(step2!.id);

      // Another session cannot record a result while the lease is active.
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step2!.id, {
          sessionID: "ses_b",
          status: "failed",
          summary: "intruso",
        }),
      ).toThrow("plano_em_uso_por_outra_sessao");

      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "shell",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "12 pass" },
      });
      const done2 = recordPlanResult(store, project.id, plan.id, step2!.id, {
        sessionID: "ses_a",
        status: "completed",
        summary: "etapa 2 pronta",
        tests: { command: "bun test", passed: true },
      });
      expect(done2?.plan.status).toBe("concluido");
      expect(done2?.run?.state).toBe("completed");
      expect(done2?.run?.lease).toBeNull();
      expect(getPlan(store, project.id, plan.id)?.steps.every((step) => step.status === "concluida")).toBe(true);

      const events = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND kind IN ('plan.step.started','plan.run.state','plan.lease.acquired','plan.completed')",
        [project.id],
      );
      expect(events?.n ?? 0).toBeGreaterThanOrEqual(5);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("limites de tentativas (3) e ciclos sem progresso (5) bloqueiam a execução", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_orch_limits", directory: "/tmp/prj_orch_limits" });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_x",
        title: "Limites",
        goal: "Validar bloqueios determinísticos",
        steps: [{ title: "Etapa única" }],
      });
      const step = plan.steps[0]!;
      acquirePlanLease(store, project.id, plan.id, "ses_x");
      startPlanStep(store, project.id, plan.id, "ses_x");

      const fail1 = recordPlanResult(store, project.id, plan.id, step.id, {
        sessionID: "ses_x",
        status: "failed",
        summary: "falha 1",
      });
      expect(fail1?.run?.state).toBe("executing");
      expect(fail1?.run?.failedAttemptsCurrentStep).toBe(1);

      startPlanStep(store, project.id, plan.id, "ses_x");
      const fail2 = recordPlanResult(store, project.id, plan.id, step.id, {
        sessionID: "ses_x",
        status: "failed",
        summary: "falha 2",
      });
      expect(fail2?.run?.state).toBe("planning");
      expect(fail2?.run?.failedAttemptsCurrentStep).toBe(2);

      startPlanStep(store, project.id, plan.id, "ses_x");
      const fail3 = recordPlanResult(store, project.id, plan.id, step.id, {
        sessionID: "ses_x",
        status: "failed",
        summary: "falha 3",
      });
      expect(fail3?.run?.state).toBe("blocked");
      expect(fail3?.run?.failedAttemptsCurrentStep).toBe(MAX_STEP_ATTEMPTS ?? 3);
      expect(fail3?.plan.steps[0]?.status).toBe("bloqueada");
      const blockedStart = startPlanStep(store, project.id, plan.id, "ses_x");
      expect(blockedStart.ok).toBe(false);

      // Separate plan: five non-completed outcomes across steps hit the no-progress cycle limit.
      const cyclePlan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_y",
        title: "Ciclos",
        goal: "Validar limite de ciclos sem progresso",
        steps: [{ title: "A" }, { title: "B" }, { title: "C" }, { title: "D" }, { title: "E" }],
      });
      acquirePlanLease(store, project.id, cyclePlan.id, "ses_y");
      let last = recordPlanResult(store, project.id, cyclePlan.id, cyclePlan.steps[0]!.id, {
        sessionID: "ses_y",
        status: "failed",
        summary: "sem progresso",
      });
      for (let i = 1; i < cyclePlan.steps.length; i++) {
        last = recordPlanResult(store, project.id, cyclePlan.id, cyclePlan.steps[i]!.id, {
          sessionID: "ses_y",
          status: "failed",
          summary: `sem progresso ${i + 1}`,
        });
      }
      expect(last?.run?.noProgressCycles).toBe(MAX_NO_PROGRESS_CYCLES ?? 5);
      expect(last?.run?.state).toBe("blocked");
    } finally {
      store.close();
    }
  });
});
