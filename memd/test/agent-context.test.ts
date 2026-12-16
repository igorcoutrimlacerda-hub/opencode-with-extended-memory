import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, setPlanCheckpoint, updatePlanStep } from "../src/core/plans.ts";
import { agentContext, buildAdaptiveContext, inferFocus, normalizeAgentRole } from "../src/agents.ts";
import { now } from "../src/util.ts";

function insertNote(
  store: Store,
  projectID: string,
  input: { id: string; type: string; statement: string; roles?: string[]; status?: string; validUntil?: number | null },
): void {
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot,
                       importance, valid, source, authority, validation, agent_roles, valid_until, created_at, updated_at)
     VALUES(?, ?, 'projeto', ?, ?, ?, ?, 'usuario', NULL, 0.6, 1, 'teste', 'usuario', 'suportada', ?, ?, ?, ?)`,
    [
      input.id,
      projectID,
      input.type,
      input.statement,
      input.status ?? "confirmada",
      input.statement,
      JSON.stringify(input.roles ?? []),
      input.validUntil ?? null,
      ts,
      ts,
    ],
  );
}

describe("CAAA — camadas canônica, adaptativa e dinâmica", () => {
  test("normaliza papéis e filtra memória adaptativa por agente (com fallback por tipo)", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_caaa", directory: "/tmp/prj_caaa" });
      insertNote(store, project.id, { id: "n_build", type: "comando", statement: "Rodar bun test antes de concluir", roles: ["builder"] });
      insertNote(store, project.id, { id: "n_plan", type: "decisao", statement: "Planner não edita arquivos", roles: ["planner"] });
      insertNote(store, project.id, { id: "n_legacy", type: "decisao", statement: "Decisão antiga sem papéis", roles: [] });
      insertNote(store, project.id, { id: "n_exp", type: "comando", statement: "Comando expirado", roles: ["builder"], validUntil: now() - 1000 });
      insertNote(store, project.id, { id: "n_hyp", type: "comando", statement: "Hipótese não confirmada", roles: ["builder"], status: "hipotese" });

      expect(normalizeAgentRole("plan")).toBe("planner");
      expect(normalizeAgentRole("build")).toBe("builder");
      expect(normalizeAgentRole(undefined)).toBe("software-engineer");

      const builder = buildAdaptiveContext(store, project.id, "builder");
      expect(builder).toContain("Rodar bun test antes de concluir");
      expect(builder).not.toContain("Planner não edita arquivos");
      expect(builder).not.toContain("Decisão antiga sem papéis");
      expect(builder).not.toContain("Comando expirado");
      expect(builder).not.toContain("Hipótese não confirmada");

      const planner = buildAdaptiveContext(store, project.id, "planner");
      expect(planner).toContain("Planner não edita arquivos");
      expect(planner).toContain("Decisão antiga sem papéis");
      expect(planner).not.toContain("Rodar bun test antes de concluir");

      const se = buildAdaptiveContext(store, project.id, "software-engineer");
      expect(se).toContain("Decisão antiga sem papéis");
      expect(se).not.toContain("Rodar bun test antes de concluir");
    } finally {
      store.close();
    }
  });

  test("monta foco dinâmico do plano, persiste estado e audita versão canônica", () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      const project = ensureProject(store, { id: "prj_caaa_dyn", directory: "/tmp/prj_caaa_dyn" });
      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_caaa",
        title: "Corrigir autenticação",
        goal: "Corrigir erro de autenticação",
        steps: [
          { title: "Investigar erro de login", acceptance: "causa raiz identificada" },
          { title: "Implementar correção", acceptance: "testes passando" },
        ],
      });
      const step = plan.steps[0]!;
      updatePlanStep(store, project.id, plan.id, step.id, {
        status: "fazendo",
        files: ["memd/src/auth.ts"],
        modulePaths: ["memd/src"],
      });
      setPlanCheckpoint(store, project.id, plan.id, "Erro reproduzido localmente.", step.id);

      const first = agentContext(store, config, {
        projectID: project.id,
        sessionID: "ses_caaa",
        agent: "builder",
        query: "corrigir erro de autenticação",
      });
      expect(first.agent).toBe("builder");
      expect(first.dynamic.focus).toBe("debugging");
      expect(first.dynamic.canonicalVersion).not.toBe("unknown");
      expect(first.dynamic.text).toContain("Corrigir autenticação");
      expect(first.dynamic.text).toContain("Investigar erro de login");
      expect(first.dynamic.text).toContain("Erro reproduzido localmente.");
      expect(first.dynamic.state.planID).toBe(plan.id);
      expect(first.dynamic.state.stepID).toBe(step.id);
      expect(first.dynamic.state.modulePaths).toEqual(["memd/src"]);
      expect(first.dynamic.state.files).toEqual(["memd/src/auth.ts"]);
      expect(first.adaptiveTokens).toBeLessThanOrEqual(config.agents.adaptiveTokens + 20);

      const state = store.get<{ adaptive_text: string; dynamic_json: string; canonical_version: string }>(
        "SELECT * FROM agent_states WHERE project_id = ? AND session_id = ? AND role = ?",
        [project.id, "ses_caaa", "builder"],
      );
      expect(state).toBeDefined();
      expect(state!.canonical_version).toBe(first.dynamic.canonicalVersion);
      expect(JSON.parse(state!.dynamic_json).focus).toBe("debugging");

      const versions = store.all<{ role: string; version: string }>(
        "SELECT role, version FROM agent_canonical_versions WHERE project_id = ?",
        [project.id],
      );
      expect(versions).toEqual([{ role: "builder", version: first.dynamic.canonicalVersion }]);
      const events = () =>
        store.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND kind = 'agent.canonical.version'",
          [project.id],
        )?.n ?? 0;
      expect(events()).toBe(1);

      // Second call with the same canonical version does not duplicate the audit event.
      agentContext(store, config, { projectID: project.id, sessionID: "ses_caaa", agent: "build", query: "testes" });
      expect(events()).toBe(1);

      const planner = agentContext(store, config, {
        projectID: project.id,
        sessionID: "ses_plan",
        agent: "planner",
        query: "planejar arquitetura",
      });
      expect(planner.agent).toBe("planner");
      expect(inferFocus("planner", "planejar arquitetura")).toBe("planning");
      expect(inferFocus("planner", "revisar seguranca e permissoes")).toBe("security");
      expect(planner.dynamic.focus).toBe("debugging");
      const roles = store.all<{ role: string }>(
        "SELECT role FROM agent_canonical_versions WHERE project_id = ? ORDER BY role",
        [project.id],
      );
      expect(roles.map((row) => row.role)).toEqual(["builder", "planner"]);
    } finally {
      store.close();
    }
  });
});
