import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, getPlan, renderPlanJson, renderPlanMarkdown, updatePlanStep, setPlanCheckpoint } from "../src/core/plans.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { buildDynamicBlock } from "../src/core/inject.ts";
import { flushProjectLedger } from "../src/ledger.ts";
import { now, randomId } from "../src/util.ts";

describe("plano versionado e repositório git de memória por projeto", () => {
  test("cria plano com etapas/ponteiros, salva checkpoint e espelha em plan.md + steps.json no git", () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-ledger-"));
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.git.repoDir = join(home, "repos");
      const project = ensureProject(store, { id: "prj_ledger", directory: home });
      const slotID = randomId("slot");
      const ts = now();
      store.run(
        "INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)",
        ["ses_ledger", project.id, project.directory, ts],
      );
      store.run(
        "INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)",
        [slotID, project.id, "ses_ledger", ts, "Decidimos usar plano versionado e git local.", ts],
      );
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const saved = saveVerifiedNote(
        store,
        project,
        slot,
        { statement: "Decidimos usar plano versionado e git local.", type: "decisao", evidence: "Decidimos usar plano versionado e git local." },
        { source: "test" },
        { mode: "off", dim: 512 },
      );
      const noteID = saved.note!.id;

      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_ledger",
        title: "Implementar ledger git",
        goal: "Versionar decisões e plano no git local por projeto",
        scope: "Repositório separado em ~/.memd/repos",
        acceptance: "commits criados, plano.md e steps.json presentes",
        risks: ["não commitar segredos no repo do projeto"],
        steps: [
          { title: "Criar schema e eventos", acceptance: "tabelas e fila de eventos" },
          { title: "Espelhar plano no git", acceptance: "plan.md e steps.json versionados" },
        ],
      });
      expect(plan.steps.length).toBe(2);
      const [step1, step2] = plan.steps;
      const updated = updatePlanStep(store, project.id, plan.id, step2!.id, {
        status: "fazendo",
        noteIDs: [noteID],
        slotIDs: [slotID],
        files: ["memd/src/ledger.ts"],
        acceptance: "git log do repo mostra commit",
      })!;
      expect(updated.currentStepID).toBe(step2!.id);
      const checkpointed = setPlanCheckpoint(
        store,
        project.id,
        plan.id,
        "Schema e fila prontos; espelho git em andamento.",
        step2!.id,
      )!;
      expect(checkpointed.checkpoint).toContain("Schema e fila prontos");

      const md = renderPlanMarkdown(checkpointed);
      expect(md).toContain("## Objetivo");
      expect(md).toContain("## Critérios de aceite");
      expect(md).toContain("## Checkpoint atual");
      expect(md).toContain("## Etapas");
      expect(md).toContain("## Riscos e rollback");
      expect(md).toContain(noteID);
      const structured = renderPlanJson(checkpointed) as { steps: Array<{ pointers: { noteIds: string[]; files: string[] } }>; risks: string[] };
      expect(structured.risks.length).toBe(1);
      expect(structured.steps.some((step) => step.pointers.noteIds.includes(noteID) && step.pointers.files.includes("memd/src/ledger.ts"))).toBe(true);

      const result = flushProjectLedger(store, config, project.id);
      expect(result.committed).toBe(true);
      expect(result.sha).toBeTruthy();
      const repoDir = join(home, "repos", project.id);
      expect(existsSync(join(repoDir, ".git"))).toBe(true);
      expect(existsSync(join(repoDir, "plans", plan.id, "plan.md"))).toBe(true);
      expect(existsSync(join(repoDir, "plans", plan.id, "steps.json"))).toBe(true);
      expect(existsSync(join(repoDir, "notes", `${noteID}.json`))).toBe(true);
      const gitPlan = JSON.parse(readFileSync(join(repoDir, "plans", plan.id, "steps.json"), "utf8")) as { planId: string; risks: string[] };
      expect(gitPlan.planId).toBe(plan.id);
      expect(gitPlan.risks.length).toBe(1);
      const log = execFileSync("git", ["-C", repoDir, "log", "--oneline"], { encoding: "utf8" }).trim();
      expect(log.length).toBeGreaterThan(0);
      const persisted = getPlan(store, project.id, plan.id)!;
      expect(persisted.gitCommitSha).toBe(result.sha!);
      expect(persisted.gitPath).toBe(`plans/${plan.id}/plan.md`);
      const events = store.all<{ status: string; commit_sha: string | null }>("SELECT status, commit_sha FROM ledger_events WHERE project_id = ?", [project.id]);
      expect(events.length).toBeGreaterThanOrEqual(3);
      expect(events.every((event) => event.status === "commitado" && event.commit_sha === result.sha)).toBe(true);
      const commits = store.all<{ sha: string }>("SELECT sha FROM ledger_commits WHERE project_id = ?", [project.id]);
      expect(commits.length).toBe(1);

      const session = store.get<import("../src/db.ts").SessionRow>("SELECT * FROM sessions WHERE id = ?", ["ses_ledger"])!;
      const dynamic = buildDynamicBlock(store, { project, session, query: "teste", reflexNoteIDs: [noteID], head: "" }, config);
      expect(dynamic.text).toContain("Plano ativo");
      expect(dynamic.text).toContain("Implementar ledger git");
      expect(dynamic.text).toContain("Schema e fila prontos");
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
