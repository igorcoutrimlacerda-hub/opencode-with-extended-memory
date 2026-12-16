import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { agentContext, buildAdaptiveContext, buildSpecializationContext } from "../src/agents.ts";
import {
  demoteSpecialization,
  listSpecializations,
  promoteSpecialization,
  scanSpecializations,
  specializationCandidates,
} from "../src/core/specializations.ts";
import { now } from "../src/util.ts";

function insertNote(
  store: Store,
  projectID: string,
  input: {
    id: string;
    type: string;
    statement: string;
    roles?: string[];
    scope?: string;
    status?: string;
    confirmations?: number;
    timesSeen?: number;
  },
): void {
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot,
                       confirmations, times_seen, importance, valid, source, authority, validation, agent_roles, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'usuario', NULL, ?, ?, 0.6, 1, 'teste', 'usuario', 'suportada', ?, ?, ?)`,
    [
      input.id,
      projectID,
      input.scope ?? "projeto",
      input.type,
      input.statement,
      input.status ?? "confirmada",
      input.statement,
      input.confirmations ?? 0,
      input.timesSeen ?? 1,
      JSON.stringify(input.roles ?? []),
      ts,
      ts,
    ],
  );
}

describe("CAAA Fase 3 — 4 camadas (canônica, especialização, projeto, foco)", () => {
  test("separa especialização cross-project da memória do projeto", () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      const projectA = ensureProject(store, { id: "prj_a", directory: "/tmp/prj_a" });
      const projectB = ensureProject(store, { id: "prj_b", directory: "/tmp/prj_b" });
      insertNote(store, projectA.id, {
        id: "n_cmd",
        type: "comando",
        statement: "Rodar bun test antes de concluir a etapa",
        roles: ["builder"],
        confirmations: 1,
        timesSeen: 2,
      });
      insertNote(store, projectB.id, {
        id: "n_b",
        type: "decisao",
        statement: "Projeto B usa fila local",
        roles: ["planner"],
      });

      // Before promotion the note only exists in its own project.
      expect(buildSpecializationContext(store, "builder")).not.toContain("Rodar bun test");
      expect(buildAdaptiveContext(store, projectA.id, "builder")).toContain("Rodar bun test");
      expect(buildAdaptiveContext(store, projectB.id, "builder")).not.toContain("Rodar bun test");

      const promoted = promoteSpecialization(store, {
        projectID: projectA.id,
        noteID: "n_cmd",
        role: "builder",
        scope: "agente",
        reason: "validado em várias sessões",
      });
      expect(promoted.ok).toBe(true);
      if (promoted.ok) {
        expect(promoted.specializations).toHaveLength(1);
        expect(promoted.specializations[0]).toMatchObject({
          noteID: "n_cmd",
          role: "builder",
          scope: "agente",
          reason: "validado em várias sessões",
        });
        expect(promoted.specializations[0]!.originProjectIDs).toContain(projectA.id);
      }

      // Specialization is visible cross-project only to the promoted role.
      expect(buildSpecializationContext(store, "builder")).toContain("Rodar bun test");
      expect(buildSpecializationContext(store, "planner")).not.toContain("Rodar bun test");
      // The note remains part of its origin project memory.
      expect(buildAdaptiveContext(store, projectA.id, "builder")).toContain("Rodar bun test");
      expect(buildAdaptiveContext(store, projectB.id, "builder")).not.toContain("Rodar bun test");

      const ctx = agentContext(store, config, {
        projectID: projectB.id,
        sessionID: "ses_b",
        agent: "builder",
        query: "implementar",
      });
      expect(ctx.specialization).toContain("Rodar bun test");
      expect(ctx.adaptive).not.toContain("Rodar bun test");
      expect(ctx.specializationTokens).toBeGreaterThan(0);
      const state = store.get<{ specialization_text: string }>(
        "SELECT specialization_text FROM agent_states WHERE project_id = ? AND session_id = ? AND role = ?",
        [projectB.id, "ses_b", "builder"],
      );
      expect(state?.specialization_text).toContain("Rodar bun test");

      const listed = listSpecializations(store, { role: "builder" });
      expect(listed.map((item) => item.noteID)).toEqual(["n_cmd"]);
      const events = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.specialization.promoted'",
        [projectA.id],
      );
      expect(events?.n).toBe(1);
    } finally {
      store.close();
    }
  });

  test("exige validação para nota não confirmada e para promoção global, e permite rebaixar", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_val", directory: "/tmp/prj_val" });
      insertNote(store, project.id, {
        id: "n_hyp",
        type: "licao",
        statement: "Hipótese sobre deploy",
        roles: ["planner"],
        status: "hipotese",
      });
      const blocked = promoteSpecialization(store, { projectID: project.id, noteID: "n_hyp", role: "planner" });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error).toBe("nota_nao_confirmada");
      const forced = promoteSpecialization(store, {
        projectID: project.id,
        noteID: "n_hyp",
        role: "planner",
        confirm: true,
      });
      expect(forced.ok).toBe(true);

      insertNote(store, project.id, {
        id: "n_glob",
        type: "decisao",
        statement: "Sempre validar evidências antes de concluir",
        roles: ["software-engineer", "planner"],
      });
      const globalBlocked = promoteSpecialization(store, {
        projectID: project.id,
        noteID: "n_glob",
        scope: "global",
      });
      expect(globalBlocked.ok).toBe(false);
      if (!globalBlocked.ok) expect(globalBlocked.error).toBe("global_exige_confirmacao_ou_dois_projetos");

      const global = promoteSpecialization(store, {
        projectID: project.id,
        noteID: "n_glob",
        scope: "global",
        reason: "regra geral aprovada pelo usuário",
        confirm: true,
      });
      expect(global.ok).toBe(true);
      if (global.ok) {
        expect(global.specializations).toHaveLength(1);
        expect(global.specializations[0]!.role).toBe("global");
        expect(global.specializations[0]!.scope).toBe("global");
      }
      expect(buildSpecializationContext(store, "builder")).toContain("Sempre validar evidências");
      expect(buildSpecializationContext(store, "software-engineer")).toContain("Sempre validar evidências");

      const demoted = demoteSpecialization(store, { projectID: project.id, noteID: "n_glob" });
      expect(demoted.ok).toBe(true);
      if (demoted.ok) expect(demoted.removed).toBe(1);
      expect(buildSpecializationContext(store, "builder")).not.toContain("Sempre validar evidências");
      // The note itself is preserved in the project layer.
      expect(buildAdaptiveContext(store, project.id, "software-engineer")).toContain("Sempre validar evidências");
    } finally {
      store.close();
    }
  });

  test("candidatos e scan registram evidência sem autopromover", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_scan", directory: "/tmp/prj_scan" });
      insertNote(store, project.id, {
        id: "n_elig",
        type: "comando",
        statement: "Rodar typecheck antes do teste",
        roles: ["builder"],
        confirmations: 1,
        timesSeen: 2,
      });
      insertNote(store, project.id, {
        id: "n_new",
        type: "fato",
        statement: "Fato recém-confirmado",
        roles: ["builder"],
      });

      const result = specializationCandidates(store, { projectID: project.id, role: "builder" });
      expect("candidates" in result).toBe(true);
      if ("candidates" in result) {
        const eligible = result.candidates.find((item) => item.note.id === "n_elig");
        const fresh = result.candidates.find((item) => item.note.id === "n_new");
        expect(eligible?.eligible).toBe(true);
        expect(fresh?.eligible).toBe(false);
      }

      const promoted = promoteSpecialization(store, {
        projectID: project.id,
        noteID: "n_elig",
        role: "builder",
      });
      expect(promoted.ok).toBe(true);
      const after = specializationCandidates(store, { projectID: project.id, role: "builder" });
      if ("candidates" in after) {
        expect(after.candidates.some((item) => item.note.id === "n_elig")).toBe(false);
      }

      insertNote(store, project.id, {
        id: "n_elig2",
        type: "comando",
        statement: "Verificar logs após deploy",
        roles: ["builder"],
        confirmations: 1,
        timesSeen: 3,
      });
      const scan = scanSpecializations(store, project.id);
      expect(scan.recorded).toBe(true);
      expect(scan.eligible).toBeGreaterThanOrEqual(1);
      // Scan only records candidates; it never promotes automatically.
      const specs = store.all<{ note_id: string }>("SELECT note_id FROM agent_specializations WHERE note_id = 'n_elig2'");
      expect(specs).toHaveLength(0);
      const events = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND kind = 'agent.specialization.candidates'",
        [project.id],
      );
      expect(events?.n).toBe(1);
    } finally {
      store.close();
    }
  });
});
