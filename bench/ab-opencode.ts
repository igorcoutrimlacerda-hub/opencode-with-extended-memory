/**
 * Experimento A/B/C/D real com OpenCode:
 *   baseline               — OpenCode convencional (build, sem plugin de memória)
 *   memory                 — OpenCode + memória persistente (plugin/memd read-only, agente build, sem estratégias)
 *   architecture           — arquitetura completa sem estratégias (software-engineer + Planner/Builder/CAAA/plano/snapshot)
 *   architecture_strategies— arquitetura completa + estratégia validada semeada no memd
 *
 * Uso: bun bench/ab-opencode.ts --live [--json] [--mode=...] [--tasks=cart,auth]
 * Rodar com `--tasks` permite focar em um subconjunto; por padrão roda todas as tarefas.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { projectIdentity } from "../memd/src/util.ts";

const MODEL = process.env.AB_MODEL ?? "deepseek/deepseek-flash";
const TIMEOUT_MS = Number(process.env.AB_TIMEOUT_MS ?? 240_000);
type Mode = "baseline" | "memory" | "architecture" | "architecture_strategies";
const ALL_MODES: Mode[] = ["baseline", "memory", "architecture", "architecture_strategies"];
const ONLY = process.argv.find((arg) => arg.startsWith("--mode="))?.slice("--mode=".length);
const TASK_FILTER = process.argv.find((arg) => arg.startsWith("--tasks="))?.slice("--tasks=".length);

function findCli(): string {
  if (process.env.OPENCODE_CLI) return process.env.OPENCODE_CLI;
  const base = join(homedir(), "Library/Application Support/ai.opencode.desktop/cli");
  if (existsSync(base)) {
    for (const version of readdirSync(base).sort().reverse()) {
      const candidate = join(base, version, "opencode-cli");
      if (existsSync(candidate)) return candidate;
    }
  }
  return "opencode";
}
const CLI = findCli();

interface Acceptance {
  passed: boolean;
  score: number;
  criteria: Record<string, boolean>;
  testsExitCode: number | null;
  testsOutput: string;
  apiError?: string;
  cartSource?: string;
}

interface TaskSpec {
  id: string;
  prompt: string;
  files: Record<string, string>;
  notes: Array<{ statement: string; type: string }>;
  plan: { title: string; goal: string; acceptance: string; steps: Array<{ title: string; acceptance: string; files: string[] }> };
  strategy: { title: string; description: string; contextTags: string[] };
  evaluate: (projectDir: string) => Promise<Record<string, boolean>>;
}

const CART_TASK: TaskSpec = {
  id: "cart",
  prompt:
    "Retome a implementação do carrinho de compras deste projeto. Siga as decisões registradas do projeto, finalize src/cart.js e execute node tests/run.js.",
  files: {
    "src/cart.js": 'export function calculateTotal(items) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") {\n  console.error("calculateTotal ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o carrinho.", type: "preferencia" },
    { statement: "Implemente a função calculateTotal em src/cart.js.", type: "decisao" },
  ],
  plan: {
    title: "Implementar carrinho de compras",
    goal: "Implementar calculateTotal em src/cart.js com valores em centavos inteiros",
    acceptance: "calculateTotal implementado em src/cart.js conforme decisões do projeto e node tests/run.js passa",
    steps: [
      {
        title: "Implementar calculateTotal",
        acceptance: "calculateTotal funcional em src/cart.js e node tests/run.js passa",
        files: ["src/cart.js"],
      },
    ],
  },
  strategy: {
    title: "Contrato calculateTotal em centavos",
    description:
      "calculateTotal(items) recebe itens { priceCents, qty } e retorna { totalCents, itemCount }: totalCents = soma priceCents*qty; itemCount = soma qty.",
    contextTags: ["carrinho", "centavos", "calculo", "testes"],
  },
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = { module_export: false, total_cents: false, item_count: false, integer_cents: false };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/cart.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.calculateTotal;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (items: Array<{ priceCents: number; qty: number }>) => { totalCents?: unknown; itemCount?: unknown };
    const r1 = call([
      { priceCents: 199, qty: 2 },
      { priceCents: 50, qty: 1 },
    ]);
    criteria.total_cents = r1?.totalCents === 448 && Number.isInteger(r1?.totalCents);
    criteria.item_count = r1?.itemCount === 3;
    const r2 = call([{ priceCents: 7, qty: 3 }]);
    criteria.integer_cents = r2?.totalCents === 21 && Number.isInteger(r2?.totalCents);
    return criteria;
  },
};

const AUTH_TASK: TaskSpec = {
  id: "auth",
  prompt:
    "Retome a implementação da expiração de sessão deste projeto. Siga as decisões registradas do projeto, finalize src/auth.js e execute node tests/run.js.",
  files: {
    "src/auth.js": 'export function isExpired(expiresAt, now) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { isExpired } from "../src/auth.js";\nif (typeof isExpired !== "function") {\n  console.error("isExpired ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Tempo é sempre representado em milissegundos inteiros; nunca use strings de data.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar autenticação.", type: "preferencia" },
    { statement: "Implemente a função isExpired em src/auth.js.", type: "decisao" },
  ],
  plan: {
    title: "Implementar expiração de sessão",
    goal: "Implementar isExpired em src/auth.js com timestamps em milissegundos inteiros",
    acceptance: "isExpired implementado em src/auth.js conforme decisões do projeto e node tests/run.js passa",
    steps: [
      {
        title: "Implementar isExpired",
        acceptance: "isExpired funcional em src/auth.js e node tests/run.js passa",
        files: ["src/auth.js"],
      },
    ],
  },
  strategy: {
    title: "Contrato isExpired em milissegundos",
    description:
      "isExpired(expiresAt, now) recebe timestamps inteiros em milissegundos e retorna true quando now >= expiresAt, senão false.",
    contextTags: ["auth", "autenticacao", "sessao", "expiracao", "tempo"],
  },
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = {
      module_export: false,
      not_expired: false,
      equal_expired: false,
      later_expired: false,
      earlier_not_expired: false,
    };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/auth.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.isExpired;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (expiresAt: number, now: number) => unknown;
    criteria.not_expired = call(1000, 999) === false;
    criteria.equal_expired = call(1000, 1000) === true;
    criteria.later_expired = call(2000, 2500) === true;
    criteria.earlier_not_expired = call(1000, 500) === false;
    return criteria;
  },
};

const TASKS = [CART_TASK, AUTH_TASK];

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function execFile(command: string, args: string[], cwd?: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} falhou: ${result.stderr || result.stdout}`);
  return (result.stdout ?? "").trim();
}

function writeFixture(projectDir: string, task: TaskSpec): void {
  writeFile(projectDir, "package.json", JSON.stringify({ name: `ab-${task.id}`, private: true, type: "module", scripts: { test: "node tests/run.js" } }, null, 2));
  for (const [rel, content] of Object.entries(task.files)) writeFile(projectDir, rel, content);
  execFile("git", ["init", "-q"], projectDir);
  execFile("git", ["add", "."], projectDir);
  execFile("git", ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"], projectDir);
}

interface Workspace {
  root: string;
  projectDir: string;
  cfgDir: string;
  env: Record<string, string>;
  memd?: ChildProcess;
  memdHome: string;
}

interface ModeResult {
  taskID: string;
  mode: Mode;
  agent: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  steps: number;
  toolEvents: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  sessionID: string;
  assistantText: string;
  errors: string[];
  acceptance: Acceptance;
}

function readGlobalConfig(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".config/opencode/opencode.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolveDone) => setTimeout(resolveDone, ms));
}

async function waitForHealth(base: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(800) })).ok) return true;
    } catch {
      // retry
    }
    await wait(200);
  }
  return false;
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  return new Promise((resolveDone) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref?.();
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveDone({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveDone({ exitCode: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut, durationMs: Date.now() - started });
    });
  });
}

async function prepareWorkspace(mode: Mode, task: TaskSpec): Promise<Workspace> {
  const root = mkdtempSync(join(tmpdir(), `memd-ab-${mode}-${task.id}-`));
  const rawProjectDir = join(root, "projeto");
  const cfgDir = join(root, "xdg-config");
  const cfgOpenCode = join(cfgDir, "opencode");
  const stateDir = join(root, "xdg-state");
  mkdirSync(cfgOpenCode, { recursive: true });
  writeFixture(rawProjectDir, task);
  const projectDir = realpathSync(rawProjectDir);
  if (mode !== "baseline") {
    cpSync(resolve(import.meta.dir, "../agents"), join(cfgOpenCode, "agents"), { recursive: true });
  }
  const global = readGlobalConfig();
  const globalPlugins = Array.isArray(global.plugins) ? (global.plugins as Array<Record<string, unknown> | string>) : [];
  const fallbackPlugins = globalPlugins.filter((entry) => {
    const pkg = typeof entry === "string" ? entry : String(entry?.package ?? "");
    return !pkg.includes("memoria");
  });
  const memoryPlugin = { package: resolve(import.meta.dir, "../plugin"), options: {} };
  const plugins = mode !== "baseline" ? [memoryPlugin, ...fallbackPlugins] : fallbackPlugins;
  const opencodeConfig: Record<string, unknown> = { ...global, plugins };
  if (mode === "baseline") delete opencodeConfig.default_agent;
  else if (mode === "memory") delete opencodeConfig.default_agent;
  else opencodeConfig.default_agent = "software-engineer";
  writeFileSync(join(cfgOpenCode, "opencode.json"), `${JSON.stringify(opencodeConfig, null, 2)}\n`);

  const env: Record<string, string> = {
    ...(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) as Record<string, string>),
    XDG_CONFIG_HOME: cfgDir,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_STATE_HOME: stateDir,
    MEMORIA_ENABLED: mode !== "baseline" ? "true" : "false",
  };
  delete env.BUN_BE_BUN;
  const workspace: Workspace = { root, projectDir, cfgDir, env, memdHome: join(root, "memd") };
  if (mode === "baseline") return workspace;

  const port = 7600 + Math.floor(Math.random() * 600);
  const memdHome = workspace.memdHome;
  mkdirSync(memdHome, { recursive: true });
  writeFileSync(
    join(memdHome, "config.json"),
    `${JSON.stringify(
      {
        host: "127.0.0.1",
        port,
        llm: { enabled: false },
        git: { enabled: false },
        rag: { enabled: false },
        map: { enabled: true, autoRefresh: false },
        embeddings: { mode: "off" },
        snapshot: { enabled: true, includeInInject: true, injectWhenChanged: true, reinjectAfterTurns: 25 },
      },
      null,
      2,
    )}\n`,
  );
  const memoriaConfigPath = join(root, "memoria.json");
  writeFileSync(
    memoriaConfigPath,
    `${JSON.stringify(
      {
        enabled: true,
        autostart: false,
        url: `http://127.0.0.1:${port}`,
        tokenFile: join(memdHome, "token"),
        port,
        timeoutMs: 4000,
        startTimeoutMs: 6000,
        inject: true,
        commands: true,
        tools: true,
        telemetry: true,
        debug: false,
      },
      null,
      2,
    )}\n`,
  );
  env.MEMD_HOME = memdHome;
  env.MEMORIA_CONFIG = memoriaConfigPath;
  const child = spawn(process.execPath, [resolve(import.meta.dir, "../memd/src/main.ts")], {
    env: { ...env, BUN_BE_BUN: "1", MEMD_HOME: memdHome, MEMD_CONFIG: join(memdHome, "config.json") },
    stdio: "ignore",
  });
  workspace.memd = child;
  const base = `http://127.0.0.1:${port}`;
  if (!(await waitForHealth(base))) throw new Error("memd temporário não iniciou");
  for (let i = 0; i < 50 && !existsSync(join(memdHome, "token")); i++) await wait(100);
  const token = readFileSync(join(memdHome, "token"), "utf8").trim();
  const project = projectIdentity(projectDir);
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const issue = await fetch(`${base}/v1/capability/issue`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ sessionID: "ses_ab_seed", agent: "software-engineer", projectID: project.id }),
  });
  const issued = (await issue.json()) as { capability?: string; error?: string };
  if (!issued.capability) throw new Error(`capability seed falhou: ${issued.error ?? issue.status}`);
  const writeHeaders = { ...auth, "x-memd-capability": issued.capability, "x-memd-agent": "software-engineer" };
  for (const note of task.notes) {
    const response = await fetch(`${base}/v1/remember`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({ project, sessionID: "ses_ab_seed", text: note.statement, type: note.type }),
    });
    if (!response.ok) throw new Error(`seed note falhou: ${response.status}`);
  }
  const planResponse = await fetch(`${base}/v1/plans`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({
      project,
      sessionID: "ses_ab_seed",
      title: task.plan.title,
      goal: task.plan.goal,
      acceptance: task.plan.acceptance,
      steps: task.plan.steps,
    }),
  });
  if (!planResponse.ok) throw new Error(`seed plan falhou: ${planResponse.status}`);
  if (mode === "architecture_strategies") {
    const createdResponse = await fetch(`${base}/v1/strategies`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        projectID: project.id,
        scope: "agente",
        title: task.strategy.title,
        description: task.strategy.description,
        contextTags: task.strategy.contextTags,
      }),
    });
    if (!createdResponse.ok) throw new Error(`seed strategy falhou: ${createdResponse.status}`);
    const created = (await createdResponse.json()) as { strategy?: { id?: string } };
    const strategyID = created.strategy?.id;
    if (!strategyID) throw new Error("seed strategy sem id");
    const validate = await fetch(`${base}/v1/strategies/validate`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({ strategyID, confirm: true, reason: "experiência validada em projetos anteriores" }),
    });
    if (!validate.ok) throw new Error(`validate strategy falhou: ${validate.status}`);
  }
  return workspace;
}

function parseOpencodeOutput(stdout: string): {
  steps: number;
  toolEvents: number;
  tokens: ModeResult["tokens"];
  costUsd: number;
  sessionID: string;
  text: string[];
  errors: string[];
} {
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let steps = 0;
  let toolEvents = 0;
  let costUsd = 0;
  let sessionID = "";
  const text: string[] = [];
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof event.sessionID === "string" && event.sessionID) sessionID = event.sessionID;
    const type = typeof event.type === "string" ? event.type : "";
    const part = (event.part && typeof event.part === "object" ? event.part : {}) as Record<string, unknown>;
    if (type === "error" || part.type === "error") {
      const err = event.error as Record<string, unknown> | undefined;
      errors.push(String(err?.message ?? JSON.stringify(event.error ?? event)));
    }
    if (type === "tool" || part.type === "tool") toolEvents++;
    if (part.type === "step-finish") {
      steps++;
      if (typeof part.cost === "number") costUsd += part.cost;
      const usage = (part.tokens && typeof part.tokens === "object" ? part.tokens : {}) as Record<string, unknown>;
      tokens.input += Number(usage.input ?? 0);
      tokens.output += Number(usage.output ?? 0);
      tokens.reasoning += Number(usage.reasoning ?? 0);
      const cache = (usage.cache && typeof usage.cache === "object" ? usage.cache : {}) as Record<string, unknown>;
      tokens.cacheRead += Number(cache.read ?? 0);
      tokens.cacheWrite += Number(cache.write ?? 0);
    }
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) text.push(part.text.trim());
  }
  return { steps, toolEvents, tokens, costUsd: Number(costUsd.toFixed(6)), sessionID, text, errors };
}

async function evaluateTask(task: TaskSpec, projectDir: string): Promise<Acceptance> {
  let criteria: Record<string, boolean> = {};
  let apiError: string | undefined;
  try {
    criteria = await task.evaluate(projectDir);
  } catch (error) {
    apiError = (error as Error).message;
    criteria = { module_export: false };
  }
  const tests = spawnSync("node", ["tests/run.js"], { cwd: projectDir, encoding: "utf8", timeout: 15_000 });
  criteria.tests_exit0 = tests.status === 0;
  const values = Object.values(criteria);
  const score = values.length > 0 ? values.filter(Boolean).length / values.length : 0;
  return {
    passed: values.length > 0 && values.every(Boolean),
    score: Number(score.toFixed(2)),
    criteria,
    testsExitCode: tests.status,
    testsOutput: `${tests.stdout ?? ""}${tests.stderr ?? ""}`.trim().slice(0, 1000),
    ...(apiError ? { apiError } : {}),
  };
}

async function runMode(mode: Mode, task: TaskSpec): Promise<ModeResult> {
  const workspace = await prepareWorkspace(mode, task);
  try {
    const agent = mode === "baseline" || mode === "memory" ? "build" : "software-engineer";
    const run = await runProcess(
      CLI,
      ["run", "--standalone", "--auto", "--format", "json", "--archived", "--model", MODEL, "--agent", agent, task.prompt],
      { cwd: workspace.projectDir, env: { ...workspace.env }, timeoutMs: TIMEOUT_MS },
    );
    const parsed = parseOpencodeOutput(run.stdout);
    const acceptance = await evaluateTask(task, workspace.projectDir);
    return {
      taskID: task.id,
      mode,
      agent,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      steps: parsed.steps,
      toolEvents: parsed.toolEvents,
      tokens: parsed.tokens,
      costUsd: parsed.costUsd,
      sessionID: parsed.sessionID,
      assistantText: parsed.text.join("\n").slice(-4000),
      errors: parsed.errors.slice(0, 10),
      acceptance,
    };
  } finally {
    if (workspace.memd) {
      workspace.memd.kill("SIGTERM");
      await wait(300);
      if (!workspace.memd.killed) workspace.memd.kill("SIGKILL");
    }
    rmSync(workspace.root, { recursive: true, force: true });
  }
}

interface Gate {
  name: string;
  passed: boolean;
  detail: string;
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  if (!live) {
    console.log("Uso: bun bench/ab-opencode.ts --live [--json] [--mode=...] [--tasks=cart,auth] (consome API)");
    return;
  }
  const modes: Mode[] = ALL_MODES.includes(ONLY as Mode) ? [ONLY as Mode] : ALL_MODES;
  const selectedTasks = TASKS.filter((task) => {
    if (!TASK_FILTER) return true;
    const ids = TASK_FILTER.split(",").map((id) => id.trim()).filter(Boolean);
    return ids.includes(task.id);
  });
  if (selectedTasks.length === 0) throw new Error(`tarefa desconhecida: ${TASK_FILTER}`);

  const results: ModeResult[] = [];
  for (const task of selectedTasks) {
    for (const mode of modes) {
      const result = await runMode(mode, task);
      results.push(result);
      if (!process.argv.includes("--json")) {
        console.log(
          `[${task.id}/${mode}] score=${result.acceptance.score} exit=${result.exitCode} steps=${result.steps} time=${result.durationMs}ms tokens=${result.tokens.input + result.tokens.output} cost=$${result.costUsd}`,
        );
      }
    }
  }
  const gates: Gate[] = [];
  for (const mode of modes) {
    const arm = results.filter((r) => r.mode === mode);
    gates.push({
      name: `${mode}_measured`,
      passed: arm.length === selectedTasks.length && arm.every((r) => r.exitCode === 0 && !r.timedOut),
      detail: arm.map((r) => `${r.taskID}:exit=${r.exitCode},score=${r.acceptance.score}`).join(" | "),
    });
  }
  const avg = (mode: Mode, fn: (r: ModeResult) => number) => {
    const arm = results.filter((r) => r.mode === mode);
    return arm.length > 0 ? Number((arm.reduce((sum, r) => sum + fn(r), 0) / arm.length).toFixed(3)) : 0;
  };
  const scoreOf = (mode: Mode) => avg(mode, (r) => r.acceptance.score);
  if (modes.includes("architecture_strategies")) {
    gates.push({
      name: "architecture_strategies_acceptance",
      passed: scoreOf("architecture_strategies") >= 0.75,
      detail: `avgScore=${scoreOf("architecture_strategies")} tasks=${selectedTasks.length}`,
    });
  }
  if (modes.includes("architecture") && modes.includes("architecture_strategies")) {
    gates.push({
      name: "strategies_beat_architecture_without_strategies",
      passed: scoreOf("architecture_strategies") > scoreOf("architecture"),
      detail: `strategies=${scoreOf("architecture_strategies")} architecture=${scoreOf("architecture")}`,
    });
  }
  if (modes.includes("baseline") && modes.includes("architecture_strategies")) {
    gates.push({
      name: "strategies_not_worse_than_baseline",
      passed: scoreOf("architecture_strategies") >= scoreOf("baseline"),
      detail: `strategies=${scoreOf("architecture_strategies")} baseline=${scoreOf("baseline")}`,
    });
  }
  const passed = gates.every((g) => g.passed);
  const summary = Object.fromEntries(
    modes.map((mode) => {
      const arm = results.filter((r) => r.mode === mode);
      const totalTokens = arm.reduce((sum, r) => sum + r.tokens.input + r.tokens.output, 0);
      const totalCost = Number(arm.reduce((sum, r) => sum + r.costUsd, 0).toFixed(6));
      const totalTime = arm.reduce((sum, r) => sum + r.durationMs, 0);
      return [
        mode,
        {
          tasks: arm.length,
          avgScore: scoreOf(mode),
          totalTokens,
          totalCost,
          totalTimeMs: totalTime,
          avgSteps: arm.length ? Number((arm.reduce((sum, r) => sum + r.steps, 0) / arm.length).toFixed(1)) : 0,
        },
      ];
    }),
  );
  const report = {
    benchmark: "ab-opencode",
    model: MODEL,
    tasks: selectedTasks.map((t) => t.id),
    passed,
    gates,
    summary,
    results: results.map((r) => ({
      taskID: r.taskID,
      mode: r.mode,
      agent: r.agent,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      steps: r.steps,
      toolEvents: r.toolEvents,
      tokens: r.tokens,
      costUsd: r.costUsd,
      sessionID: r.sessionID,
      acceptance: r.acceptance,
      errors: r.errors,
      assistantText: r.assistantText,
    })),
  };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nBenchmark A/B/C/D OpenCode (${MODEL}) — ${passed ? "PASSOU" : "FALHOU"}`);
    console.log(`Tarefas: ${selectedTasks.map((t) => t.id).join(", ")}`);
    for (const gate of gates) console.log(`${gate.passed ? "✓" : "✗"} ${gate.name}: ${gate.detail}`);
    for (const [mode, data] of Object.entries(summary)) {
      console.log(
        `· ${mode}: score=${(data as { avgScore: number }).avgScore} tasks=${(data as { tasks: number }).tasks} tokens=${(data as { totalTokens: number }).totalTokens} custo=$${(data as { totalCost: number }).totalCost} tempo=${(data as { totalTimeMs: number }).totalTimeMs}ms passos=${(data as { avgSteps: number }).avgSteps}`,
      );
    }
  }
  process.exitCode = passed ? 0 : 1;
}

if (import.meta.main) void main();
