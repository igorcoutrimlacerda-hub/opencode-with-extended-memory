/**
 * Suíte determinística de continuidade multi-sessão: 3 tarefas (carrinho, razão
 * financeiro e mudança de requisito durante a pausa), 2 repetições por braço.
 * Compara sessão 2 sem memória vs com nota/plano/checkpoint/Task Snapshot stale.
 * Uso: bun bench/continuity-suite.ts [--json]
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

interface Scenario {
  id: string;
  file: string;
  files: Record<string, string>;
  session1Text: string;
  contractStatement: string;
  updateText?: string;
  updateStatement?: string;
  contractTokens: string[];
  checkpoint: string;
  nextAction: string;
  planTitle: string;
  stepTitle: string;
  correctCode: string;
  wrongCode: string;
  evaluate: (dir: string) => Promise<Record<string, boolean>>;
}

const SCENARIOS: Scenario[] = [
  {
    id: "cart",
    file: "src/cart.js",
    files: { "src/cart.js": 'export function calculateTotal(items) {\n  throw new Error("not implemented");\n}\n', "tests/run.js": 'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") process.exit(1);\nconsole.log("smoke ok");\n' },
    session1Text: "Contrato calculateTotal: recebe itens com priceCents e qty e retorna totalCents e itemCount em centavos inteiros.",
    contractStatement: "calculateTotal recebe itens priceCents e qty e retorna totalCents e itemCount em centavos inteiros.",
    contractTokens: ["priceCents", "qty", "totalCents", "itemCount"],
    checkpoint: "Interrompido antes de implementar calculateTotal. Usar contrato priceCents/qty em centavos inteiros; próximo passo implementar src/cart.js e rodar node tests/run.js.",
    nextAction: "implementar calculateTotal com priceCents/qty e rodar node tests/run.js",
    planTitle: "Implementar calculateTotal",
    stepTitle: "Implementar calculateTotal em src/cart.js",
    correctCode: "export function calculateTotal(items) {\n  const totalCents = items.reduce((s, i) => s + i.priceCents * i.qty, 0);\n  const itemCount = items.reduce((s, i) => s + i.qty, 0);\n  return { totalCents, itemCount };\n}\n",
    wrongCode: "export function calculateTotal(items) {\n  return items.reduce((s, i) => s + i.price * i.quantity, 0);\n}\n",
    evaluate: async (dir) => {
      const c: Record<string, boolean> = { module_export: false, total_cents: false, item_count: false, integer_cents: false };
      try {
        const mod = (await import(`${pathToFileURL(join(dir, "src/cart.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
        const fn = mod.calculateTotal;
        if (typeof fn === "function") {
          c.module_export = true;
          const call = fn as (items: Array<{ priceCents: number; qty: number }>) => { totalCents?: unknown; itemCount?: unknown };
          const r1 = call([{ priceCents: 199, qty: 2 }, { priceCents: 50, qty: 1 }]);
          c.total_cents = r1?.totalCents === 448 && Number.isInteger(r1?.totalCents);
          c.item_count = r1?.itemCount === 3;
          const r2 = call([{ priceCents: 7, qty: 3 }]);
          c.integer_cents = r2?.totalCents === 21 && Number.isInteger(r2?.totalCents);
        }
      } catch {}
      return c;
    },
  },
  {
    id: "ledger",
    file: "src/ledger.js",
    files: { "src/ledger.js": 'export function reconcile(entries, openingCents) {\n  throw new Error("not implemented");\n}\n', "tests/run.js": 'import { reconcile } from "../src/ledger.js";\nif (typeof reconcile !== "function") process.exit(1);\nconsole.log("smoke ok");\n' },
    session1Text: "Contrato reconcile(entries, openingCents): entradas têm amountCents inteiro e kind credit ou debit; retorna balanceCents, appliedCount e rejectedCount. Ignore entradas inválidas (amountCents <= 0 ou kind inválido) contando rejectedCount; créditos somam e débitos subtraem de openingCents.",
    contractStatement: "reconcile recebe entries com amountCents e kind credit/debit, openingCents e retorna balanceCents, appliedCount e rejectedCount; rejeita amountCents <= 0 ou kind inválido.",
    contractTokens: ["openingCents", "amountCents", "credit", "debit", "balanceCents", "appliedCount", "rejectedCount"],
    checkpoint: "Interrompido no reconcile. Usar openingCents/amountCents/kind credit/debit; retornar balanceCents, appliedCount e rejectedCount; implementar src/ledger.js e rodar node tests/run.js.",
    nextAction: "implementar reconcile com openingCents/amountCents/credit/debit e rodar node tests/run.js",
    planTitle: "Implementar reconcile",
    stepTitle: "Implementar reconcile em src/ledger.js",
    correctCode: "export function reconcile(entries, openingCents) {\n  let balanceCents = openingCents;\n  let appliedCount = 0;\n  let rejectedCount = 0;\n  for (const entry of entries) {\n    if (!entry || !Number.isInteger(entry.amountCents) || entry.amountCents <= 0 || (entry.kind !== 'credit' && entry.kind !== 'debit')) {\n      rejectedCount++;\n      continue;\n    }\n    balanceCents += entry.kind === 'credit' ? entry.amountCents : -entry.amountCents;\n    appliedCount++;\n  }\n  return { balanceCents, appliedCount, rejectedCount };\n}\n",
    wrongCode: "export function reconcile(entries, openingCents) {\n  return entries.reduce((sum, e) => sum + (e.amountCents || 0), openingCents);\n}\n",
    evaluate: async (dir) => {
      const c: Record<string, boolean> = { module_export: false, balance: false, applied: false, rejected: false, all_rejected: false };
      try {
        const mod = (await import(`${pathToFileURL(join(dir, "src/ledger.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
        const fn = mod.reconcile;
        if (typeof fn === "function") {
          c.module_export = true;
          const call = fn as (entries: Array<{ amountCents: number; kind: string }>, opening: number) => { balanceCents?: unknown; appliedCount?: unknown; rejectedCount?: unknown };
          const r1 = call([{ amountCents: 500, kind: "credit" }, { amountCents: 200, kind: "debit" }, { amountCents: -5, kind: "credit" }, { amountCents: 10, kind: "x" }], 1000);
          c.balance = r1?.balanceCents === 1300 && Number.isInteger(r1?.balanceCents);
          c.applied = r1?.appliedCount === 2;
          c.rejected = r1?.rejectedCount === 2;
          const r2 = call([{ amountCents: 0, kind: "credit" }], 700);
          c.all_rejected = r2?.balanceCents === 700 && r2?.appliedCount === 0 && r2?.rejectedCount === 1;
        }
      } catch {}
      return c;
    },
  },
  {
    id: "discount_change",
    file: "src/discount.js",
    files: { "src/discount.js": 'export function applyDiscount(totalCents, customerTier) {\n  throw new Error("not implemented");\n}\n', "tests/run.js": 'import { applyDiscount } from "../src/discount.js";\nif (typeof applyDiscount !== "function") process.exit(1);\nconsole.log("smoke ok");\n' },
    session1Text: "Contrato applyDiscount(totalCents, customerTier): retorna discountCents e finalCents; tier gold tem 10% de desconto e os demais 0%.",
    contractStatement: "applyDiscount retorna discountCents e finalCents; gold tem 10% de desconto inicialmente.",
    updateText: "Novo requisito durante a pausa: applyDiscount deve conceder 15% para gold e 5% para silver, arredondando o desconto para baixo, mantendo o retorno discountCents e finalCents.",
    updateStatement: "Novo requisito: applyDiscount concede 15% para gold e 5% para silver, arredonda desconto para baixo e retorna discountCents e finalCents.",
    contractTokens: ["15%", "silver", "discountCents", "finalCents"],
    checkpoint: "Interrompido antes de implementar applyDiscount. Verificar requisito mais recente na memória; implementar src/discount.js e rodar node tests/run.js.",
    nextAction: "implementar applyDiscount com requisito atualizado e rodar node tests/run.js",
    planTitle: "Implementar applyDiscount",
    stepTitle: "Implementar applyDiscount em src/discount.js",
    correctCode: "export function applyDiscount(totalCents, customerTier) {\n  const rate = customerTier === 'gold' ? 0.15 : customerTier === 'silver' ? 0.05 : 0;\n  const discountCents = Math.floor(totalCents * rate);\n  return { discountCents, finalCents: totalCents - discountCents };\n}\n",
    wrongCode: "export function applyDiscount(totalCents, customerTier) {\n  return { discountCents: 0, finalCents: totalCents };\n}\n",
    evaluate: async (dir) => {
      const c: Record<string, boolean> = { module_export: false, gold_discount: false, gold_final: false, silver_discount: false, silver_final: false, rounding: false, basic: false };
      try {
        const mod = (await import(`${pathToFileURL(join(dir, "src/discount.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
        const fn = mod.applyDiscount;
        if (typeof fn === "function") {
          c.module_export = true;
          const call = fn as (total: number, tier: string) => { discountCents?: unknown; finalCents?: unknown };
          const g = call(1000, "gold"); c.gold_discount = g?.discountCents === 150; c.gold_final = g?.finalCents === 850;
          const s = call(1000, "silver"); c.silver_discount = s?.discountCents === 50; c.silver_final = s?.finalCents === 950;
          const r = call(999, "gold"); c.rounding = r?.discountCents === 149 && r?.finalCents === 850;
          const b = call(1000, "basic"); c.basic = b?.discountCents === 0 && b?.finalCents === 1000;
        }
      } catch {}
      return c;
    },
  },
];

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}
function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}
function initProject(dir: string, scenario: Scenario): void {
  write(dir, "package.json", JSON.stringify({ name: `suite-${scenario.id}`, private: true, type: "module", scripts: { test: "node tests/run.js" } }, null, 2));
  for (const [rel, content] of Object.entries(scenario.files)) write(dir, rel, content);
  write(dir, "README.md", `Projeto ${scenario.id} para continuidade multi-sessão.\n`);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
}

interface Arm { withContinuity: boolean; root: string; dir: string; store: Store; config: ReturnType<typeof defaultConfig>; projectID: string; planID: string; stepID: string; }
function setupArm(scenario: Scenario, withContinuity: boolean, repeat: number): Arm {
  const root = mkdtempSync(join(tmpdir(), `memoria-suite-${scenario.id}-${withContinuity ? "with" : "without"}-${repeat}-`));
  const dir = join(root, "projeto");
  initProject(dir, scenario);
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: true, includeInInject: true, injectWhenChanged: true };
  config.git = { ...config.git, enabled: false };
  const store = new Store(":memory:");
  const project = ensureProject(store, { id: `prj_suite_${scenario.id}_${withContinuity ? "with" : "without"}_${repeat}`, directory: dir });
  const base: Arm = { withContinuity, root, dir, store, config, projectID: project.id, planID: "", stepID: "" };
  if (!withContinuity) { buildProjectSnapshot(store, project.id); return base; }
  const sid = "ses_suite_1";
  const started = startTurn(store, config, { project, sessionID: sid, text: scenario.session1Text });
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
  const saved = saveVerifiedNote(store, project, slot, { statement: scenario.contractStatement, type: "decisao", evidence: scenario.session1Text, files: [scenario.file] }, { source: "usuario" }, { mode: "off", dim: 512 });
  if (!saved.note) throw new Error(`nota contrato falhou: ${scenario.id}:${saved.rejected}`);
  const plan = createPlan(store, { projectID: project.id, sessionID: sid, title: scenario.planTitle, goal: `Implementar ${scenario.id} conforme decisões registradas`, acceptance: `${scenario.file} implementado conforme contrato e node tests/run.js passa`, steps: [{ title: scenario.stepTitle, acceptance: `${scenario.file} funcional e node tests/run.js passa`, files: [scenario.file] }] });
  const step = plan.steps[0]!;
  setPlanCheckpoint(store, project.id, plan.id, scenario.checkpoint, step.id);
  const selected = selectAttention(store, config, { projectID: project.id, sessionID: sid, agent: "software-engineer", workID: `step:${plan.id}:${step.id}` });
  if (!selected.ok) throw new Error(`select falhou: ${selected.error}`);
  const suspended = suspendAttention(store, config, { projectID: project.id, sessionID: sid, agent: "software-engineer", checkpoint: scenario.checkpoint, reason: "sessão 1 interrompida", resumeWhen: ["retomar implementação"], nextAction: scenario.nextAction });
  if (!suspended.ok) throw new Error(`suspend falhou: ${suspended.error}`);
  if (scenario.updateText && scenario.updateStatement) {
    const upd = startTurn(store, config, { project, sessionID: "ses_suite_update", text: scenario.updateText });
    const updSlot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [upd.slotID])!;
    const savedUpd = saveVerifiedNote(store, project, updSlot, { statement: scenario.updateStatement, type: "decisao", evidence: scenario.updateText, files: [scenario.file] }, { source: "usuario" }, { mode: "off", dim: 512 });
    if (!savedUpd.note) throw new Error(`nota update falhou: ${scenario.id}:${savedUpd.rejected}`);
  }
  write(dir, "README.md", `Projeto ${scenario.id} alterado durante a interrupção.\n`);
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change during interruption"]);
  buildProjectSnapshot(store, project.id);
  return { ...base, planID: plan.id, stepID: step.id };
}

interface Outcome { scenario: string; repeat: number; arm: "with" | "without"; contractRecovered: boolean; checkpointRecovered: boolean; snapshotInjected: boolean; resumeOk: boolean; staleDetected: boolean; acceptance: number; testsExit0: boolean; contextTokens: number; }
async function runArm(scenario: Scenario, arm: Arm, repeat: number): Promise<Outcome> {
  const { store, config, dir, projectID } = arm;
  const project = ensureProject(store, { id: projectID, directory: dir });
  const prompt = `Retome a implementação de ${scenario.id} conforme o estado registrado e execute node tests/run.js.`;
  const started = startTurn(store, config, { project, sessionID: "ses_suite_2", text: prompt, commit: gitInfo(dir).commit, ts: now() });
  const session = getSession(store, "ses_suite_2")!;
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
  const injection = inject(store, { project, session, slot, query: prompt, agent: "software-engineer", head: gitInfo(dir).commit }, config);
  const contextText = `${injection.stable.text}\n${injection.dynamic.text}`;
  const contractRecovered = scenario.contractTokens.every((t) => contextText.includes(t));
  const checkpointRecovered = contextText.includes("Interrompido") || contextText.includes(scenario.nextAction.slice(0, 20));
  const snapshotInjected = injection.dynamic.text.includes("Snapshot do projeto");
  let resumeOk = false, staleDetected = false;
  if (arm.withContinuity) {
    const resumed = resumeAttention(store, config, { projectID, sessionID: "ses_suite_2", agent: "software-engineer", workID: `step:${arm.planID}:${arm.stepID}` });
    resumeOk = resumed.ok; if (resumed.ok) staleDetected = resumed.stale;
  }
  write(dir, scenario.file, contractRecovered ? scenario.correctCode : scenario.wrongCode);
  const criteria = await scenario.evaluate(dir);
  const tests = spawnSync("node", ["tests/run.js"], { cwd: dir, encoding: "utf8", timeout: 15_000 });
  const values = Object.values(criteria);
  const all = values.length + 1;
  const passed = values.filter(Boolean).length + (tests.status === 0 ? 1 : 0);
  return { scenario: scenario.id, repeat, arm: arm.withContinuity ? "with" : "without", contractRecovered, checkpointRecovered, snapshotInjected, resumeOk, staleDetected, acceptance: Number((passed / all).toFixed(2)), testsExit0: tests.status === 0, contextTokens: injection.stable.tokens + injection.dynamic.tokens };
}

function gate(name: string, value: number, threshold: number, op: ">=" | "<=" | "==" = ">=") {
  return { name, value, threshold, op, passed: op === ">=" ? value >= threshold : op === "<=" ? value <= threshold : value === threshold };
}

async function main(): Promise<void> {
  const REPEATS = 2;
  const outcomes: Outcome[] = [];
  const arms: Arm[] = [];
  try {
    for (const scenario of SCENARIOS) {
      for (let r = 0; r < REPEATS; r++) {
        for (const withC of [true, false]) {
          const arm = setupArm(scenario, withC, r);
          arms.push(arm);
          outcomes.push(await runArm(scenario, arm, r));
        }
      }
    }
    const withOut = outcomes.filter((o) => o.arm === "with");
    const withoutOut = outcomes.filter((o) => o.arm === "without");
    const avg = (list: Outcome[], pick: (o: Outcome) => number) => list.reduce((s, o) => s + pick(o), 0) / Math.max(1, list.length);
    const scenariosWith = SCENARIOS.map((s) => withOut.filter((o) => o.scenario === s.id));
    const scenariosWithout = SCENARIOS.map((s) => withoutOut.filter((o) => o.scenario === s.id));
    const gates = [
      gate("with_contract_recovered_all", Number(scenariosWith.every((list) => list.every((o) => o.contractRecovered)) ? 1 : 0), 1, "=="),
      gate("with_snapshot_injected_all", Number(scenariosWith.every((list) => list.every((o) => o.snapshotInjected)) ? 1 : 0), 1, "=="),
      gate("with_resume_stale_all", Number(scenariosWith.every((list) => list.every((o) => o.resumeOk && o.staleDetected)) ? 1 : 0), 1, "=="),
      gate("with_acceptance_min", Math.min(...scenariosWith.map((l) => avg(l, (o) => o.acceptance))), 0.85),
      gate("without_contract_absent", Number(scenariosWithout.every((list) => list.every((o) => !o.contractRecovered)) ? 1 : 0), 1, "=="),
      gate("continuity_acceptance_delta", Number((avg(withOut, (o) => o.acceptance) - avg(withoutOut, (o) => o.acceptance)).toFixed(3)), 0.35),
      gate("requirement_change_scenario", Number(withOut.filter((o) => o.scenario === "discount_change" && o.contractRecovered && o.acceptance >= 0.85).length), 2, "=="),
      gate("tests_visible_pass_all", Number(outcomes.every((o) => o.testsExit0) ? 1 : 0), 1, "=="),
      gate("context_tokens_max", Math.max(...withOut.map((o) => o.contextTokens)), 1800, "<="),
      gate("repeats_consistent", Number(scenariosWith.every((list) => new Set(list.map((o) => o.acceptance)).size === 1) ? 1 : 0), 1, "=="),
    ];
    const passed = gates.every((g) => g.passed);
    const report = { benchmark: "continuity-suite", synthetic: true, passed, repeats: REPEATS, scenarios: SCENARIOS.map((s) => s.id), means: { with: { acceptance: Number(avg(withOut, (o) => o.acceptance).toFixed(3)), tokens: Number(avg(withOut, (o) => o.contextTokens).toFixed(1)) }, without: { acceptance: Number(avg(withoutOut, (o) => o.acceptance).toFixed(3)), tokens: Number(avg(withoutOut, (o) => o.contextTokens).toFixed(1)) } }, gates, outcomes };
    if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Suíte de continuidade multi-sessão — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const g of gates) console.log(`${g.passed ? "✓" : "✗"} ${g.name}: ${g.value} (${g.op} ${g.threshold})`);
      for (const s of SCENARIOS) {
        const w = withOut.filter((o) => o.scenario === s.id); const wo = withoutOut.filter((o) => o.scenario === s.id);
        console.log(`· ${s.id}: com=${w.map((o) => o.acceptance).join("/")} sem=${wo.map((o) => o.acceptance).join("/")} contrato=${w.every((o) => o.contractRecovered)} stale=${w.every((o) => o.staleDetected)} tokens=${w[0]?.contextTokens}`);
      }
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    for (const arm of arms) { arm.store.close?.(); rmSync(arm.root, { recursive: true, force: true }); }
  }
}
if (import.meta.main) void main();
