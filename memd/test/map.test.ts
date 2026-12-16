import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { getModuleMap, getProjectMap, maybeScheduleMapRefresh, refreshProjectMap } from "../src/maps.ts";
import { flushProjectLedger, restoreFromLedger } from "../src/ledger.ts";
import { buildDynamicBlock } from "../src/core/inject.ts";
import { createPlan, getPlan, updatePlan, updatePlanStep } from "../src/core/plans.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { now, randomId } from "../src/util.ts";

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

describe("mapa automático do projeto com submapas por módulo", () => {
  test("gera mapa geral + submaps, dependências, comandos, injeção e espelho no git", () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-map-"));
    const projectDir = join(home, "projeto");
    const store = new Store(":memory:");
    try {
      write(projectDir, "package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
      write(
        projectDir,
        "src/a.ts",
        'import { beta } from "./b";\nimport fs from "node:fs";\nexport function alpha() { return beta(); }\nexport const value = 1;\n',
      );
      write(projectDir, "src/b.ts", "export function beta() { return 2; }\n");
      write(projectDir, "src/core/c.ts", 'import { alpha } from "../a";\nexport const core = alpha();\n');
      write(projectDir, "tests/a.test.ts", 'import { alpha } from "../src/a";\nconsole.log(alpha());\n');
      execFileSync("git", ["init", "-q"], { cwd: projectDir });
      execFileSync("git", ["-C", projectDir, "add", "."]);
      execFileSync("git", ["-C", projectDir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);

      const config = defaultConfig();
      config.git.repoDir = join(home, "repos");
      const project = ensureProject(store, { id: "prj_map", directory: projectDir });
      const map = refreshProjectMap(store, config, project.id);
      expect(map.summary).toContain("módulo(s)");
      expect(map.modules.map((mod) => mod.modulePath)).toContain("src");
      expect(map.modules.map((mod) => mod.modulePath)).toContain("src/core");
      expect(map.modules.map((mod) => mod.modulePath)).toContain("tests");
      const coreMod = map.modules.find((mod) => mod.modulePath === "src/core")!;
      expect(coreMod.imports).toContain("src");
      const testsMod = map.modules.find((mod) => mod.modulePath === "tests")!;
      expect(testsMod.imports).toContain("src");
      expect(map.edges.some((edge) => edge.from === "src/core" && edge.to === "src")).toBe(true);
      expect(map.commands.some((command) => command.includes("bun run test"))).toBe(true);
      expect(map.tests).toContain("tests/a.test.ts");

      const srcModule = getModuleMap(store, project.id, "src")!;
      expect(srcModule.symbols.map((symbol) => symbol.name)).toEqual(expect.arrayContaining(["alpha", "beta", "value"]));
      expect(srcModule.external).toContain("node:fs");
      expect(srcModule.commands.some((command) => command.includes("typecheck"))).toBe(true);
      expect(srcModule.tests).toEqual([]);
      expect(srcModule.dependents).toEqual(expect.arrayContaining(["src/core", "tests"]));

      const ts = now();
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [
        "ses_map",
        project.id,
        project.directory,
        ts,
      ]);
      const session = store.get<import("../src/db.ts").SessionRow>("SELECT * FROM sessions WHERE id = ?", ["ses_map"])!;
      const dynamic = buildDynamicBlock(store, { project, session, query: "alpha core", reflexNoteIDs: [], head: "" }, config);
      expect(dynamic.text).toContain("Mapa do projeto");
      expect(dynamic.text).toContain("src/core");

      const result = flushProjectLedger(store, config, project.id);
      expect(result.committed).toBe(true);
      const repoDir = join(home, "repos", project.id);
      expect(existsSync(join(repoDir, "maps/project.md"))).toBe(true);
      expect(existsSync(join(repoDir, "maps/project.json"))).toBe(true);
      expect(existsSync(join(repoDir, "maps/modules/src/map.md"))).toBe(true);
      expect(existsSync(join(repoDir, "maps/modules/src/core/map.json"))).toBe(true);
      const persisted = getProjectMap(store, project.id)!;
      expect(persisted.gitCommitSha).toBe(result.sha!);
      const log = execFileSync("git", ["-C", repoDir, "log", "--oneline"], { encoding: "utf8" }).trim();
      expect(log).toContain("map.updated");

      expect(maybeScheduleMapRefresh(store, config, project.id, true)).toBe(true);
      const job = store.get<{ kind: string }>("SELECT kind FROM jobs WHERE kind = 'map_refresh' LIMIT 1");
      expect(job?.kind).toBe("map_refresh");
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("refresh idempotente, ponteiros de plano para mapa/ledger e restauração pelo git", () => {
    const home = mkdtempSync(join(tmpdir(), "memoria-map-restore-"));
    const projectDir = join(home, "projeto");
    const store = new Store(":memory:");
    try {
      write(projectDir, "src/main.ts", "export function run() { return 1; }\n");
      const config = defaultConfig();
      config.git.repoDir = join(home, "repos");
      const project = ensureProject(store, { id: "prj_restore", directory: projectDir });
      const first = refreshProjectMap(store, config, project.id);
      const second = refreshProjectMap(store, config, project.id);
      expect(second.version).toBe(first.version);
      const forced = refreshProjectMap(store, config, project.id, true);
      expect(forced.version).toBe(first.version + 1);
      const module = getModuleMap(store, project.id, "src")!;
      expect(module.gitCommitSha).toBeNull();

      const ts = now();
      const slotID = randomId("slot");
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [
        "ses_restore",
        project.id,
        projectDir,
        ts,
      ]);
      store.run(
        "INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)",
        [slotID, project.id, "ses_restore", ts, "Decidimos manter o mapa automático.", ts],
      );
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const note = saveVerifiedNote(
        store,
        project,
        slot,
        { statement: "Decidimos manter o mapa automático.", type: "decisao", evidence: "Decidimos manter o mapa automático." },
        { source: "test" },
        { mode: "off", dim: 512 },
      ).note!;

      const plan = createPlan(store, {
        projectID: project.id,
        sessionID: "ses_restore",
        title: "Plano com ponteiros",
        goal: "Testar ponteiros mapa/ledger",
        steps: [{ title: "Etapa 1" }],
      });
      expect(plan.mapID).toBe(forced.id);
      expect(plan.mapFingerprint).toBe(forced.fingerprint);
      const withPointers = updatePlanStep(store, project.id, plan.id, plan.steps[0]!.id, {
        modulePaths: ["src"],
        ledgerEventIDs: ["evt_teste"],
        noteIDs: [note.id],
      })!;
      expect(withPointers.steps[0]!.modulePaths).toEqual(["src"]);
      expect(withPointers.steps[0]!.ledgerEventIDs).toEqual(["evt_teste"]);
      const dynamic = buildDynamicBlock(
        store,
        {
          project,
          session: store.get<import("../src/db.ts").SessionRow>("SELECT * FROM sessions WHERE id = ?", ["ses_restore"])!,
          query: "mapa",
          reflexNoteIDs: [note.id],
          head: "",
        },
        config,
      );
      expect(dynamic.text).toContain("Ponteiros da etapa");
      expect(dynamic.text).toContain("módulos: src");

      const flushed = flushProjectLedger(store, config, project.id);
      expect(flushed.committed).toBe(true);
      const sha = flushed.sha!;
      expect(getProjectMap(store, project.id)!.gitCommitSha).toBe(sha);
      expect(getModuleMap(store, project.id, "src")!.gitCommitSha).toBe(sha);
      expect(getPlan(store, project.id, plan.id)!.mapCommitSha).toBe(sha);

      updatePlan(store, project.id, plan.id, { title: "Título alterado" });
      store.run("DELETE FROM notes WHERE id = ?", [note.id]);
      const restoredPlan = restoreFromLedger(store, config, {
        projectID: project.id,
        commitSha: sha,
        entityType: "plan",
        entityID: plan.id,
      });
      expect(restoredPlan.restored).toBe(true);
      expect(getPlan(store, project.id, plan.id)!.title).toBe("Plano com ponteiros");
      const restoredNote = restoreFromLedger(store, config, {
        projectID: project.id,
        commitSha: sha,
        entityType: "note",
        entityID: note.id,
      });
      expect(restoredNote.restored).toBe(true);
      expect((restoredNote.entity as { statement: string }).statement).toContain("mapa automático");
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
