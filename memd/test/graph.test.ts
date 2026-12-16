import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { refreshProjectMap } from "../src/maps.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { createPlan, updatePlanStep } from "../src/core/plans.ts";
import { graphStats, rebuildProjectGraph } from "../src/graph.ts";
import { retrieveMultiRag } from "../src/rag/orchestrator.ts";
import { buildDynamicBlock } from "../src/core/inject.ts";
import { now, randomId } from "../src/util.ts";

describe("Graph RAG (Fase C)", () => {
  test("materializa grafo de módulos/arquivos/símbolos/notas/planos e expande relações", () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-graph-"));
    const store = new Store(":memory:");
    const config = defaultConfig();
    try {
      mkdirSync(join(dir, "src/auth"), { recursive: true });
      writeFileSync(join(dir, "src/auth/a.ts"), 'import { helper } from "./b";\nexport function login() { return helper(); }\n');
      writeFileSync(join(dir, "src/auth/b.ts"), "export function helper() { return 'ok'; }\n");
      const project = ensureProject(store, { id: "prj_graph", directory: dir });
      refreshProjectMap(store, config, project.id);
      const ts = now();
      const slotID = randomId("slot");
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", ["ses_g", project.id, dir, ts]);
      store.run("INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)", [
        slotID, project.id, "ses_g", ts, "Decidimos manter login no módulo de autenticação.", ts,
      ]);
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const note = saveVerifiedNote(
        store,
        project,
        slot,
        { statement: "Decidimos manter login no módulo de autenticação.", type: "decisao", evidence: "Decidimos manter login no módulo de autenticação.", files: ["src/auth/a.ts"] },
        { source: "test" },
        { mode: "off", dim: 512 },
      ).note!;
      const plan = createPlan(store, {
        projectID: project.id,
        title: "Alterar login",
        goal: "Alterar fluxo de login",
        steps: [{ title: "Editar autenticação", modulePaths: ["src/auth"], files: ["src/auth/a.ts"], noteIDs: [note.id] }],
      });
      updatePlanStep(store, project.id, plan.id, plan.steps[0]!.id, { modulePaths: ["src/auth"], files: ["src/auth/a.ts"], noteIDs: [note.id] });

      const built = rebuildProjectGraph(store, config, project.id);
      expect(built.nodes).toBeGreaterThanOrEqual(5);
      expect(built.edges).toBeGreaterThanOrEqual(5);
      const stats = graphStats(store, project.id);
      expect(stats.byType.module).toBeGreaterThanOrEqual(1);
      expect(stats.byType.file).toBeGreaterThanOrEqual(2);
      expect(stats.byType.note).toBe(1);
      expect(stats.byType.plan).toBe(1);
      expect(stats.byType.step).toBe(1);

      const result = retrieveMultiRag(store, config, {
        projectID: project.id,
        projectDir: dir,
        query: "qual o impacto de alterar src/auth quem depende de login?",
        head: "",
        hybrid: false,
      });
      expect(result.routed).toContain("graph");
      expect(result.selected.some((item) => item.channel === "graph")).toBe(true);
      expect(result.selected.some((item) => item.channel === "graph" && /src\/auth|login/.test(item.text))).toBe(true);

      const session = store.get<import("../src/db.ts").SessionRow>("SELECT * FROM sessions WHERE id = ?", ["ses_g"])!;
      const dynamic = buildDynamicBlock(store, { project, session, slot, query: "impacto de alterar src/auth", head: "" }, config);
      expect(dynamic.text).toContain("Relações do projeto");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
