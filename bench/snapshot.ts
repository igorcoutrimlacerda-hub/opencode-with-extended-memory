/**
 * Benchmark determinístico do Project Snapshot Engine (Fase 3):
 * retomada após interrupção, deduplicação por sessão, recortes por papel,
 * invalidação por commit/dirty, reutilização incremental, tokens e espelho Git.
 * Uso: bun bench/snapshot.ts [--json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../memd/src/config.ts";
import { openDb, type SlotRow, type Store } from "../memd/src/db.ts";
import { ensureProject, getSession } from "../memd/src/core/projects.ts";
import { startTurn } from "../memd/src/core/turn.ts";
import { inject } from "../memd/src/core/inject.ts";
import { refreshProjectMap } from "../memd/src/maps.ts";
import { createPlan, setPlanCheckpoint, updatePlanStep } from "../memd/src/core/plans.ts";
import { recordToolEvidence } from "../memd/src/core/orchestration.ts";
import { buildProjectSnapshot, getLatestSnapshot, renderSnapshotCompact } from "../memd/src/snapshot.ts";
import { flushProjectLedger, projectRepoDir } from "../memd/src/ledger.ts";
import { estimateTokens } from "../memd/src/util.ts";
import { agentContext } from "../memd/src/agents.ts";

const HOME = mkdtempSync(join(tmpdir(), "memoria-snapshot-bench-"));
process.env.MEMD_HOME = HOME;
process.env.MEMD_CONFIG = join(HOME, "config.json");
process.env.MEMORIA_CONFIG = join(HOME, "memoria.json");
const PROJECT_DIR = join(HOME, "projeto");
const PROJECT_REF = { id: "prj_snapshot_bench", directory: PROJECT_DIR };

interface Gate {
  name: string;
  value: number;
  threshold: number;
  op: ">=" | "<=" | "==";
  passed: boolean;
}

function gate(name: string, value: number, threshold: number, op: Gate["op"] = ">="): Gate {
  const passed = op === ">=" ? value >= threshold : op === "<=" ? value <= threshold : value === threshold;
  return { name, value, threshold, op, passed };
}

function write(rel: string, content: string): void {
  const full = join(PROJECT_DIR, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function git(args: string[]): string {
  return execFileSync("git", ["-C", PROJECT_DIR, ...args], { encoding: "utf8", timeout: 10_000 }).trim();
}

function setupProject(): void {
  write("package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
  write("src/a.ts", 'import { beta } from "./b";\nexport function alpha() { return beta(); }\n');
  write("src/b.ts", "export function beta() { return 2; }\n");
  write("src/core/c.ts", 'import { alpha } from "../a";\nexport const core = alpha();\n');
  write("tests/a.test.ts", 'import { alpha } from "../src/a";\nconsole.log(alpha());\n');
  execFileSync("git", ["init", "-q"], { cwd: PROJECT_DIR });
  git(["add", "."]);
  git(["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
}

function snapshotSection(text: string): string {
  const marker = "Snapshot do projeto\n";
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const rest = text.slice(start + marker.length);
  const end = rest.indexOf("\n\n");
  return end >= 0 ? rest.slice(0, end) : rest;
}

function injectFor(
  store: Store,
  config: Config,
  project: ReturnType<typeof ensureProject>,
  input: { sessionID: string; query: string; agent?: string; compact?: boolean; head: string },
): { text: string; stableHash: string; dynamicTokens: number; snapshotText: string; snapshotTokens: number } {
  const started = startTurn(store, config, {
    project: { id: project.id, directory: PROJECT_DIR },
    sessionID: input.sessionID,
    text: input.query,
    branch: "main",
    commit: input.head,
  });
  const session = getSession(store, input.sessionID)!;
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
  const result = inject(
    store,
    {
      project,
      session,
      slot,
      query: input.query,
      agent: input.agent ?? "software-engineer",
      compact: Boolean(input.compact),
      head: input.head,
    },
    config,
  );
  const section = snapshotSection(result.dynamic.text);
  return {
    text: result.dynamic.text,
    stableHash: result.stable.hash,
    dynamicTokens: result.dynamic.tokens,
    snapshotText: section,
    snapshotTokens: estimateTokens(section),
  };
}

async function main(): Promise<void> {
  setupProject();
  const config = loadConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "hash" };
  config.git = { ...config.git, repoDir: join(HOME, "repos") };
  config.snapshot = {
    ...config.snapshot,
    enabled: true,
    includeInInject: true,
    injectWhenChanged: true,
    executiveTokens: 420,
    compactTokens: 220,
  };
  config.rag = { ...config.rag, enabled: false };
  const store = openDb(config.db);
  try {
    const project = ensureProject(store, PROJECT_REF);
    refreshProjectMap(store, config, project.id);
    const head = git(["rev-parse", "HEAD"]);
    const plan = createPlan(store, {
      projectID: project.id,
      sessionID: "ses_snap_bench",
      title: "Implementar autenticação",
      goal: "Validar consciência situacional entre sessões",
      risks: ["não quebrar login existente"],
      acceptance: "snapshot retoma o trabalho",
      steps: [
        { title: "Implementar rotação de token", acceptance: "testes de sessão passam" },
        { title: "Cobrir login com testes", acceptance: "suíte completa passa" },
      ],
    });
    const step1 = plan.steps[0]!;
    updatePlanStep(store, project.id, plan.id, step1.id, {
      status: "fazendo",
      files: ["src/a.ts"],
      modulePaths: ["src"],
    });
    setPlanCheckpoint(store, project.id, plan.id, "Rotação em andamento; falta validar sessão.", step1.id);
    recordToolEvidence(store, {
      projectID: project.id,
      sessionID: "ses_builder",
      tool: "bash",
      status: "completed",
      input: { command: "bun test" },
      output: { output: "16 pass" },
      branch: "main",
      commitSha: head,
    });
    // Warm canonical agent versions so snapshot version churn is only from project state.
    for (const agent of ["software-engineer", "planner", "builder"]) {
      agentContext(store, config, {
        projectID: project.id,
        sessionID: "ses_snap_warm",
        agent,
        query: "inicial",
      });
    }

    const v1 = buildProjectSnapshot(store, project.id)!;
    const healthV1 = (v1.snapshot.health as { tests: string }).tests;
    const again = buildProjectSnapshot(store, project.id)!;
    const idempotent = again.changed === false && again.snapshot.version === v1.snapshot.version ? 1 : 0;
    const identityUpdatedAt = v1.snapshot.sections.identity!.updatedAt;

    setPlanCheckpoint(store, project.id, plan.id, "Checkpoint v2: validar comunicação com banco.", step1.id);
    const v2 = buildProjectSnapshot(store, project.id)!;
    const sectionReuse =
      v2.snapshot.version === v1.snapshot.version + 1 &&
      v2.snapshot.sections.identity?.reused === true &&
      v2.snapshot.sections.identity?.updatedAt === identityUpdatedAt &&
      v2.snapshot.sections.progress?.reused === false
        ? 1
        : 0;

    // Resume after interruption: a new session sees where the work stopped.
    const resume = injectFor(store, config, project, {
      sessionID: "ses_snap_resume",
      query: "continuar autenticação",
      head,
    });
    const resumeOK =
      resume.text.includes("Snapshot do projeto") &&
      resume.snapshotText.includes("Snapshot v") &&
      resume.snapshotText.includes("Implementar rotação de token") &&
      resume.snapshotText.includes("Checkpoint v2") &&
      resume.snapshotText.includes("Próxima ação:")
        ? 1
        : 0;

    const primary1 = injectFor(store, config, project, {
      sessionID: "ses_snap_primary",
      query: "continuar trabalho",
      head,
    });
    const primary2 = injectFor(store, config, project, {
      sessionID: "ses_snap_primary",
      query: "outra pergunta",
      head,
    });
    const dedup =
      primary1.snapshotText.includes("Snapshot v") && !primary2.text.includes("Snapshot do projeto") ? 1 : 0;
    const stableHash = primary1.stableHash;

    setPlanCheckpoint(store, project.id, plan.id, "Checkpoint v3: iniciar testes de integração.", step1.id);
    const v3 = buildProjectSnapshot(store, project.id)!;
    const primary3 = injectFor(store, config, project, {
      sessionID: "ses_snap_primary",
      query: "continuar",
      head,
    });
    const reinjected =
      v3.snapshot.version === v2.snapshot.version + 1 &&
      primary3.snapshotText.includes(`Snapshot v${v3.snapshot.version}`) &&
      primary3.snapshotText.includes("Checkpoint v3")
        ? 1
        : 0;
    const stablePrefix = primary3.stableHash === stableHash ? 1 : 0;

    const builder = injectFor(store, config, project, {
      sessionID: "ses_snap_builder",
      query: "implementar etapa",
      agent: "builder",
      compact: true,
      head,
    });
    const planner = injectFor(store, config, project, {
      sessionID: "ses_snap_planner",
      query: "planejar próximos passos",
      agent: "planner",
      compact: true,
      head,
    });
    const builderSlice =
      builder.snapshotText.includes("Etapa atual:") &&
      builder.snapshotText.includes("Aceite:") &&
      builder.snapshotText.includes("Arquivos: src/a.ts") &&
      !builder.snapshotText.includes("Ponteiros:")
        ? 1
        : 0;
    const plannerSlice =
      planner.snapshotText.includes("Objetivo:") &&
      planner.snapshotText.includes("Riscos:") &&
      planner.snapshotText.includes("Módulos") &&
      !planner.snapshotText.includes("Último teste:")
        ? 1
        : 0;
    const snapshotTokens = estimateTokens(
      renderSnapshotCompact(getLatestSnapshot(store, project.id)!, "software-engineer", config.snapshot.executiveTokens),
    );

    // New commit invalidates test health (evidence belonged to the previous commit).
    write("src/a.ts", 'import { beta } from "./b";\nexport function alpha() { return beta() + 1; }\n');
    git(["add", "."]);
    git(["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "feat: change"]);
    const newHead = git(["rev-parse", "HEAD"]);
    const afterCommit = buildProjectSnapshot(store, project.id)!;
    const healthAfterCommit = (afterCommit.snapshot.health as { tests: string }).tests;
    const staleCommit =
      afterCommit.snapshot.version === v3.snapshot.version + 1 &&
      afterCommit.snapshot.source.commit === newHead &&
      healthAfterCommit === "stale"
        ? 1
        : 0;

    // Dirty working tree also invalidates test health.
    write("src/b.ts", "export function beta() { return 3; }\n");
    const afterDirty = buildProjectSnapshot(store, project.id)!;
    const healthAfterDirty = (afterDirty.snapshot.health as { tests: string }).tests;
    const staleDirty =
      afterDirty.snapshot.source.dirty === true && healthAfterDirty === "stale" ? 1 : 0;

    const flush = flushProjectLedger(store, config, project.id);
    const repoDir = projectRepoDir(config, project.id);
    const modulesDir = join(repoDir, "snapshot/modules");
    const ledgerMirror =
      flush.committed === true &&
      existsSync(join(repoDir, "snapshot/project.snapshot.json")) &&
      existsSync(join(repoDir, "snapshot/project.snapshot.md")) &&
      existsSync(modulesDir) &&
      readdirSync(modulesDir).length >= 3
        ? 1
        : 0;
    const moduleCount = (getLatestSnapshot(store, project.id)?.modules as { items?: unknown[] })?.items?.length ?? 0;

    const gates: Gate[] = [
      gate("health_tests_no_commit", healthV1 === "passed" ? 1 : 0, 1, "=="),
      gate("retomada_snapshot", resumeOK, 1, "=="),
      gate("injecao_compacta_nova_sessao", resume.text.includes("Snapshot do projeto") ? 1 : 0, 1, "=="),
      gate("dedup_sessao", dedup, 1, "=="),
      gate("reinjecao_nova_versao", reinjected, 1, "=="),
      gate("prefixo_estavel_preservado", stablePrefix, 1, "=="),
      gate("recorte_builder", builderSlice, 1, "=="),
      gate("recorte_planner", plannerSlice, 1, "=="),
      gate("incremental_idempotente", idempotent, 1, "=="),
      gate("incremental_reuso_secao", sectionReuse, 1, "=="),
      gate("commit_invalida_saude", staleCommit, 1, "=="),
      gate("dirty_invalida_saude", staleDirty, 1, "=="),
      gate("ledger_espelha_snapshot", ledgerMirror, 1, "=="),
      gate("snapshot_modulos", moduleCount, 3, ">="),
      gate("tokens_snapshot_executivo", snapshotTokens, config.snapshot.executiveTokens + 12, "<="),
      gate("tokens_snapshot_builder", builder.snapshotTokens, 180 + 12, "<="),
      gate("tokens_snapshot_planner", planner.snapshotTokens, 180 + 12, "<="),
    ];
    const passed = gates.every((item) => item.passed);
    const report = {
      benchmark: "snapshot",
      version: "0.3.0",
      passed,
      gates,
      metrics: {
        versao_final: getLatestSnapshot(store, project.id)?.version,
        modulos: moduleCount,
        tokens_snapshot_executivo: snapshotTokens,
        tokens_dynamic_primary: primary1.dynamicTokens,
        tokens_dynamic_builder: builder.dynamicTokens,
        tokens_dynamic_planner: planner.dynamicTokens,
        health_v1: healthV1,
        health_commit: healthAfterCommit,
        health_dirty: healthAfterDirty,
        ledger_commit: flush.sha ?? "",
      },
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark Project Snapshot — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const item of gates) {
        console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
      }
      for (const [key, value] of Object.entries(report.metrics)) console.log(`· ${key}: ${value}`);
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    store.close();
    rmSync(HOME, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  void main();
}
