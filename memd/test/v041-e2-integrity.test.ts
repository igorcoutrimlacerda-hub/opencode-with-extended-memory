import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan, recordPlanResult, restorePlanSnapshot, getPlan, type PlanResultInput } from "../src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep } from "../src/core/orchestration.ts";
import { endTurn, startTurn } from "../src/core/turn.ts";
import { restoreFromLedger, syncFromGit } from "../src/ledger.ts";

function count(store: Store, sql: string, params: string[] = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

function dbSnapshot(store: Store): Record<string, unknown> {
  return {
    plans: store.all("SELECT id, project_id, status, current_step_id, updated_at FROM plans ORDER BY id"),
    steps: store.all("SELECT id, status, result_json, updated_at FROM plan_steps ORDER BY id"),
    runs: store.all("SELECT plan_id, state, current_step_id, updated_at FROM plan_runs ORDER BY plan_id"),
    attempts: store.all("SELECT id, status, summary, result_json, finished_at FROM plan_step_attempts ORDER BY rowid"),
    ledger: store.all("SELECT id, kind, entity_id, payload, status FROM ledger_events ORDER BY rowid"),
    outcomes: store.all("SELECT id, plan_id, step_id, outcome, dedupe_key FROM memory_outcomes ORDER BY rowid"),
    applications: store.all(
      "SELECT project_id, plan_id, step_id, idempotency_key, payload_hash, status FROM plan_result_applications ORDER BY rowid",
    ),
    jobs: store.all("SELECT id, kind, project_id, payload, state FROM jobs ORDER BY id"),
  };
}

function setupPlan(tmp: string, projectID: string) {
  const store = new Store(":memory:");
  const project = ensureProject(store, { id: projectID, directory: tmp });
  const plan = createPlan(store, {
    projectID: project.id,
    sessionID: "ses_e2",
    title: "Transações de resultado",
    goal: "Validar replay, conflito e rollback atômicos",
    steps: [
      { title: "Etapa 1", acceptance: "teste passa" },
      { title: "Etapa 2", acceptance: "teste passa" },
    ],
  });
  expect(acquirePlanLease(store, project.id, plan.id, "ses_e2").ok).toBe(true);
  expect(startPlanStep(store, project.id, plan.id, "ses_e2").ok).toBe(true);
  recordToolEvidence(store, {
    projectID: project.id,
    sessionID: "ses_builder",
    tool: "bash",
    status: "completed",
    input: { command: "bun test" },
    output: { output: "2 pass" },
  });
  const input: PlanResultInput = {
    sessionID: "ses_e2",
    status: "completed",
    summary: "etapa concluída",
    tests: { command: "bun test", passed: true },
  };
  return { store, project, plan, input };
}

describe("COR-01 — recordPlanResult atômico e idempotente", () => {
  test("duas chamadas com a mesma chave geram 1 aplicação, 1 evento e nenhuma duplicação", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e2-replay-"));
    const { store, project, plan, input } = setupPlan(tmp, "prj_e2_replay");
    try {
      const step = plan.steps[0]!;
      const first = recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_e2_1" });
      expect(first?.plan.steps[0]?.status).toBe("concluida");
      expect(first?.idempotent).toBeUndefined();
      const afterFirst = dbSnapshot(store);

      const replay = recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_e2_1" });
      expect(replay?.idempotent).toBe(true);
      expect(dbSnapshot(store)).toEqual(afterFirst);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM plan_result_applications WHERE plan_id = ? AND step_id = ? AND idempotency_key = ?", [
          plan.id,
          step.id,
          "res_e2_1",
        ]),
      ).toBe(1);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM ledger_events WHERE kind = 'plan.step.result' AND entity_id = ? AND payload LIKE ?", [
          plan.id,
          `%"${step.id}"%`,
        ]),
      ).toBe(1);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("payload divergente na mesma chave lança resultado_conflitante sem mutar estado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e2-conflict-"));
    const { store, project, plan, input } = setupPlan(tmp, "prj_e2_conflict");
    try {
      const step = plan.steps[0]!;
      recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_e2_conflict" });
      const before = dbSnapshot(store);
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step.id, {
          ...input,
          summary: "payload divergente",
          idempotencyKey: "res_e2_conflict",
        }),
      ).toThrow("resultado_conflitante");
      expect(dbSnapshot(store)).toEqual(before);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("falha no meio da transação faz rollback completo do estado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e2-rollback-"));
    const { store, project, plan, input } = setupPlan(tmp, "prj_e2_rollback");
    try {
      const step = plan.steps[0]!;
      store.db.exec(
        "CREATE TRIGGER falha_insert_resultado BEFORE INSERT ON plan_result_applications BEGIN SELECT RAISE(ABORT, 'falha_forcada_e2'); END;",
      );
      const before = dbSnapshot(store);
      expect(() =>
        recordPlanResult(store, project.id, plan.id, step.id, { ...input, idempotencyKey: "res_e2_fail" }),
      ).toThrow("falha_forcada_e2");
      expect(dbSnapshot(store)).toEqual(before);
      expect(store.get<{ status: string }>("SELECT status FROM plan_steps WHERE id = ?", [step.id])?.status).not.toBe("concluida");
      expect(count(store, "SELECT COUNT(*) AS n FROM plan_result_applications")).toBe(0);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("DB legado com duplicatas em plan_result_applications ainda abre sem falhar", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e2-legacy-"));
    const dbPath = join(tmp, "legacy.db");
    try {
      const raw = new Database(dbPath, { create: true });
      raw.exec(`
        CREATE TABLE plan_result_applications (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          plan_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          summary_hash TEXT NOT NULL,
          attempt_id TEXT,
          session_id TEXT,
          result_json TEXT NOT NULL DEFAULT '{}',
          response_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL
        );
      `);
      const insert = raw.query(
        "INSERT INTO plan_result_applications(id, project_id, plan_id, step_id, idempotency_key, payload_hash, status, summary_hash, created_at) VALUES(?, 'p', 'pl', 's', 'k', 'h1', 'completed', 'x', 1)",
      );
      insert.run("dup1");
      insert.run("dup2");
      raw.close();

      const store = new Store(dbPath);
      try {
        expect(count(store, "SELECT COUNT(*) AS n FROM plan_result_applications WHERE idempotency_key = 'k'")).toBe(2);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("COR-05 — endTurn não muta slot em replay e respeita dono", () => {
  function setupTurn(projectID = "prj_e2_turn", sessionID = "ses_e2_turn") {
    const store = new Store(":memory:");
    const config = defaultConfig();
    config.embeddings.mode = "off";
    config.map.enabled = false;
    config.snapshot.enabled = false;
    const directory = `/tmp/${projectID}`;
    const project = ensureProject(store, { id: projectID, directory });
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    return { store, config, project, directory, sessionID };
  }

  test("replay com mesmo endHash não altera ts/branch/commit_sha/updated_at nem reindexa", () => {
    const { store, config } = setupTurn();
    try {
      const T0 = 1_700_000_000_000;
      const started = startTurn(store, config, {
        project: { id: "prj_e2_turn", directory: "/tmp/prj_e2_turn" },
        sessionID: "ses_e2_turn",
        text: "turno idempotente",
        ts: T0,
      });
      const baseInput = {
        project: { id: "prj_e2_turn", directory: "/tmp/prj_e2_turn" },
        sessionID: "ses_e2_turn",
        slotID: started.slotID,
        userText: "turno idempotente",
        assistantText: "resposta",
        tools: [{ name: "bash", input: { command: "bun test" }, status: "completed" as const }],
        ts: T0 + 10,
        branch: "main",
        commit: "abc111",
      };
      const first = endTurn(store, config, baseInput);
      expect(first.idempotent).toBe(false);
      const slotAfterFirst = store.get<{
        ts: number;
        branch: string;
        commit_sha: string;
        updated_at: number;
        end_hash: string | null;
      }>("SELECT ts, branch, commit_sha, updated_at, end_hash FROM slots WHERE id = ?", [started.slotID]);
      expect(slotAfterFirst?.end_hash).toBeTruthy();
      expect(count(store, "SELECT COUNT(*) AS n FROM slots_fts WHERE slot_id = ?", [started.slotID])).toBe(1);

      // Mesmo payload lógico, mas ts/branch/commit diferentes: replay não pode alterar o slot.
      const replay = endTurn(store, config, {
        ...baseInput,
        ts: T0 + 999,
        branch: "outra-branch",
        commit: "def999",
      });
      expect(replay).toEqual({ slotID: started.slotID, queued: false, reused: true, idempotent: true });
      const slotAfterReplay = store.get<{
        ts: number;
        branch: string;
        commit_sha: string;
        updated_at: number;
        end_hash: string | null;
      }>("SELECT ts, branch, commit_sha, updated_at, end_hash FROM slots WHERE id = ?", [started.slotID]);
      expect(slotAfterReplay).toEqual(slotAfterFirst);
    } finally {
      store.close();
    }
  });

  test("slot de outro projeto ou sessão não é sobrescrito", () => {
    const { store, config } = setupTurn("prj_e2_owner", "ses_e2_owner");
    try {
      const T0 = 1_700_000_000_000;
      const ownerProject = "prj_e2_owner";
      const ownerSession = "ses_e2_owner";
      const otherProject = "prj_e2_other";
      const otherSession = "ses_e2_other";
      ensureProject(store, { id: otherProject, directory: `/tmp/${otherProject}` });
      ensureSession(store, { sessionID: otherSession, projectID: otherProject, directory: `/tmp/${otherProject}` });
      const slotID = "slot_shared_e2";
      store.run(
        `INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
        [slotID, ownerProject, ownerSession, T0, "texto original do dono", T0],
      );

      // Outro projeto tentando usar o mesmo slotID.
      const foreignProject = endTurn(store, config, {
        project: { id: otherProject, directory: `/tmp/${otherProject}` },
        sessionID: otherSession,
        slotID,
        userText: "tentativa de sequestro",
        assistantText: "resposta",
        ts: T0 + 50,
        branch: "evil",
        commit: "bad999",
      });
      expect(foreignProject.queued).toBe(false);
      let slot = store.get<{
        project_id: string;
        session_id: string;
        user_text: string;
        branch: string;
        commit_sha: string;
      }>("SELECT project_id, session_id, user_text, branch, commit_sha FROM slots WHERE id = ?", [slotID]);
      expect(slot?.project_id).toBe(ownerProject);
      expect(slot?.session_id).toBe(ownerSession);
      expect(slot?.user_text).toBe("texto original do dono");
      expect(slot?.branch).toBe("");
      expect(slot?.commit_sha).toBe("");

      // Mesmo projeto, outra sessão: também não sobrescreve.
      ensureSession(store, { sessionID: "ses_e2_other_same_project", projectID: ownerProject, directory: `/tmp/${ownerProject}` });
      const foreignSession = endTurn(store, config, {
        project: { id: ownerProject, directory: `/tmp/${ownerProject}` },
        sessionID: "ses_e2_other_same_project",
        slotID,
        userText: "outra sessão no mesmo projeto",
        assistantText: "resposta",
        ts: T0 + 60,
        branch: "other",
        commit: "bad888",
      });
      expect(foreignSession.queued).toBe(false);
      slot = store.get<{
        project_id: string;
        session_id: string;
        user_text: string;
        branch: string;
        commit_sha: string;
      }>("SELECT project_id, session_id, user_text, branch, commit_sha FROM slots WHERE id = ?", [slotID]);
      expect(slot?.project_id).toBe(ownerProject);
      expect(slot?.session_id).toBe(ownerSession);
      expect(slot?.user_text).toBe("texto original do dono");
      expect(slot?.branch).toBe("");
    } finally {
      store.close();
    }
  });
});

describe("COR-09 — validação de dono/entityID em restorePlanSnapshot e ledger", () => {
  function makeSnapshot(planID: string, title: string) {
    return {
      planId: planID,
      title,
      goal: "objetivo restaurado",
      status: "ativo",
      steps: [{ id: "step_restored", title: "Etapa restaurada", status: "pendente" }],
    };
  }

  test("restorePlanSnapshot rejeita planId divergente e plano de outro projeto sem alterar dono", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e2-restore-"));
    const store = new Store(":memory:");
    try {
      const projectA = ensureProject(store, { id: "prj_e2_restore_a", directory: tmp });
      const projectB = ensureProject(store, { id: "prj_e2_restore_b", directory: tmp });
      const planA = createPlan(store, {
        projectID: projectA.id,
        sessionID: "ses_a",
        title: "Plano original A",
        goal: "g",
        steps: [{ title: "Etapa A" }],
      });

      // Cross-project: mesmo planId, projectID diferente.
      const hacked = restorePlanSnapshot(store, projectB.id, makeSnapshot(planA.id, "Sequestrado"));
      expect(hacked).toBeUndefined();
      expect(getPlan(store, projectA.id, planA.id)?.title).toBe("Plano original A");
      expect(getPlan(store, projectB.id, planA.id)).toBeUndefined();

      // expectedPlanID divergente.
      const divergent = restorePlanSnapshot(store, projectA.id, makeSnapshot(planA.id, "Outro"), "plan_diferente");
      expect(divergent).toBeUndefined();
      expect(getPlan(store, projectA.id, planA.id)?.title).toBe("Plano original A");

      // Sem dono existente e com expectedPlanID correto continua restaurando normalmente.
      const restored = restorePlanSnapshot(
        store,
        projectB.id,
        makeSnapshot("plan_novo_e2", "Plano novo"),
        "plan_novo_e2",
      );
      expect(restored?.title).toBe("Plano novo");
      expect(restored?.projectID).toBe(projectB.id);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("restoreFromLedger e syncFromGit rejeitam entityID divergente e cross-project", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e2-ledger-"));
    const store = new Store(":memory:");
    try {
      const repoDir = join(tmp, "repos");
      const config = defaultConfig();
      config.git.enabled = true;
      config.git.repoDir = repoDir;
      config.git.syncFromGit = true;

      const projectA = ensureProject(store, { id: "prj_e2_ledger_a", directory: tmp });
      const projectB = ensureProject(store, { id: "prj_e2_ledger_b", directory: tmp });
      const planA = createPlan(store, {
        projectID: projectA.id,
        sessionID: "ses_a",
        title: "Original do projeto A",
        goal: "g",
        steps: [{ title: "Etapa A" }],
      });

      const writePlanRepo = (projectID: string, entityID: string, snapshot: Record<string, unknown>): string => {
        const dir = join(repoDir, projectID);
        mkdirSync(join(dir, "plans", entityID), { recursive: true });
        writeFileSync(join(dir, "plans", entityID, "steps.json"), `${JSON.stringify(snapshot)}\n`);
        if (!execFileSyncSafe(dir, ["rev-parse", "--git-dir"])) {
          execFileSync("git", ["init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        }
        execFileSync("git", ["-C", dir, "add", "."], { stdio: ["ignore", "pipe", "pipe"] });
        execFileSync(
          "git",
          ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "snapshot"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      };

      // Cross-project: repo do projeto B contém snapshot de plano que pertence ao projeto A.
      const shaCross = writePlanRepo(projectB.id, planA.id, makeSnapshot(planA.id, "Sequestrado via ledger"));
      const cross = restoreFromLedger(store, config, {
        projectID: projectB.id,
        commitSha: shaCross,
        entityType: "plan",
        entityID: planA.id,
      });
      expect(cross.restored).toBe(false);
      expect(cross.reason).toBe("plano_de_outro_projeto");
      expect(getPlan(store, projectA.id, planA.id)?.title).toBe("Original do projeto A");
      expect(getPlan(store, projectB.id, planA.id)).toBeUndefined();

      // planId divergente do entityID no snapshot.
      const shaDiv = writePlanRepo(projectB.id, "plan_e2_div", makeSnapshot("plan_outro", "Divergente"));
      const div = restoreFromLedger(store, config, {
        projectID: projectB.id,
        commitSha: shaDiv,
        entityType: "plan",
        entityID: "plan_e2_div",
      });
      expect(div.restored).toBe(false);
      expect(div.reason).toBe("plan_id_divergente");
      expect(getPlan(store, projectB.id, "plan_e2_div")).toBeUndefined();

      // syncFromGit: arquivo cross-project é rejeitado com erro registrado e sem alterar plano A.
      const shaSyncCross = writePlanRepo(projectB.id, planA.id, makeSnapshot(planA.id, "Sync sequestro"));
      expect(shaSyncCross).toBeTruthy();
      const syncedCross = syncFromGit(store, config, projectB.id);
      expect(syncedCross.plans).toBe(0);
      expect(syncedCross.errors.length).toBeGreaterThan(0);
      expect(syncedCross.errors.some((item) => item.includes("plano_de_outro_projeto"))).toBe(true);
      expect(getPlan(store, projectA.id, planA.id)?.title).toBe("Original do projeto A");

      // syncFromGit: planId divergente do diretório é rejeitado.
      writePlanRepo(projectB.id, "plan_e2_sync_div", makeSnapshot("plan_inesperado", "Sync divergente"));
      const syncedDiv = syncFromGit(store, config, projectB.id);
      expect(syncedDiv.plans).toBe(0);
      expect(syncedDiv.errors.some((item) => item.includes("plan_id_invalido"))).toBe(true);
      expect(getPlan(store, projectB.id, "plan_e2_sync_div")).toBeUndefined();
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function execFileSyncSafe(dir: string, args: string[]): boolean {
  try {
    execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
}
