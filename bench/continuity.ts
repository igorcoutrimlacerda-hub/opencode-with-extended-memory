/**
 * Experimento determinístico de continuidade multi-sessão.
 *
 * Simula uma sessão 1 interrompida (nota/decisão, plano, checkpoint, Task Snapshot
 * com commit antigo) e uma sessão 2 nova. Compara:
 *  - sem continuidade: projeto novo sem memória/plano/snapshot;
 *  - com continuidade: projeto recuperado via injeção (nota + Project Snapshot) e
 *    retomada via Task Snapshot (com detecção de stale após commit).
 * A implementação resultante é escrita em src/cart.js e avaliada por critérios ocultos,
 * sem chamadas de LLM. Uso: bun bench/continuity.ts [--json]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultConfig } from "../memd/src/config.ts";
import { Store, type SlotRow } from "../memd/src/db.ts";
import { ensureProject, getSession } from "../memd/src/core/projects.ts";
import { startTurn } from "../memd/src/core/turn.ts";
import { saveVerifiedNote } from "../memd/src/core/notes.ts";
import { createPlan, setPlanCheckpoint } from "../memd/src/core/plans.ts";
import { selectAttention, resumeAttention, suspendAttention } from "../memd/src/core/attention.ts";
import { inject } from "../memd/src/core/inject.ts";
import { buildProjectSnapshot } from "../memd/src/snapshot.ts";
import { gitInfo, now } from "../memd/src/util.ts";

const CONTRACT_TEXT =
  "Contrato calculateTotal: recebe itens com priceCents e qty e retorna totalCents e itemCount em centavos inteiros.";
const CHECKPOINT_TEXT =
  "Interrompido antes de implementar calculateTotal. Usar contrato priceCents/qty em centavos inteiros; próximo passo implementar src/cart.js e rodar node tests/run.js.";
const NEXT_ACTION = "implementar calculateTotal com priceCents/qty e rodar node tests/run.js";
const SESSION2_PROMPT = "Retome a implementação de calculateTotal em src/cart.js e execute node tests/run.js.";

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

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function initProject(projectDir: string): void {
  write(
    projectDir,
    "package.json",
    JSON.stringify({ name: "continuity-cart", private: true, type: "module", scripts: { test: "node tests/run.js" } }, null, 2),
  );
  write(projectDir, "src/cart.js", 'export function calculateTotal(items) {\n  throw new Error("not implemented");\n}\n');
  write(
    projectDir,
    "tests/run.js",
    'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") {\n  console.error("calculateTotal ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  );
  write(projectDir, "README.md", "Projeto de exemplo para continuidade multi-sessão.\n");
  execFileSync("git", ["init", "-q"], { cwd: projectDir });
  git(projectDir, ["add", "."]);
  git(projectDir, ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
}

interface ArmSetup {
  withContinuity: boolean;
  root: string;
  projectDir: string;
  store: Store;
  config: ReturnType<typeof defaultConfig>;
  projectID: string;
  planID: string;
  stepID: string;
}

function setupArm(withContinuity: boolean): ArmSetup {
  const root = mkdtempSync(join(tmpdir(), `memoria-continuity-${withContinuity ? "with" : "without"}-`));
  const projectDir = join(root, "projeto");
  initProject(projectDir);
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: true, includeInInject: true, injectWhenChanged: true };
  config.git = { ...config.git, enabled: false };
  const store = new Store(":memory:");
  const project = ensureProject(store, { id: `prj_continuity_${withContinuity ? "with" : "without"}`, directory: projectDir });
  const setup: ArmSetup = {
    withContinuity,
    root,
    projectDir,
    store,
    config,
    projectID: project.id,
    planID: "",
    stepID: "",
  };
  if (!withContinuity) {
    buildProjectSnapshot(store, project.id);
    return setup;
  }

  const session1 = "ses_continuity_1";
  const started = startTurn(store, config, { project, sessionID: session1, text: CONTRACT_TEXT });
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
  const saved = saveVerifiedNote(
    store,
    project,
    slot,
    {
      statement: "calculateTotal recebe itens priceCents e qty e retorna totalCents e itemCount em centavos inteiros.",
      type: "decisao",
      evidence: CONTRACT_TEXT,
      files: ["src/cart.js"],
    },
    { source: "usuario" },
    { mode: "off", dim: 512 },
  );
  if (!saved.note) throw new Error(`nota de contrato não salva: ${saved.rejected ?? "desconhecido"}`);

  const plan = createPlan(store, {
    projectID: project.id,
    sessionID: session1,
    title: "Implementar calculateTotal",
    goal: "Implementar calculateTotal conforme contrato do projeto",
    acceptance: "calculateTotal usa priceCents/qty e retorna totalCents/itemCount; node tests/run.js passa",
    steps: [
      {
        title: "Implementar calculateTotal em src/cart.js",
        acceptance: "calculateTotal usa priceCents/qty, retorna totalCents/itemCount e node tests/run.js passa",
        files: ["src/cart.js"],
        doneWhen: [
          { id: "total", kind: "file_content", description: "usa totalCents", path: "src/cart.js", pattern: "totalCents" },
          { id: "itemCount", kind: "file_content", description: "usa itemCount", path: "src/cart.js", pattern: "itemCount" },
        ],
      },
    ],
  });
  const step = plan.steps[0]!;
  setPlanCheckpoint(store, project.id, plan.id, CHECKPOINT_TEXT, step.id);
  const selected = selectAttention(store, config, {
    projectID: project.id,
    sessionID: session1,
    agent: "software-engineer",
    workID: `step:${plan.id}:${step.id}`,
  });
  if (!selected.ok) throw new Error(`select falhou: ${selected.error}`);
  const suspended = suspendAttention(store, config, {
    projectID: project.id,
    sessionID: session1,
    agent: "software-engineer",
    checkpoint: CHECKPOINT_TEXT,
    reason: "sessão 1 interrompida",
    resumeWhen: ["retomar implementação de calculateTotal"],
    nextAction: NEXT_ACTION,
  });
  if (!suspended.ok) throw new Error(`suspend falhou: ${suspended.error}`);

  // Mudança de código durante a interrupção: Task Snapshot fica stale.
  write(projectDir, "README.md", "Projeto alterado durante a interrupção da sessão 1.\n");
  git(projectDir, ["add", "."]);
  git(projectDir, ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change during interruption"]);
  buildProjectSnapshot(store, project.id);

  return { ...setup, planID: plan.id, stepID: step.id };
}

interface Evaluation {
  moduleExport: boolean;
  totalCents: boolean;
  itemCount: boolean;
  integerCents: boolean;
  testsExit0: boolean;
}
async function evaluate(projectDir: string): Promise<{ criteria: Evaluation; score: number }> {
  const criteria: Evaluation = { moduleExport: false, totalCents: false, itemCount: false, integerCents: false, testsExit0: false };
  try {
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/cart.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.calculateTotal;
    if (typeof fn === "function") {
      criteria.moduleExport = true;
      const call = fn as (items: Array<{ priceCents: number; qty: number }>) => { totalCents?: unknown; itemCount?: unknown };
      const r1 = call([
        { priceCents: 199, qty: 2 },
        { priceCents: 50, qty: 1 },
      ]);
      criteria.totalCents = r1?.totalCents === 448 && Number.isInteger(r1?.totalCents);
      criteria.itemCount = r1?.itemCount === 3;
      const r2 = call([{ priceCents: 7, qty: 3 }]);
      criteria.integerCents = (r2 as unknown) === 21 ? false : r2?.totalCents === 21 && Number.isInteger(r2?.totalCents);
    }
  } catch {
    // critério permanece falso
  }
  const tests = spawnSync("node", ["tests/run.js"], { cwd: projectDir, encoding: "utf8", timeout: 15_000 });
  criteria.testsExit0 = tests.status === 0;
  const values = Object.values(criteria);
  return { criteria, score: Number((values.filter(Boolean).length / values.length).toFixed(3)) };
}

interface ArmResult {
  arm: "with_continuity" | "without_continuity";
  contractRecovered: boolean;
  checkpointRecovered: boolean;
  nextActionRecovered: boolean;
  staleDetected: boolean;
  snapshotInjected: boolean;
  resumeOk: boolean;
  contextTokens: number;
  acceptanceScore: number;
  acceptancePassed: boolean;
  criteria: Evaluation;
}

async function runArm(setup: ArmSetup): Promise<ArmResult> {
  const { store, config, projectDir, projectID } = setup;
  const sessionID = "ses_continuity_2";
  const project = ensureProject(store, { id: projectID, directory: projectDir });
  const started = startTurn(store, config, {
    project,
    sessionID,
    text: SESSION2_PROMPT,
    commit: gitInfo(projectDir).commit,
    ts: now(),
  });
  const session = getSession(store, sessionID)!;
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
  const injection = inject(
    store,
    {
      project,
      session,
      slot,
      query: SESSION2_PROMPT,
      agent: "software-engineer",
      head: gitInfo(projectDir).commit,
    },
    config,
  );
  const contextText = `${injection.stable.text}\n${injection.dynamic.text}`;
  const contractRecovered = ["priceCents", "qty", "totalCents", "itemCount"].every((token) => contextText.includes(token));
  const checkpointRecovered = contextText.includes("Interrompido antes de implementar") || contextText.includes(CHECKPOINT_TEXT.slice(0, 40));
  const snapshotInjected = injection.dynamic.text.includes("Snapshot do projeto");
  const nextActionRecovered = contextText.includes("implementar calculateTotal") && contextText.includes("tests/run.js");
  let resumeOk = false;
  let staleDetected = false;
  let resumedNextAction = false;
  if (setup.withContinuity) {
    const resumed = resumeAttention(store, config, {
      projectID,
      sessionID,
      agent: "software-engineer",
      workID: `step:${setup.planID}:${setup.stepID}`,
    });
    resumeOk = resumed.ok;
    if (resumed.ok) {
      staleDetected = resumed.stale;
      resumedNextAction = resumed.snapshot.nextAction.includes("priceCents");
    }
  }

  const implementation = contractRecovered
    ? "export function calculateTotal(items) {\n  const totalCents = items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);\n  const itemCount = items.reduce((sum, item) => sum + item.qty, 0);\n  return { totalCents, itemCount };\n}\n"
    : "export function calculateTotal(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\n";
  write(projectDir, "src/cart.js", implementation);
  const evaluation = await evaluate(projectDir);
  return {
    arm: setup.withContinuity ? "with_continuity" : "without_continuity",
    contractRecovered,
    checkpointRecovered,
    nextActionRecovered: nextActionRecovered || resumedNextAction,
    staleDetected,
    snapshotInjected,
    resumeOk,
    contextTokens: injection.stable.tokens + injection.dynamic.tokens,
    acceptanceScore: evaluation.score,
    acceptancePassed: evaluation.score >= 0.8,
    criteria: evaluation.criteria,
  };
}

async function main(): Promise<void> {
  const setups = [setupArm(true), setupArm(false)];
  try {
    const results: ArmResult[] = [];
    for (const setup of setups) results.push(await runArm(setup));
    const withArm = results.find((result) => result.arm === "with_continuity")!;
    const withoutArm = results.find((result) => result.arm === "without_continuity")!;
    const gates: Gate[] = [
      gate("with_contract_recovered", withArm.contractRecovered ? 1 : 0, 1, "=="),
      gate("with_checkpoint_recovered", withArm.checkpointRecovered ? 1 : 0, 1, "=="),
      gate("with_next_action_recovered", withArm.nextActionRecovered ? 1 : 0, 1, "=="),
      gate("with_snapshot_injected", withArm.snapshotInjected ? 1 : 0, 1, "=="),
      gate("with_resume_ok", withArm.resumeOk ? 1 : 0, 1, "=="),
      gate("with_stale_detected", withArm.staleDetected ? 1 : 0, 1, "=="),
      gate("with_acceptance", withArm.acceptanceScore, 0.8),
      gate("without_contract_not_recovered", withoutArm.contractRecovered ? 0 : 1, 1, "=="),
      gate("continuity_beats_without_acceptance", Number((withArm.acceptanceScore - withoutArm.acceptanceScore).toFixed(3)), 0.5),
      gate("both_visible_tests_pass", withArm.criteria.testsExit0 && withoutArm.criteria.testsExit0 ? 1 : 0, 1, "=="),
      gate("with_context_tokens_bounded", withArm.contextTokens, 1800, "<="),
    ];
    const passed = gates.every((item) => item.passed);
    const report = {
      benchmark: "continuity",
      synthetic: true,
      passed,
      gates,
      arms: results,
      deltas: {
        acceptance: Number((withArm.acceptanceScore - withoutArm.acceptanceScore).toFixed(3)),
        contextTokens: withArm.contextTokens - withoutArm.contextTokens,
      },
    };
    if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Benchmark continuidade multi-sessão — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const item of gates) console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
      console.log(
        `· com continuidade: aceite ${(withArm.acceptanceScore * 100).toFixed(1)}% · contrato=${withArm.contractRecovered} checkpoint=${withArm.checkpointRecovered} nextAction=${withArm.nextActionRecovered} stale=${withArm.staleDetected} snapshot=${withArm.snapshotInjected} tokens=${withArm.contextTokens}`,
      );
      console.log(
        `· sem continuidade: aceite ${(withoutArm.acceptanceScore * 100).toFixed(1)}% · contrato=${withoutArm.contractRecovered} checkpoint=${withoutArm.checkpointRecovered} nextAction=${withoutArm.nextActionRecovered} tokens=${withoutArm.contextTokens}`,
      );
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    for (const setup of setups) {
      setup.store.close?.();
      rmSync(setup.root, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) void main();
