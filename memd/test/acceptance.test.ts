import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, getPlan, nextPlanStep, recordPlanResult, updatePlanStep } from "../src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep, verifyStepAcceptance } from "../src/core/orchestration.ts";
import { renderPlanJson, renderPlanMarkdown } from "../src/core/plans.ts";

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

describe("critérios de aceite estruturados (doneWhen) e verificação por critério", () => {
  test("valida cada critério com evidência independente e bloqueia conclusão parcial", () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-accept-"));
    const projectDir = join(home, "projeto");
    write(projectDir, "src/feature.ts", "export const ready = true;\n");
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    execFileSync("git", ["-C", projectDir, "add", "."]);
    execFileSync("git", ["-C", projectDir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);
    const head = execFileSync("git", ["-C", projectDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_accept", directory: projectDir });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_accept",
        title: "Implementar feature",
        goal: "Validar critérios estruturados",
        steps: [
          {
            title: "Criar feature",
            acceptance: "arquivo e testes ok",
            doneWhen: [
              { id: "tests", kind: "test", description: "bun test passa", command: "bun test" },
              { id: "file1", kind: "file_exists", description: "arquivo existe", path: "src/feature.ts" },
              { id: "content1", kind: "file_content", description: "flag ready", path: "src/feature.ts", pattern: "ready\\s*=\\s*true" },
              { id: "commit1", kind: "commit", description: "commit registrado", sha: head },
              { id: "manual1", kind: "manual", description: "revisão manual" },
            ],
          },
        ],
      });
      const step = plan.steps[0]!;
      expect(step.doneWhen).toHaveLength(5);
      expect(step.doneWhen.map((c) => c.id)).toEqual(["tests", "file1", "content1", "commit1", "manual1"]);
      expect(JSON.stringify(renderPlanJson(plan))).toContain("doneWhen");
      expect(renderPlanMarkdown(plan)).toContain("Critérios");

      acquirePlanLease(store, project.id, plan.id, "ses_accept");
      startPlanStep(store, project.id, plan.id, "ses_accept");

      // Missing tool evidence and manual confirmation blocks completion.
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step.id, {
          sessionID: "ses_accept",
          status: "completed",
          tests: { command: "bun test", passed: true },
        }),
      ).toThrow(/criterios_de_aceite_nao_atendidos:.*tests.*manual1|manual1.*tests/);

      recordToolEvidence(store, {
        projectID: project.id,
        sessionID: "ses_builder",
        tool: "bash",
        status: "completed",
        input: { command: "bun test" },
        output: { output: "5 pass" },
        commitSha: head,
      });
      const verified = verifyStepAcceptance(store, project.id, step.id, { manualConfirmations: ["manual1"] });
      expect(verified.ok).toBe(true);
      expect(verified.results.every((item) => item.ok)).toBe(true);
      expect(verified.verifiedBy.join(" ")).toContain("tool_evidence:");
      expect(verified.verifiedBy.join(" ")).toContain("file:src/feature.ts");
      expect(verified.verifiedBy.join(" ")).toContain("file_content:src/feature.ts");
      expect(verified.verifiedBy.join(" ")).toContain("git_commit:");
      expect(verified.verifiedBy.join(" ")).toContain("manual:manual1");

      const done = recordPlanResult(store, project.id, plan.id, step.id, {
        sessionID: "ses_accept",
        status: "completed",
        summary: "feature pronta",
        tests: { command: "bun test", passed: true },
        manualConfirmations: ["manual1"],
      });
      expect(done?.plan.status).toBe("concluido");
      const result = done?.plan.steps[0]?.result as { criteria?: unknown[]; verifiedBy?: string[] } | null;
      expect(result?.criteria).toHaveLength(5);
      expect(result?.verifiedBy?.length).toBeGreaterThanOrEqual(4);
      expect(getPlan(store, project.id, plan.id)?.steps[0]?.status).toBe("concluida");

      // Failure path: missing file criterion blocks and reports missing id; traversal path is rejected.
      const plan2 = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_accept",
        title: "Falha de critério",
        goal: "Validar rejeição",
        steps: [
          {
            title: "Etapa com arquivo ausente",
            doneWhen: [
              { id: "missing_file", kind: "file_exists", description: "arquivo ausente", path: "src/missing.ts" },
              { id: "escape", kind: "file_exists", description: "path traversal", path: "../../etc/passwd" },
            ],
          },
        ],
      });
      const step2 = plan2.steps[0]!;
      updatePlanStep(store, project.id, plan2.id, step2.id, { status: "fazendo" });
      const check2 = verifyStepAcceptance(store, project.id, step2.id);
      expect(check2.ok).toBe(false);
      expect(check2.missing).toEqual(["missing_file", "escape"]);
      expect(check2.results.find((item) => item.id === "escape")?.error).toBe("caminho_invalido");
      expect(() =>
        recordPlanResult(store, project.id, plan2.id, step2.id, {
          sessionID: "ses_accept",
          status: "completed",
          evidence: "tentei",
        }),
      ).toThrow("criterios_de_aceite_nao_atendidos:missing_file,escape");
      // Status did not advance to concluded.
      const after = getPlan(store, project.id, plan2.id)!;
      expect(after.steps[0]?.status).not.toBe("concluida");
      void nextPlanStep(store, project.id, plan2.id);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
