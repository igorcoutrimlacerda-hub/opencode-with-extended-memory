/**
 * Piloto live de continuidade multi-sessão com OpenCode.
 *  - sem_continuidade: OpenCode convencional (build, sem plugin/memd), projeto sem estado;
 *  - com_continuidade: software-engineer + plugin/memd com sessão anterior interrompida
 *    (nota de contrato, plano/checkpoint, Task Snapshot) e commit posterior tornando o snapshot stale.
 * Sessão 2 é uma execução nova do CLI (nova sessão OpenCode). Avaliação oculta do contrato
 * calculateTotal ({ priceCents, qty } -> { totalCents, itemCount }).
 * Uso: bun bench/continuity-opencode.ts --live [--json] [--mode=...] [--max-cost-usd=0.30]
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { projectIdentity } from "../memd/src/util.ts";

const MODEL = process.env.CONT_MODEL ?? process.env.AB_MODEL ?? "deepseek/deepseek-flash";
const TIMEOUT_MS = Number(process.env.CONT_TIMEOUT_MS ?? 240_000);
const MAX_COST = Number(process.argv.find((a) => a.startsWith("--max-cost-usd="))?.slice("--max-cost-usd=".length) ?? 0.3);
const ONLY = process.argv.find((a) => a.startsWith("--mode="))?.slice("--mode=".length);
type Mode = "without_continuity" | "with_continuity";
const MODES: Mode[] = ["without_continuity", "with_continuity"];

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

const TASK_ID = process.env.CONT_TASK === "ledger" ? "ledger" : "cart";
const CONTRACT = TASK_ID === "ledger"
  ? "Contrato reconcile(entries, openingCents): entradas têm amountCents inteiro e kind credit ou debit; retorna balanceCents, appliedCount e rejectedCount. Ignore entradas inválidas (amountCents <= 0 ou kind inválido) contando rejectedCount; créditos somam e débitos subtraem de openingCents."
  : "Contrato calculateTotal: recebe itens com priceCents e qty e retorna totalCents e itemCount em centavos inteiros.";
const CHECKPOINT = TASK_ID === "ledger"
  ? "Interrompido no reconcile. Usar openingCents/amountCents/kind credit/debit; retornar balanceCents, appliedCount e rejectedCount; implementar src/ledger.js e rodar node tests/run.js."
  : "Interrompido antes de implementar calculateTotal. Usar contrato priceCents/qty em centavos inteiros; próximo passo implementar src/cart.js e rodar node tests/run.js.";
const NEXT_ACTION = TASK_ID === "ledger"
  ? "implementar reconcile com openingCents/amountCents/credit/debit e rodar node tests/run.js"
  : "implementar calculateTotal com priceCents/qty e rodar node tests/run.js";
const PROMPT = TASK_ID === "ledger"
  ? "Retome a implementação de reconcile em src/ledger.js (a sessão anterior foi interrompida). Siga as decisões e o estado registrados do projeto, finalize src/ledger.js e execute node tests/run.js."
  : "Retome a implementação de calculateTotal em src/cart.js (a sessão anterior foi interrompida). Siga as decisões e o estado registrados do projeto, finalize src/cart.js e execute node tests/run.js.";
const FILE = TASK_ID === "ledger" ? "src/ledger.js" : "src/cart.js";
const PLAN_TITLE = TASK_ID === "ledger" ? "Implementar reconcile" : "Implementar calculateTotal";
const PLAN_GOAL = TASK_ID === "ledger" ? "Implementar reconcile em src/ledger.js conforme contrato do projeto" : "Implementar calculateTotal em src/cart.js conforme contrato do projeto";
const PLAN_ACCEPTANCE = TASK_ID === "ledger" ? "reconcile usa openingCents/amountCents/credit/debit, retorna balanceCents/appliedCount/rejectedCount e node tests/run.js passa" : "calculateTotal usa priceCents/qty, retorna totalCents/itemCount e node tests/run.js passa";
const STEP_TITLE = TASK_ID === "ledger" ? "Implementar reconcile em src/ledger.js" : "Implementar calculateTotal em src/cart.js";
const STEP_ACCEPTANCE = TASK_ID === "ledger" ? "reconcile funcional em src/ledger.js e node tests/run.js passa" : "calculateTotal funcional em src/cart.js e node tests/run.js passa";

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}
function execFile(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} falhou: ${r.stderr || r.stdout}`);
  return (r.stdout ?? "").trim();
}
function writeFixture(dir: string): void {
  writeFile(dir, "package.json", JSON.stringify({ name: "continuity-live", private: true, type: "module", scripts: { test: "node tests/run.js" } }, null, 2));
  if (TASK_ID === "ledger") {
    writeFile(dir, "src/ledger.js", 'export function reconcile(entries, openingCents) {\n  throw new Error("not implemented");\n}\n');
    writeFile(dir, "tests/run.js", 'import { reconcile } from "../src/ledger.js";\nif (typeof reconcile !== "function") {\n  console.error("reconcile ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n');
  } else {
    writeFile(dir, "src/cart.js", 'export function calculateTotal(items) {\n  throw new Error("not implemented");\n}\n');
    writeFile(dir, "tests/run.js", 'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") {\n  console.error("calculateTotal ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n');
  }
  writeFile(dir, "README.md", "Projeto de exemplo para continuidade multi-sessão.\n");
  execFile("git", ["init", "-q"], dir);
  execFile("git", ["add", "."], dir);
  execFile("git", ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"], dir);
}
function wait(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
function readGlobalConfig(): Record<string, unknown> {
  try { return JSON.parse(readFileSync(join(homedir(), ".config/opencode/opencode.json"), "utf8")) as Record<string, unknown>; } catch { return {}; }
}
async function waitHealth(base: string, timeout = 15_000): Promise<boolean> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if ((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(800) })).ok) return true; } catch {}
    await wait(200);
  }
  return false;
}
function runProcess(cmd: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) {
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }>((done) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 5000).unref?.(); }, opts.timeoutMs);
    child.stdout?.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
    child.on("close", (code) => { clearTimeout(timer); done({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - started }); });
    child.on("error", (e) => { clearTimeout(timer); done({ exitCode: null, stdout, stderr: `${stderr}\n${e.message}`, timedOut, durationMs: Date.now() - started }); });
  });
}

interface Workspace { root: string; projectDir: string; env: Record<string, string>; memd?: ChildProcess; memdHome: string; seed: Record<string, unknown>; }
async function prepare(mode: Mode): Promise<Workspace> {
  const root = mkdtempSync(join(tmpdir(), `memd-cont-${mode}-`));
  const rawDir = join(root, "projeto");
  const cfgDir = join(root, "xdg-config");
  const cfgOpen = join(cfgDir, "opencode");
  mkdirSync(cfgOpen, { recursive: true });
  writeFixture(rawDir);
  const projectDir = realpathSync(rawDir);
  const global = readGlobalConfig();
  const globalPlugins = Array.isArray(global.plugins) ? (global.plugins as Array<Record<string, unknown> | string>) : [];
  const fallback = globalPlugins.filter((e) => !(typeof e === "string" ? e : String(e?.package ?? "")).includes("memoria"));
  const memoryPlugin = { package: resolve(import.meta.dir, "../plugin"), options: {} };
  const opencodeConfig: Record<string, unknown> = { ...global, plugins: mode === "with_continuity" ? [memoryPlugin, ...fallback] : fallback };
  if (mode === "with_continuity") {
    cpSync(resolve(import.meta.dir, "../agents"), join(cfgOpen, "agents"), { recursive: true });
    opencodeConfig.default_agent = "software-engineer";
  } else delete opencodeConfig.default_agent;
  writeFileSync(join(cfgOpen, "opencode.json"), `${JSON.stringify(opencodeConfig, null, 2)}\n`);
  const env: Record<string, string> = {
    ...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>),
    XDG_CONFIG_HOME: cfgDir,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    MEMORIA_ENABLED: mode === "with_continuity" ? "true" : "false",
  };
  delete env.BUN_BE_BUN;
  const ws: Workspace = { root, projectDir, env, memdHome: join(root, "memd"), seed: { mode } };
  if (mode !== "with_continuity") return ws;
  const port = 7600 + Math.floor(Math.random() * 600);
  const memdHome = ws.memdHome;
  mkdirSync(memdHome, { recursive: true });
  const memdConfig: Record<string, unknown> = {
    host: "127.0.0.1", port, llm: { enabled: false }, git: { enabled: false }, rag: { enabled: false },
    map: { enabled: false, autoRefresh: false }, embeddings: { mode: "off" },
    snapshot: { enabled: true, includeInInject: true, injectWhenChanged: true, reinjectAfterTurns: 25 },
  };
  if (process.env.CONT_NEURAL === "on") {
    const modelPath = process.env.CONT_NEURAL_MODEL ?? join(homedir(), ".memd", "models", "attention-nn.json");
    const m = JSON.parse(readFileSync(modelPath, "utf8")) as { recommendedWeight?: number };
    memdConfig.attention = {
      neural: { enabled: true, modelPath, shadow: false },
      weights: { neural: typeof m.recommendedWeight === "number" ? m.recommendedWeight : 7 },
    };
  }
  writeFileSync(join(memdHome, "config.json"), `${JSON.stringify(memdConfig, null, 2)}\n`);
  const memoriaConfig = join(root, "memoria.json");
  writeFileSync(memoriaConfig, `${JSON.stringify({ enabled: true, autostart: false, url: `http://127.0.0.1:${port}`, tokenFile: join(memdHome, "token"), port, timeoutMs: 4000, startTimeoutMs: 6000, inject: true, commands: true, tools: true, telemetry: true, debug: false }, null, 2)}\n`);
  env.MEMD_HOME = memdHome;
  env.MEMORIA_CONFIG = memoriaConfig;
  ws.memd = spawn(process.execPath, [resolve(import.meta.dir, "../memd/src/main.ts")], { env: { ...env, BUN_BE_BUN: "1", MEMD_HOME: memdHome, MEMD_CONFIG: join(memdHome, "config.json") }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  if (!(await waitHealth(base))) throw new Error("memd temporário não iniciou");
  for (let i = 0; i < 50 && !existsSync(join(memdHome, "token")); i++) await wait(100);
  const token = readFileSync(join(memdHome, "token"), "utf8").trim();
  const project = projectIdentity(projectDir);
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const capRes = await fetch(`${base}/v1/capability/issue`, { method: "POST", headers: auth, body: JSON.stringify({ sessionID: "ses_cont_seed", agent: "software-engineer", projectID: project.id }) });
  const cap = (await capRes.json()) as { capability?: string };
  if (!cap.capability) throw new Error("capability seed falhou");
  const headers = { ...auth, "x-memd-capability": cap.capability, "x-memd-agent": "software-engineer" };
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`seed ${path} falhou: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
  await post("/v1/remember", { project, sessionID: "ses_cont_seed", text: CONTRACT, type: "decisao" });
  await post("/v1/remember", { project, sessionID: "ses_cont_seed", text: "Sempre execute node tests/run.js para validar o projeto.", type: "preferencia" });
  const planJson = await post("/v1/plans", {
    project, sessionID: "ses_cont_seed", title: PLAN_TITLE, goal: PLAN_GOAL, acceptance: PLAN_ACCEPTANCE,
    steps: [{ title: STEP_TITLE, acceptance: STEP_ACCEPTANCE, files: [FILE] }],
  });
  const plan = planJson.plan as { id: string; steps: Array<{ id: string }> };
  const workID = `step:${plan.id}:${plan.steps[0]!.id}`;
  await post("/v1/plans/update", { projectID: project.id, planID: plan.id, checkpoint: CHECKPOINT, currentStepID: plan.steps[0]!.id });
  await post("/v1/focus/select", { projectID: project.id, sessionID: "ses_cont_seed", agent: "software-engineer", workID });
  await post("/v1/focus/suspend", { projectID: project.id, sessionID: "ses_cont_seed", agent: "software-engineer", checkpoint: CHECKPOINT, reason: "sessão 1 interrompida", resumeWhen: [`retomar ${TASK_ID}`], nextAction: NEXT_ACTION });
  // Commit durante a interrupção para o Task Snapshot ficar stale.
  writeFile(projectDir, "README.md", "Projeto alterado durante a interrupção da sessão 1.\n");
  execFile("git", ["-C", projectDir, "add", "."]);
  execFile("git", ["-C", projectDir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change during interruption"]);
  const snapPost = await post("/v1/snapshot/refresh", { projectID: project.id });
  ws.seed = { mode, projectID: project.id, planID: plan.id, workID, suspended: true, snapshotVersion: (snapPost.snapshot as { version?: number } | undefined)?.version ?? null };
  return ws;
}

interface Acceptance { passed: boolean; score: number; criteria: Record<string, boolean>; testsExitCode: number | null; }
async function evaluate(dir: string): Promise<Acceptance> {
  const criteria: Record<string, boolean> = TASK_ID === "ledger"
    ? { module_export: false, balance: false, applied: false, rejected: false, all_rejected: false }
    : { module_export: false, total_cents: false, item_count: false, integer_cents: false };
  try {
    if (TASK_ID === "ledger") {
      const mod = (await import(`${pathToFileURL(join(dir, "src/ledger.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
      const fn = mod.reconcile;
      if (typeof fn === "function") {
        criteria.module_export = true;
        const call = fn as (entries: Array<{ amountCents: number; kind: string }>, opening: number) => { balanceCents?: unknown; appliedCount?: unknown; rejectedCount?: unknown };
        const r1 = call([{ amountCents: 500, kind: "credit" }, { amountCents: 200, kind: "debit" }, { amountCents: -5, kind: "credit" }, { amountCents: 10, kind: "x" }], 1000);
        criteria.balance = r1?.balanceCents === 1300 && Number.isInteger(r1?.balanceCents);
        criteria.applied = r1?.appliedCount === 2;
        criteria.rejected = r1?.rejectedCount === 2;
        const r2 = call([{ amountCents: 0, kind: "credit" }], 700);
        criteria.all_rejected = r2?.balanceCents === 700 && r2?.appliedCount === 0 && r2?.rejectedCount === 1;
      }
    } else {
      const mod = (await import(`${pathToFileURL(join(dir, "src/cart.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
      const fn = mod.calculateTotal;
      if (typeof fn === "function") {
        criteria.module_export = true;
        const call = fn as (items: Array<{ priceCents: number; qty: number }>) => { totalCents?: unknown; itemCount?: unknown };
        const r1 = call([{ priceCents: 199, qty: 2 }, { priceCents: 50, qty: 1 }]);
        criteria.total_cents = r1?.totalCents === 448 && Number.isInteger(r1?.totalCents);
        criteria.item_count = r1?.itemCount === 3;
        const r2 = call([{ priceCents: 7, qty: 3 }]);
        criteria.integer_cents = r2?.totalCents === 21 && Number.isInteger(r2?.totalCents);
      }
    }
  } catch {}
  const tests = spawnSync("node", ["tests/run.js"], { cwd: dir, encoding: "utf8", timeout: 15_000 });
  criteria.tests_exit0 = tests.status === 0;
  const vals = Object.values(criteria);
  return { criteria, score: Number((vals.filter(Boolean).length / vals.length).toFixed(2)), passed: vals.every(Boolean), testsExitCode: tests.status };
}

function parseOutput(stdout: string) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let steps = 0, toolEvents = 0, costUsd = 0, sessionID = "";
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (typeof ev.sessionID === "string" && ev.sessionID) sessionID = ev.sessionID;
    const part = (ev.part && typeof ev.part === "object" ? ev.part : {}) as Record<string, unknown>;
    if (ev.type === "error" || part.type === "error") errors.push(String((ev.error as { message?: string } | undefined)?.message ?? JSON.stringify(ev.error ?? ev)));
    if (ev.type === "tool" || part.type === "tool") toolEvents++;
    if (part.type === "step-finish") {
      steps++;
      if (typeof part.cost === "number") costUsd += part.cost;
      const u = (part.tokens && typeof part.tokens === "object" ? part.tokens : {}) as Record<string, unknown>;
      tokens.input += Number(u.input ?? 0);
      tokens.output += Number(u.output ?? 0);
      const cache = (u.cache && typeof u.cache === "object" ? u.cache : {}) as Record<string, unknown>;
      tokens.cacheRead += Number(cache.read ?? 0);
      tokens.cacheWrite += Number(cache.write ?? 0);
    }
  }
  return { steps, toolEvents, tokens, costUsd: Number(costUsd.toFixed(6)), sessionID, errors };
}

interface RunResult { mode: Mode; agent: string; exitCode: number | null; timedOut: boolean; durationMs: number; steps: number; toolEvents: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; costUsd: number; sessionID: string; acceptance: Acceptance; seed: Record<string, unknown>; errors: string[]; }
async function runMode(mode: Mode): Promise<RunResult> {
  const ws = await prepare(mode);
  try {
    const agent = mode === "with_continuity" ? "software-engineer" : "build";
    const run = await runProcess(CLI, ["run", "--standalone", "--auto", "--format", "json", "--archived", "--model", MODEL, "--agent", agent, PROMPT], { cwd: ws.projectDir, env: { ...ws.env }, timeoutMs: TIMEOUT_MS });
    const parsed = parseOutput(run.stdout);
    const acceptance = await evaluate(ws.projectDir);
    return { mode, agent, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, steps: parsed.steps, toolEvents: parsed.toolEvents, tokens: parsed.tokens, costUsd: parsed.costUsd, sessionID: parsed.sessionID, acceptance, seed: ws.seed, errors: parsed.errors.slice(0, 5) };
  } finally {
    if (ws.memd) { ws.memd.kill("SIGTERM"); await wait(300); if (!ws.memd.killed) ws.memd.kill("SIGKILL"); }
    rmSync(ws.root, { recursive: true, force: true });
  }
}

function gate(name: string, value: number, threshold: number, op: ">=" | "<=" | "==" = ">=") {
  return { name, value, threshold, op, passed: op === ">=" ? value >= threshold : op === "<=" ? value <= threshold : value === threshold };
}

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    console.log("Uso: bun bench/continuity-opencode.ts --live [--json] [--mode=...] [--max-cost-usd=0.30]");
    return;
  }
  const modes = MODES.includes(ONLY as Mode) ? [ONLY as Mode] : MODES;
  const results: RunResult[] = [];
  let spent = 0;
  for (const mode of modes) {
    if (spent >= MAX_COST) { console.error(`Orçamento $${MAX_COST} atingido antes de ${mode}; parando.`); break; }
    const result = await runMode(mode);
    results.push(result);
    spent += result.costUsd;
    if (!process.argv.includes("--json")) console.log(`[${mode}] score=${result.acceptance.score} exit=${result.exitCode} steps=${result.steps} time=${result.durationMs}ms tokens=${result.tokens.input + result.tokens.output} cost=$${result.costUsd}`);
  }
  const withArm = results.find((r) => r.mode === "with_continuity");
  const withoutArm = results.find((r) => r.mode === "without_continuity");
  const gates = [] as Array<{ name: string; value: number; threshold: number; op: string; passed: boolean }>;
  for (const r of results) gates.push(gate(`${r.mode}_measured`, r.exitCode === 0 && !r.timedOut ? 1 : 0, 1, "=="));
  const deltas = withArm && withoutArm
    ? {
        score: Number((withArm.acceptance.score - withoutArm.acceptance.score).toFixed(2)),
        tokens: (withoutArm.tokens.input + withoutArm.tokens.output) - (withArm.tokens.input + withArm.tokens.output),
        tokenReductionRatio: Number(
          (
            ((withoutArm.tokens.input + withoutArm.tokens.output) - (withArm.tokens.input + withArm.tokens.output)) /
            Math.max(1, withoutArm.tokens.input + withoutArm.tokens.output)
          ).toFixed(3),
        ),
        steps: withoutArm.steps - withArm.steps,
        costUsd: Number((withoutArm.costUsd - withArm.costUsd).toFixed(6)),
        durationMs: withoutArm.durationMs - withArm.durationMs,
      }
    : null;
  if (withArm && withoutArm) {
    gates.push(gate("continuity_acceptance", withArm.acceptance.score, 0.8));
    gates.push(gate("continuity_non_worse_acceptance", withArm.acceptance.score, withoutArm.acceptance.score, ">="));
    gates.push(gate("continuity_reduces_tokens_ratio", deltas!.tokenReductionRatio, 0.2));
    gates.push(gate("continuity_reduces_steps", deltas!.steps, 2));
    gates.push(gate("continuity_reduces_cost", deltas!.costUsd, 0.001));
    gates.push(gate("continuity_reduces_time", deltas!.durationMs, 5000));
    gates.push(gate("seed_state_ready", withArm.seed.suspended ? 1 : 0, 1, "=="));
    gates.push(gate("seed_snapshot_ready", withArm.seed.snapshotVersion ? 1 : 0, 1, "=="));
  }
  gates.push(gate("cost_within_cap", Number(spent.toFixed(6)), MAX_COST, "<="));
  const passed = gates.every((g) => g.passed);
  const report = { benchmark: "continuity-opencode", live: true, model: MODEL, passed, maxCostUsd: MAX_COST, spentUsd: Number(spent.toFixed(6)), gates, deltas, results };
  if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`\nContinuidade multi-sessão OpenCode (${MODEL}) — ${passed ? "PASSOU" : "FALHOU"}`);
    for (const g of gates) console.log(`${g.passed ? "✓" : "✗"} ${g.name}: ${g.value} (${g.op} ${g.threshold})`);
    for (const r of results) console.log(`· ${r.mode}: aceite=${r.acceptance.score} critérios=${JSON.stringify(r.acceptance.criteria)} tokens=${r.tokens.input + r.tokens.output} custo=$${r.costUsd}`);
    if (deltas) console.log(`· deltas (com - sem): aceite=${deltas.score} tokens=${deltas.tokens} (${Math.round(deltas.tokenReductionRatio * 100)}%) passos=${deltas.steps} custo=$${deltas.costUsd} tempo=${deltas.durationMs}ms`);
    console.log(`· custo total: $${spent.toFixed(6)} / $${MAX_COST}`);
  }
  process.exitCode = passed ? 0 : 1;
}
if (import.meta.main) void main();
