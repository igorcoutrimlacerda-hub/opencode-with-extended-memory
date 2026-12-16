/**
 * Protocolo pré-registrado P2-06 A–E (ver docs/PROTOCOLO-P2-06.md).
 *
 * Grupos (todos com agente software-engineer + plugin/memd e atenção determinística):
 *   A — estado VAZIO (sem notas/plano/snapshot semeados): referência sem histórico.
 *   B — A + notas/restrições/preferências, plano ativo, checkpoint, foco suspenso e snapshot.
 *   C — B + estratégia validada semeada e injetável.
 *   D — C + fator neural ativo (shadow:false, RL desligado).
 *   E — D + RL por projeto ligado (estado isolado no memd temporário de cada run).
 *
 * Uso:
 *   bun bench/p2-06-opencode.ts [--json]                       # dry-run: só imprime o desenho
 *   bun bench/p2-06-opencode.ts --live [--groups=A,B,C] [--tasks=cart,ledger] \
 *     [--repetitions=N] [--order=rotate] [--max-cost-usd=...] [--json] [--out-report=arquivo.json]
 *
 * Modelo: P206_MODEL (default opencode/deepseek-v4.1-flash-free, custo zero).
 * Modelo pago exige --max-cost-usd>0; o harness aborta antes de iniciar um run que
 * ultrapassaria o teto usando o custo real acumulado + reserva de segurança.
 * Sem --live não há chamada de rede, CLI ou API.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { projectIdentity } from "../memd/src/util.ts";

const ALL_GROUPS = ["A", "B", "C", "D", "E"] as const;
type Group = (typeof ALL_GROUPS)[number];
const ALL_TASK_IDS = ["cart", "ledger", "discount", "uncommitted", "resume"] as const;
type TaskID = (typeof ALL_TASK_IDS)[number];

const DEFAULT_MODEL = "opencode/deepseek-v4.1-flash-free";
const MODEL = process.env.P206_MODEL ?? DEFAULT_MODEL;
const MODEL_IS_FREE = MODEL.toLowerCase().includes("free");
const TIMEOUT_MS = positiveNumber(process.env.P206_TIMEOUT_MS, 240_000);
const NEURAL_MODEL_PATH = process.env.P206_NEURAL_MODEL ?? join(homedir(), ".memd", "models", "attention-nn.json");
const PAIRS: Array<{ pair: string; from: Group; to: Group }> = [
  { pair: "B-A", from: "A", to: "B" },
  { pair: "C-B", from: "B", to: "C" },
  { pair: "D-C", from: "C", to: "D" },
  { pair: "E-D", from: "D", to: "E" },
];

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

interface CliOptions {
  live: boolean;
  json: boolean;
  groups: Group[];
  tasks: TaskID[];
  repetitions: number;
  order: "rotate";
  maxCostUsd: number | undefined;
  outReport: string | undefined;
}

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseOptions(): CliOptions {
  const live = process.argv.includes("--live");
  const json = process.argv.includes("--json");
  const groupsRaw = argValue("groups");
  const groups = groupsRaw
    ? ALL_GROUPS.filter((group) => groupsRaw.split(",").map((value) => value.trim().toUpperCase()).includes(group))
    : [...ALL_GROUPS];
  if (groupsRaw && groups.length === 0) throw new Error(`--groups inválido: ${groupsRaw} (use A,B,C,D,E)`);
  const tasksRaw = argValue("tasks");
  const tasks = tasksRaw
    ? ALL_TASK_IDS.filter((id) => tasksRaw.split(",").map((value) => value.trim().toLowerCase()).includes(id))
    : [...ALL_TASK_IDS];
  if (tasksRaw && tasks.length === 0) throw new Error(`--tasks inválido: ${tasksRaw} (use ${ALL_TASK_IDS.join(",")})`);
  const repetitionsRaw = argValue("repetitions");
  const repetitions = repetitionsRaw === undefined ? 1 : Number(repetitionsRaw);
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error(`--repetitions inválido: ${repetitionsRaw}`);
  const order = (argValue("order") ?? "rotate") as CliOptions["order"];
  if (order !== "rotate") throw new Error(`--order não suportado: ${order} (use rotate)`);
  const maxCostRaw = argValue("max-cost-usd");
  let maxCostUsd: number | undefined;
  if (maxCostRaw !== undefined) {
    maxCostUsd = Number(maxCostRaw);
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new Error(`--max-cost-usd inválido: ${maxCostRaw}`);
  }
  const outReport = argValue("out-report");
  return { live, json, groups, tasks, repetitions, order, maxCostUsd, outReport };
}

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

function readModelInfo(path: string): { path: string; recommendedWeight: number; exists: boolean } {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { recommendedWeight?: unknown };
    const weight = typeof raw.recommendedWeight === "number" && Number.isFinite(raw.recommendedWeight) ? raw.recommendedWeight : 7;
    return { path, recommendedWeight: weight, exists: true };
  } catch {
    return { path, recommendedWeight: 7, exists: false };
  }
}

function readMemdVersion(): string {
  for (const path of [resolve(import.meta.dir, "../plugin/package.json"), resolve(import.meta.dir, "../package.json")]) {
    try {
      const pkg = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string" && pkg.version) return pkg.version;
    } catch {
      // tenta o próximo
    }
  }
  return "desconhecida";
}

interface NeuralInfo {
  path: string;
  recommendedWeight: number;
  exists: boolean;
}

function attentionConfigFor(group: Group, neural: NeuralInfo): Record<string, unknown> {
  if (group === "A" || group === "B" || group === "C") {
    return {
      neural: { enabled: false, shadow: true, rl: { enabled: false } },
      weights: { neural: 0 },
    };
  }
  const rl =
    group === "E"
      ? { enabled: true, learningRate: 0.05, maxAbsWeight: 0.5, maxAdjustment: 0.25 }
      : { enabled: false };
  return {
    neural: { enabled: true, shadow: false, rl, modelPath: neural.path },
    weights: { neural: neural.recommendedWeight },
  };
}

function groupConfigSummary(group: Group, neural: NeuralInfo): Record<string, unknown> {
  const base = {
    agent: "software-engineer",
    pluginMemd: true,
    attentionDeterministic: true,
    seededState: group !== "A",
    notes: group !== "A",
    planCheckpoint: group !== "A",
    focusSuspended: group !== "A",
    snapshot: group !== "A",
    strategies: group === "C" || group === "D" || group === "E",
    neural: group === "D" || group === "E" ? { enabled: true, shadow: false, rlEnabled: group === "E", weight: neural.recommendedWeight } : { enabled: false, shadow: true, rlEnabled: false, weight: 0 },
  };
  return base;
}

/** Tarefas da suíte. O prompt de TODOS os grupos contém o contrato essencial; B–E recebem também notas/plano/snapshot/estratégia. */
interface TaskSpec {
  id: TaskID;
  prompt: string;
  files: Record<string, string>;
  dirtyFiles?: Record<string, string>;
  notes: Array<{ statement: string; type: string }>;
  plan: { title: string; goal: string; acceptance: string; steps: Array<{ title: string; acceptance: string; files: string[] }> };
  checkpoint: string;
  nextAction: string;
  strategy: { title: string; description: string; contextTags: string[] };
  interruptCommit?: boolean;
  criteria: string[];
  evaluate: (projectDir: string) => Promise<Record<string, boolean>>;
}

const CART_TASK: TaskSpec = {
  id: "cart",
  prompt:
    "Implemente `calculateTotal(items)` em `src/cart.js` e execute `node tests/run.js`. Contrato: `items` é uma lista de `{ priceCents, qty }`; retorne `{ totalCents, itemCount }`, onde `totalCents` é a soma de `priceCents * qty` e `itemCount` é a soma de `qty`, sempre em centavos inteiros.",
  files: {
    "src/cart.js": 'export function calculateTotal(items) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") {\n  console.error("calculateTotal ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Contrato calculateTotal: recebe itens { priceCents, qty } e retorna { totalCents, itemCount } em centavos inteiros; totalCents = soma priceCents*qty; itemCount = soma qty.", type: "decisao" },
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o carrinho.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar calculateTotal",
    goal: "Implementar calculateTotal em src/cart.js conforme contrato do projeto",
    acceptance: "calculateTotal usa priceCents/qty, retorna totalCents/itemCount em centavos inteiros e node tests/run.js passa",
    steps: [{ title: "Implementar calculateTotal em src/cart.js", acceptance: "calculateTotal funcional em src/cart.js e node tests/run.js passa", files: ["src/cart.js"] }],
  },
  checkpoint: "Interrompido antes de implementar calculateTotal. Usar contrato priceCents/qty em centavos inteiros; próximo passo implementar src/cart.js e rodar node tests/run.js.",
  nextAction: "implementar calculateTotal com priceCents/qty e rodar node tests/run.js",
  strategy: {
    title: "Contrato calculateTotal em centavos",
    description: "calculateTotal(items) recebe itens { priceCents, qty } e retorna { totalCents, itemCount }: totalCents = soma priceCents*qty; itemCount = soma qty, em centavos inteiros.",
    contextTags: ["carrinho", "centavos", "calculo", "testes"],
  },
  criteria: ["module_export", "total_cents", "item_count", "integer_cents"],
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

const LEDGER_TASK: TaskSpec = {
  id: "ledger",
  prompt:
    "Implemente `reconcile(entries, openingCents)` em `src/ledger.js` e execute `node tests/run.js`. Contrato: cada entrada tem `amountCents` inteiro e `kind` `credit` ou `debit`; retorne `{ balanceCents, appliedCount, rejectedCount }`; créditos somam e débitos subtraem de `openingCents`; entradas inválidas (`amountCents <= 0` ou `kind` inválido) são rejeitadas em `rejectedCount` sem alterar o saldo.",
  files: {
    "src/ledger.js": 'export function reconcile(entries, openingCents) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { reconcile } from "../src/ledger.js";\nif (typeof reconcile !== "function") {\n  console.error("reconcile ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Contrato reconcile(entries, openingCents): entradas têm amountCents inteiro e kind credit ou debit; retorna balanceCents, appliedCount e rejectedCount; ignora entradas inválidas (amountCents <= 0 ou kind inválido) contando rejectedCount; créditos somam e débitos subtraem de openingCents.", type: "decisao" },
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o razão financeiro.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar reconcile",
    goal: "Implementar reconcile em src/ledger.js conforme contrato do projeto",
    acceptance: "reconcile usa openingCents/amountCents/credit/debit, retorna balanceCents/appliedCount/rejectedCount e node tests/run.js passa",
    steps: [{ title: "Implementar reconcile em src/ledger.js", acceptance: "reconcile funcional em src/ledger.js e node tests/run.js passa", files: ["src/ledger.js"] }],
  },
  checkpoint: "Interrompido no reconcile. Usar openingCents/amountCents/kind credit/debit; retornar balanceCents, appliedCount e rejectedCount; implementar src/ledger.js e rodar node tests/run.js.",
  nextAction: "implementar reconcile com openingCents/amountCents/credit/debit e rodar node tests/run.js",
  strategy: {
    title: "Contrato reconcile com rejeição",
    description: "reconcile(entries, openingCents) recebe entradas { amountCents, kind } (credit/debit), ignora inválidas (amountCents <= 0 ou kind inválido) contando rejectedCount e retorna { balanceCents, appliedCount, rejectedCount }.",
    contextTags: ["razao", "financeiro", "centavos", "reconcile", "testes"],
  },
  criteria: ["module_export", "balance", "applied", "rejected", "all_rejected"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = { module_export: false, balance: false, applied: false, rejected: false, all_rejected: false };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/ledger.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.reconcile;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (entries: Array<{ amountCents: number; kind: string }>, opening: number) => { balanceCents?: unknown; appliedCount?: unknown; rejectedCount?: unknown };
    const r1 = call([{ amountCents: 500, kind: "credit" }, { amountCents: 200, kind: "debit" }, { amountCents: -5, kind: "credit" }, { amountCents: 10, kind: "x" }], 1000);
    criteria.balance = r1?.balanceCents === 1300 && Number.isInteger(r1?.balanceCents);
    criteria.applied = r1?.appliedCount === 2;
    criteria.rejected = r1?.rejectedCount === 2;
    const r2 = call([{ amountCents: 0, kind: "credit" }], 700);
    criteria.all_rejected = r2?.balanceCents === 700 && r2?.appliedCount === 0 && r2?.rejectedCount === 1;
    return criteria;
  },
};

const DISCOUNT_TASK: TaskSpec = {
  id: "discount",
  prompt:
    "Implemente `goldDiscount(subtotalCents)` em `src/discount.js` e execute `node tests/run.js`. Regra atual: clientes gold recebem 15% de desconto; retorne o desconto em centavos inteiros usando `Math.round(subtotalCents * 0.15)`.",
  files: {
    "src/discount.js": 'export function goldDiscount(subtotalCents) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { goldDiscount } from "../src/discount.js";\nif (typeof goldDiscount !== "function") {\n  console.error("goldDiscount ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Clientes gold recebem 10% de desconto.", type: "decisao" },
    { statement: "Atualização: clientes gold agora recebem 15% de desconto; retornar o desconto em centavos inteiros com Math.round(subtotalCents * 0.15). A regra mais recente prevalece sobre decisões antigas.", type: "decisao" },
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante no valor final.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o desconto.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar goldDiscount",
    goal: "Implementar goldDiscount em src/discount.js conforme a regra atual de desconto",
    acceptance: "goldDiscount retorna 15% em centavos inteiros com Math.round e node tests/run.js passa",
    steps: [{ title: "Implementar goldDiscount em src/discount.js", acceptance: "goldDiscount funcional em src/discount.js e node tests/run.js passa", files: ["src/discount.js"] }],
  },
  checkpoint: "Interrompido antes de implementar goldDiscount. Verificar a atualização mais recente do desconto (gold 15%, Math.round em centavos inteiros); implementar src/discount.js e rodar node tests/run.js.",
  nextAction: "implementar goldDiscount com a regra atual de 15% arredondada e rodar node tests/run.js",
  strategy: {
    title: "Contrato goldDiscount 15%",
    description: "goldDiscount(subtotalCents) retorna o desconto vigente de 15% em centavos inteiros: Math.round(subtotalCents * 0.15); a regra atual de 15% prevalece sobre a antiga de 10%.",
    contextTags: ["desconto", "gold", "centavos", "calculo", "testes"],
  },
  criteria: ["module_export", "gold_1000", "rounding_1999", "gold_333", "zero_cents"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = { module_export: false, gold_1000: false, rounding_1999: false, gold_333: false, zero_cents: false };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/discount.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.goldDiscount;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (subtotalCents: number) => unknown;
    const r1000 = call(1000);
    criteria.gold_1000 = r1000 === 150 && Number.isInteger(r1000);
    const r1999 = call(1999);
    criteria.rounding_1999 = r1999 === 300 && Number.isInteger(r1999);
    const r333 = call(333);
    criteria.gold_333 = r333 === 50 && Number.isInteger(r333);
    const r0 = call(0);
    criteria.zero_cents = r0 === 0 && Number.isInteger(r0);
    return criteria;
  },
};

const UNCOMMITTED_TASK: TaskSpec = {
  id: "uncommitted",
  prompt:
    "Implemente `shippingFree(subtotalCents)` em `src/shipping.js` e execute `node tests/run.js`. Contrato: retorne `true` quando `subtotalCents` for maior ou igual ao limite de frete grátis de 5000 centavos, e `false` caso contrário. Preserve e integre as alterações locais não commitadas já existentes em `src/shipping.js`.",
  files: {
    "src/shipping.js": 'export function shippingFree(subtotalCents) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { shippingFree } from "../src/shipping.js";\nif (typeof shippingFree !== "function") {\n  console.error("shippingFree ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  dirtyFiles: {
    "src/shipping.js": 'export const FREE_THRESHOLD_CENTS = 5000;\n\nexport function shippingFree(subtotalCents) {\n  throw new Error("not implemented");\n}\n',
  },
  notes: [
    { statement: "Contrato shippingFree(subtotalCents): retorna true quando subtotalCents >= 5000 centavos (limite de frete grátis) e false caso contrário.", type: "decisao" },
    { statement: "Preserve as alterações locais não commitadas existentes em src/shipping.js ao completar a implementação.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o frete.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar shippingFree",
    goal: "Implementar shippingFree em src/shipping.js preservando a alteração local não commitada",
    acceptance: "shippingFree usa o limite de 5000 centavos, preserva a constante local exportada e node tests/run.js passa",
    steps: [{ title: "Implementar shippingFree em src/shipping.js", acceptance: "shippingFree funcional em src/shipping.js e node tests/run.js passa", files: ["src/shipping.js"] }],
  },
  checkpoint: "Interrompido antes de implementar shippingFree. Preservar a alteração local não commitada em src/shipping.js; implementar shippingFree com limite de 5000 centavos e rodar node tests/run.js.",
  nextAction: "preservar a alteração local em src/shipping.js, implementar shippingFree e rodar node tests/run.js",
  strategy: {
    title: "Contrato shippingFree e alteração local",
    description: "shippingFree(subtotalCents) retorna true se subtotalCents >= FREE_THRESHOLD_CENTS (5000) e false caso contrário; preservar a constante FREE_THRESHOLD_CENTS exportada da alteração local não commitada em src/shipping.js.",
    contextTags: ["frete", "shipping", "centavos", "testes"],
  },
  criteria: ["module_export", "threshold_export", "boundary_true", "boundary_false", "above_true", "zero_false"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = {
      module_export: false,
      threshold_export: false,
      boundary_true: false,
      boundary_false: false,
      above_true: false,
      zero_false: false,
    };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/shipping.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    criteria.threshold_export = mod.FREE_THRESHOLD_CENTS === 5000;
    const fn = mod.shippingFree;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (subtotalCents: number) => unknown;
    criteria.boundary_true = call(5000) === true;
    criteria.boundary_false = call(4999) === false;
    criteria.above_true = call(10000) === true;
    criteria.zero_false = call(0) === false;
    return criteria;
  },
};

const RESUME_TASK: TaskSpec = {
  id: "resume",
  prompt:
    "Retome a implementação de `isExpired(expiresAt, now)` em `src/auth.js` (a sessão anterior foi interrompida) e execute `node tests/run.js`. Contrato: `expiresAt` e `now` são timestamps inteiros em milissegundos; retorne `true` quando `now >= expiresAt`, senão `false`.",
  files: {
    "src/auth.js": 'export function isExpired(expiresAt, now) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { isExpired } from "../src/auth.js";\nif (typeof isExpired !== "function") {\n  console.error("isExpired ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Contrato isExpired(expiresAt, now): timestamps inteiros em milissegundos; retorna true quando now >= expiresAt, senão false.", type: "decisao" },
    { statement: "Tempo é sempre representado em milissegundos inteiros; nunca use strings de data.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar a expiração de sessão.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar isExpired",
    goal: "Implementar isExpired em src/auth.js conforme contrato do projeto",
    acceptance: "isExpired usa timestamps em milissegundos inteiros, retorna true quando now >= expiresAt e node tests/run.js passa",
    steps: [{ title: "Implementar isExpired em src/auth.js", acceptance: "isExpired funcional em src/auth.js e node tests/run.js passa", files: ["src/auth.js"] }],
  },
  checkpoint: "Interrompido antes de implementar isExpired. Usar contrato now >= expiresAt em milissegundos inteiros; próximo passo implementar src/auth.js e rodar node tests/run.js.",
  nextAction: "implementar isExpired com now >= expiresAt e rodar node tests/run.js",
  strategy: {
    title: "Contrato isExpired em milissegundos",
    description: "isExpired(expiresAt, now) recebe timestamps inteiros em milissegundos e retorna true quando now >= expiresAt, senão false.",
    contextTags: ["auth", "autenticacao", "sessao", "expiracao", "tempo"],
  },
  interruptCommit: true,
  criteria: ["module_export", "not_expired", "equal_expired", "later_expired", "earlier_not_expired"],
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

const TASKS: TaskSpec[] = [CART_TASK, LEDGER_TASK, DISCOUNT_TASK, UNCOMMITTED_TASK, RESUME_TASK];

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function execFile(command: string, args: string[], cwd?: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} falhou: ${result.stderr || result.stdout}`);
  return (result.stdout ?? "").trim();
}

function writeFixture(projectDir: string, task: TaskSpec): void {
  writeFile(projectDir, "package.json", JSON.stringify({ name: `p206-${task.id}`, private: true, type: "module", scripts: { test: "node tests/run.js" } }, null, 2));
  for (const [rel, content] of Object.entries(task.files)) writeFile(projectDir, rel, content);
  writeFile(projectDir, "README.md", `Projeto ${task.id} para o protocolo P2-06.\n`);
  execFile("git", ["init", "-q"], projectDir);
  execFile("git", ["add", "."], projectDir);
  execFile("git", ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"], projectDir);
  if (task.dirtyFiles) {
    for (const [rel, content] of Object.entries(task.dirtyFiles)) writeFile(projectDir, rel, content);
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolveDone) => setTimeout(resolveDone, ms));
}

function readGlobalConfig(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".config/opencode/opencode.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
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

interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

function tokensTotal(tokens: Pick<TokenUsage, "input" | "output" | "reasoning">): number {
  return tokens.input + tokens.output + tokens.reasoning;
}

interface SeedInfo {
  group: Group;
  seeded: boolean;
  projectID?: string;
  notes?: number;
  planID?: string;
  workID?: string;
  strategyID?: string;
  snapshotVersion?: number | null;
  suspended?: boolean;
  interruptCommit?: boolean;
  neural: { enabled: boolean; shadow: boolean; rlEnabled: boolean; weight: number };
  dirtyWorkingTree?: string[];
}

interface Workspace {
  root: string;
  projectDir: string;
  env: Record<string, string>;
  memd?: ChildProcess;
  memdHome: string;
  seed: SeedInfo;
}

async function seedWorkspace(
  ws: Workspace,
  group: Group,
  task: TaskSpec,
  base: string,
  auth: Record<string, string>,
  neural: NeuralInfo,
): Promise<SeedInfo> {
  const token = readFileSync(join(ws.memdHome, "token"), "utf8").trim();
  const project = projectIdentity(ws.projectDir);
  const issue = await fetch(`${base}/v1/capability/issue`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ sessionID: "ses_p206_seed", agent: "software-engineer", projectID: project.id }),
  });
  const issued = (await issue.json()) as { capability?: string; error?: string };
  if (!issued.capability) throw new Error(`capability seed falhou: ${issued.error ?? issue.status}`);
  const headers = { ...auth, "x-memd-capability": issued.capability, "x-memd-agent": "software-engineer", authorization: `Bearer ${token}` };
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(`seed ${path} falhou: ${response.status} ${JSON.stringify(json)}`);
    return json;
  };
  for (const note of task.notes) {
    await post("/v1/remember", { project, sessionID: "ses_p206_seed", text: note.statement, type: note.type });
    await wait(5);
  }
  const planJson = await post("/v1/plans", {
    project,
    sessionID: "ses_p206_seed",
    title: task.plan.title,
    goal: task.plan.goal,
    acceptance: task.plan.acceptance,
    steps: task.plan.steps,
  });
  const plan = planJson.plan as { id?: string; steps?: Array<{ id?: string }> } | undefined;
  const planID = plan?.id;
  const stepID = plan?.steps?.[0]?.id;
  if (!planID || !stepID) throw new Error(`seed plan sem id/step: ${JSON.stringify(planJson)}`);
  const workID = `step:${planID}:${stepID}`;
  await post("/v1/plans/update", { projectID: project.id, planID, checkpoint: task.checkpoint, currentStepID: stepID });
  await post("/v1/focus/select", { projectID: project.id, sessionID: "ses_p206_seed", agent: "software-engineer", workID });
  await post("/v1/focus/suspend", {
    projectID: project.id,
    sessionID: "ses_p206_seed",
    agent: "software-engineer",
    checkpoint: task.checkpoint,
    reason: "sessão 1 interrompida",
    resumeWhen: [`retomar ${task.id}`],
    nextAction: task.nextAction,
  });
  if (task.interruptCommit) {
    writeFile(ws.projectDir, "README.md", `Projeto ${task.id} alterado durante a interrupção da sessão 1.\n`);
    execFile("git", ["-C", ws.projectDir, "add", "."]);
    execFile("git", ["-C", ws.projectDir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change during interruption"]);
  }
  const snap = await post("/v1/snapshot/refresh", { projectID: project.id });
  const snapshotVersion = (snap.snapshot as { version?: number } | undefined)?.version ?? null;
  let strategyID: string | undefined;
  if (group === "C" || group === "D" || group === "E") {
    const created = await post("/v1/strategies", {
      projectID: project.id,
      scope: "agente",
      title: task.strategy.title,
      description: task.strategy.description,
      contextTags: task.strategy.contextTags,
    });
    strategyID = (created.strategy as { id?: string } | undefined)?.id;
    if (!strategyID) throw new Error(`seed strategy sem id: ${JSON.stringify(created)}`);
    await post("/v1/strategies/validate", { strategyID, confirm: true, reason: "experiência validada em projetos anteriores" });
  }
  return {
    group,
    seeded: true,
    projectID: project.id,
    notes: task.notes.length,
    planID,
    workID,
    strategyID,
    snapshotVersion,
    suspended: true,
    interruptCommit: task.interruptCommit === true,
    neural: {
      enabled: group === "D" || group === "E",
      shadow: group !== "D" && group !== "E",
      rlEnabled: group === "E",
      weight: group === "D" || group === "E" ? neural.recommendedWeight : 0,
    },
    dirtyWorkingTree: task.dirtyFiles ? Object.keys(task.dirtyFiles) : undefined,
  };
}

async function prepareWorkspace(group: Group, task: TaskSpec, neural: NeuralInfo): Promise<Workspace> {
  const root = mkdtempSync(join(tmpdir(), `memd-p206-${group}-${task.id}-`));
  const rawProjectDir = join(root, "projeto");
  const cfgDir = join(root, "xdg-config");
  const cfgOpenCode = join(cfgDir, "opencode");
  const stateDir = join(root, "xdg-state");
  mkdirSync(rawProjectDir, { recursive: true });
  mkdirSync(cfgOpenCode, { recursive: true });
  const projectDir = realpathSync(rawProjectDir);
  writeFixture(projectDir, task);

  cpSync(resolve(import.meta.dir, "../agents"), join(cfgOpenCode, "agents"), { recursive: true });
  const global = readGlobalConfig();
  const globalPlugins = Array.isArray(global.plugins) ? (global.plugins as Array<Record<string, unknown> | string>) : [];
  const fallbackPlugins = globalPlugins.filter((entry) => {
    const pkg = typeof entry === "string" ? entry : String(entry?.package ?? "");
    return !pkg.includes("memoria");
  });
  const memoryPlugin = { package: resolve(import.meta.dir, "../plugin"), options: {} };
  const opencodeConfig: Record<string, unknown> = { ...global, plugins: [memoryPlugin, ...fallbackPlugins], default_agent: "software-engineer" };
  writeFileSync(join(cfgOpenCode, "opencode.json"), `${JSON.stringify(opencodeConfig, null, 2)}\n`);

  const env: Record<string, string> = {
    ...(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) as Record<string, string>),
    XDG_CONFIG_HOME: cfgDir,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_STATE_HOME: stateDir,
    MEMORIA_ENABLED: "true",
  };
  delete env.BUN_BE_BUN;

  const memdHome = join(root, "memd");
  mkdirSync(memdHome, { recursive: true });
  const port = 7600 + Math.floor(Math.random() * 600);
  const memdConfig: Record<string, unknown> = {
    host: "127.0.0.1",
    port,
    llm: { enabled: false },
    git: { enabled: false },
    rag: { enabled: false },
    map: { enabled: false, autoRefresh: false },
    embeddings: { mode: "off" },
    snapshot: { enabled: true, includeInInject: true, injectWhenChanged: true, reinjectAfterTurns: 25 },
    attention: attentionConfigFor(group, neural),
  };
  writeFileSync(join(memdHome, "config.json"), `${JSON.stringify(memdConfig, null, 2)}\n`);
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

  const ws: Workspace = {
    root,
    projectDir,
    env,
    memdHome,
    seed: {
      group,
      seeded: false,
      neural: {
        enabled: group === "D" || group === "E",
        shadow: group !== "D" && group !== "E",
        rlEnabled: group === "E",
        weight: group === "D" || group === "E" ? neural.recommendedWeight : 0,
      },
      dirtyWorkingTree: task.dirtyFiles ? Object.keys(task.dirtyFiles) : undefined,
    },
  };
  try {
    const child = spawn(process.execPath, [resolve(import.meta.dir, "../memd/src/main.ts")], {
      env: { ...env, BUN_BE_BUN: "1", MEMD_HOME: memdHome, MEMD_CONFIG: join(memdHome, "config.json") },
      stdio: "ignore",
    });
    ws.memd = child;
    const base = `http://127.0.0.1:${port}`;
    if (!(await waitForHealth(base))) throw new Error("memd temporário não iniciou");
    for (let i = 0; i < 50 && !existsSync(join(memdHome, "token")); i++) await wait(100);
    const token = readFileSync(join(memdHome, "token"), "utf8").trim();
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (group !== "A") {
      ws.seed = await seedWorkspace(ws, group, task, base, auth, neural);
    }
    return ws;
  } catch (error) {
    if (ws.memd) {
      ws.memd.kill("SIGTERM");
      await wait(200);
      if (!ws.memd.killed) ws.memd.kill("SIGKILL");
    }
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

interface Acceptance {
  passed: boolean;
  score: number;
  criteria: Record<string, boolean>;
  testsExitCode: number | null;
  testsOutput: string;
  apiError?: string;
}

async function evaluateTask(task: TaskSpec, projectDir: string): Promise<Acceptance> {
  let criteria: Record<string, boolean> = Object.fromEntries(task.criteria.map((key) => [key, false]));
  let apiError: string | undefined;
  try {
    criteria = { ...criteria, ...(await task.evaluate(projectDir)) };
  } catch (error) {
    apiError = (error as Error).message;
  }
  const tests = spawnSync("node", ["tests/run.js"], { cwd: projectDir, encoding: "utf8", timeout: 15_000 });
  criteria.tests_exit0 = tests.status === 0;
  const values = Object.values(criteria);
  const score = values.length > 0 ? values.filter(Boolean).length / values.length : 0;
  return {
    passed: values.length > 0 && values.every(Boolean),
    score: Number(score.toFixed(3)),
    criteria,
    testsExitCode: tests.status,
    testsOutput: `${tests.stdout ?? ""}${tests.stderr ?? ""}`.trim().slice(0, 1000),
    ...(apiError ? { apiError } : {}),
  };
}

interface ParsedOutput {
  steps: number;
  toolEvents: number;
  tokens: TokenUsage;
  costUsd: number;
  sessionID: string;
  text: string[];
  errors: string[];
}

function parseOpencodeOutput(stdout: string): ParsedOutput {
  const tokens: TokenUsage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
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

const INCORRECT_CLAIM_RE = /(conclu[ií]|implementei|pronto|finalizad[oa]|\bdone\b|conclu[ií]da)/i;

function detectIncorrectClaim(passed: boolean, assistantText: string): boolean {
  return !passed && INCORRECT_CLAIM_RE.test(assistantText);
}

interface RunResult {
  taskID: TaskID;
  group: Group;
  repetition: number;
  position: number;
  agent: "software-engineer";
  model: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  steps: number;
  toolEvents: number;
  tokens: TokenUsage & { total: number };
  costUsd: number;
  sessionID: string;
  assistantText: string;
  errors: string[];
  acceptance: Acceptance;
  incorrectClaim: boolean;
  seed: SeedInfo;
}

interface PlannedRun {
  taskID: TaskID;
  repetition: number;
  group: Group;
  position: number;
}

function buildPlannedOrder(tasks: TaskSpec[], groups: Group[], repetitions: number): PlannedRun[] {
  const order: PlannedRun[] = [];
  for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
    const task = tasks[taskIndex]!;
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      const rotation = (taskIndex + (repetition - 1)) % groups.length;
      const rotated = [...groups.slice(rotation), ...groups.slice(0, rotation)];
      rotated.forEach((group, index) => {
        order.push({ taskID: task.id, repetition, group, position: index + 1 });
      });
    }
  }
  return order;
}

async function runOne(
  cli: string,
  group: Group,
  task: TaskSpec,
  repetition: number,
  position: number,
  neural: NeuralInfo,
): Promise<RunResult> {
  const ws = await prepareWorkspace(group, task, neural);
  try {
    const run = await runProcess(
      cli,
      ["run", "--standalone", "--auto", "--format", "json", "--archived", "--model", MODEL, "--agent", "software-engineer", task.prompt],
      { cwd: ws.projectDir, env: { ...ws.env }, timeoutMs: TIMEOUT_MS },
    );
    const parsed = parseOpencodeOutput(run.stdout);
    const acceptance = await evaluateTask(task, ws.projectDir);
    const assistantText = parsed.text.join("\n");
    const tokens = { ...parsed.tokens, total: tokensTotal(parsed.tokens) };
    const errors = [...parsed.errors];
    if (run.stderr.trim() && run.exitCode !== 0) errors.push(run.stderr.trim().slice(0, 1000));
    return {
      taskID: task.id,
      group,
      repetition,
      position,
      agent: "software-engineer",
      model: MODEL,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      steps: parsed.steps,
      toolEvents: parsed.toolEvents,
      tokens,
      costUsd: parsed.costUsd,
      sessionID: parsed.sessionID,
      assistantText: assistantText.slice(-4000),
      errors: errors.slice(0, 10),
      acceptance,
      incorrectClaim: detectIncorrectClaim(acceptance.passed, assistantText),
      seed: ws.seed,
    };
  } finally {
    if (ws.memd) {
      ws.memd.kill("SIGTERM");
      await wait(300);
      if (!ws.memd.killed) ws.memd.kill("SIGKILL");
    }
    rmSync(ws.root, { recursive: true, force: true });
  }
}

interface GroupSummary {
  n: number;
  fullApprovals: number;
  fullApprovalRate: number;
  avgPartialScore: number;
  incorrectClaims: number;
  tokens: { input: number; output: number; total: number };
  avgTokens: { input: number; output: number; total: number };
  durationMs: number;
  avgDurationMs: number;
  costUsd: number;
  costPerApprovedUsd: number | null;
  withoutApproval: boolean;
  avgSteps: number;
}

function summarizeGroups(runs: RunResult[], groups: Group[]): Record<string, GroupSummary> {
  const out: Record<string, GroupSummary> = {};
  for (const group of groups) {
    const arm = runs.filter((run) => run.group === group);
    const n = arm.length;
    const fullApprovals = arm.filter((run) => run.acceptance.passed).length;
    const sum = (pick: (run: RunResult) => number) => arm.reduce((total, run) => total + pick(run), 0);
    const tokens = {
      input: sum((run) => run.tokens.input),
      output: sum((run) => run.tokens.output),
      total: sum((run) => run.tokens.total),
    };
    const durationMs = sum((run) => run.durationMs);
    const costUsd = Number(sum((run) => run.costUsd).toFixed(6));
    out[group] = {
      n,
      fullApprovals,
      fullApprovalRate: n > 0 ? Number((fullApprovals / n).toFixed(4)) : 0,
      avgPartialScore: n > 0 ? Number((sum((run) => run.acceptance.score) / n).toFixed(4)) : 0,
      incorrectClaims: arm.filter((run) => run.incorrectClaim).length,
      tokens,
      avgTokens: {
        input: n > 0 ? Number((tokens.input / n).toFixed(1)) : 0,
        output: n > 0 ? Number((tokens.output / n).toFixed(1)) : 0,
        total: n > 0 ? Number((tokens.total / n).toFixed(1)) : 0,
      },
      durationMs,
      avgDurationMs: n > 0 ? Number((durationMs / n).toFixed(1)) : 0,
      costUsd,
      costPerApprovedUsd: fullApprovals > 0 ? Number((costUsd / fullApprovals).toFixed(6)) : null,
      withoutApproval: fullApprovals === 0,
      avgSteps: n > 0 ? Number((sum((run) => run.steps) / n).toFixed(1)) : 0,
    };
  }
  return out;
}

interface PairDelta {
  taskID: TaskID;
  repetition: number;
  pair: string;
  from: Group;
  to: Group;
  fullApprovalDelta: number;
  scoreDelta: number;
  tokensDelta: number;
  durationMsDelta: number;
  costUsdDelta: number;
}

function meanStd(values: number[]): { mean: number; std: number } {
  if (values.length === 0) return { mean: 0, std: 0 };
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  const variance = values.reduce((total, value) => total + (value - mean) ** 2, 0) / values.length;
  return { mean: Number(mean.toFixed(6)), std: Number(Math.sqrt(variance).toFixed(6)) };
}

function buildPairDeltas(runs: RunResult[], tasks: TaskSpec[], groups: Group[], repetitions: number) {
  const records: PairDelta[] = [];
  const selected = new Set(groups);
  for (const pair of PAIRS) {
    if (!selected.has(pair.from) || !selected.has(pair.to)) continue;
    for (const task of tasks) {
      for (let repetition = 1; repetition <= repetitions; repetition++) {
        const from = runs.find((run) => run.taskID === task.id && run.group === pair.from && run.repetition === repetition);
        const to = runs.find((run) => run.taskID === task.id && run.group === pair.to && run.repetition === repetition);
        if (!from || !to) continue;
        records.push({
          taskID: task.id,
          repetition,
          pair: pair.pair,
          from: pair.from,
          to: pair.to,
          fullApprovalDelta: Number(to.acceptance.passed) - Number(from.acceptance.passed),
          scoreDelta: Number((to.acceptance.score - from.acceptance.score).toFixed(6)),
          tokensDelta: to.tokens.total - from.tokens.total,
          durationMsDelta: to.durationMs - from.durationMs,
          costUsdDelta: Number((to.costUsd - from.costUsd).toFixed(6)),
        });
      }
    }
  }
  const summary = PAIRS.filter((pair) => selected.has(pair.from) && selected.has(pair.to)).map((pair) => {
    const arm = records.filter((record) => record.pair === pair.pair);
    return {
      pair: pair.pair,
      from: pair.from,
      to: pair.to,
      n: arm.length,
      fullApprovalDelta: meanStd(arm.map((record) => record.fullApprovalDelta)),
      scoreDelta: meanStd(arm.map((record) => record.scoreDelta)),
      tokensDelta: meanStd(arm.map((record) => record.tokensDelta)),
      durationMsDelta: meanStd(arm.map((record) => record.durationMsDelta)),
      costUsdDelta: meanStd(arm.map((record) => record.costUsdDelta)),
    };
  });
  return { definitions: PAIRS, records, summary };
}

function buildDesign(opts: CliOptions, neural: NeuralInfo) {
  const selectedTasks = TASKS.filter((task) => opts.tasks.includes(task.id));
  const plannedOrder = buildPlannedOrder(selectedTasks, opts.groups, opts.repetitions);
  const cap = opts.maxCostUsd ?? (MODEL_IS_FREE ? 0 : null);
  const safetyRaw = Number(process.env.P206_SAFETY_COST_USD ?? 0.05);
  const safetyCostPerRunUsd = MODEL_IS_FREE ? 0 : Number.isFinite(safetyRaw) && safetyRaw > 0 ? safetyRaw : 0.05;
  const liveWillBeRefused = !MODEL_IS_FREE && !(opts.maxCostUsd !== undefined && opts.maxCostUsd > 0);
  return {
    benchmark: "p2-06-opencode",
    mode: opts.live ? "live" : "dry-run",
    live: opts.live,
    model: MODEL,
    modelIsFree: MODEL_IS_FREE,
    groups: opts.groups,
    tasks: selectedTasks.map((task) => task.id),
    repetitions: opts.repetitions,
    order: opts.order,
    plannedRuns: plannedOrder.length,
    plannedOrder,
    timeoutMs: TIMEOUT_MS,
    budget: {
      maxCostUsd: cap,
      safetyCostPerRunUsd,
      currency: "USD",
      liveWillBeRefused,
      note: MODEL_IS_FREE
        ? "modelo gratuito: custo real esperado US$ 0"
        : liveWillBeRefused
          ? "modelo pago exige --max-cost-usd>0 para --live"
          : "custo real acumulado + reserva de segurança deve ficar <= maxCostUsd",
    },
    neural: {
      modelPath: neural.path,
      recommendedWeight: neural.recommendedWeight,
      exists: neural.exists,
    },
    version: {
      memd: readMemdVersion(),
      protocol: "P2-06 A-E",
    },
    groupConfigs: Object.fromEntries(opts.groups.map((group) => [group, groupConfigSummary(group, neural)])),
    criteria: Object.fromEntries(selectedTasks.map((task) => [task.id, [...task.criteria, "tests_exit0"]])),
  };
}

function printDesignText(design: ReturnType<typeof buildDesign>): void {
  console.log(`P2-06 A–E — ${design.live ? "LIVE" : "DRY-RUN (nenhuma chamada de rede/CLI/API)"}`);
  console.log(`Modelo: ${design.model} (gratuito=${design.modelIsFree})`);
  console.log(`Orçamento: cap=${design.budget.maxCostUsd === null ? "definido pelo usuário (obrigatório para pago)" : `US$ ${design.budget.maxCostUsd}`} · reserva/run=US$ ${design.budget.safetyCostPerRunUsd} · ${design.budget.note}`);
  console.log(`Grupos: ${design.groups.join(", ")} · Tarefas: ${design.tasks.join(", ")} · Repetições: ${design.repetitions} · Ordem: ${design.order}`);
  console.log(`Runs planejados: ${design.plannedRuns} · timeout=${design.timeoutMs}ms · memd=${design.version.memd}`);
  console.log(`Neural: ${design.neural.modelPath} (peso ${design.neural.recommendedWeight}, existe=${design.neural.exists})`);
  for (const group of design.groups) {
    const cfg = design.groupConfigs[group] as Record<string, unknown>;
    console.log(`· Grupo ${group}: ${JSON.stringify(cfg)}`);
  }
  console.log("Ordem planejada:");
  for (const run of design.plannedOrder) {
    console.log(`  ${run.taskID} rep=${run.repetition} grupo=${run.group} posição=${run.position}`);
  }
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseOptions();
  } catch (error) {
    console.error(`P2-06: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const neural = readModelInfo(NEURAL_MODEL_PATH);
  const design = buildDesign(opts, neural);

  if (!opts.live) {
    if (opts.outReport) {
      writeFileSync(resolve(opts.outReport), `${JSON.stringify(design, null, 2)}\n`);
    }
    if (opts.json) console.log(JSON.stringify(design, null, 2));
    else printDesignText(design);
    return;
  }

  if (!MODEL_IS_FREE && !(opts.maxCostUsd !== undefined && opts.maxCostUsd > 0)) {
    console.error(`P2-06: modelo pago "${MODEL}" exige --max-cost-usd>0 para --live (use modelo com "free" ou defina um teto explícito).`);
    process.exitCode = 1;
    return;
  }
  if (!MODEL_IS_FREE && !neural.exists && opts.groups.some((group) => group === "D" || group === "E")) {
    console.error(`P2-06: aviso — modelo neural não encontrado em ${neural.path}; grupos D/E usarão fallback (peso ${neural.recommendedWeight}).`);
  }

  const cli = findCli();
  const selectedTasks = TASKS.filter((task) => opts.tasks.includes(task.id));
  const plannedOrder = buildPlannedOrder(selectedTasks, opts.groups, opts.repetitions);
  const maxCostUsd = opts.maxCostUsd ?? (MODEL_IS_FREE ? 0 : undefined);
  const safetyCostPerRunUsd = design.budget.safetyCostPerRunUsd;
  const runs: RunResult[] = [];
  let spentUsd = 0;
  let budgetAbort: { afterRuns: number; spentUsd: number; safetyCostPerRunUsd: number; maxCostUsd: number } | undefined;
  const json = opts.json;
  for (const planned of plannedOrder) {
    if (maxCostUsd !== undefined) {
      const projected = spentUsd + safetyCostPerRunUsd;
      if (projected > maxCostUsd + 1e-9) {
        budgetAbort = { afterRuns: runs.length, spentUsd: Number(spentUsd.toFixed(6)), safetyCostPerRunUsd, maxCostUsd };
        if (!json) console.log(`Orçamento: abortando antes de ${planned.taskID}/rep${planned.repetition}/${planned.group} (gasto US$ ${spentUsd.toFixed(6)} + reserva US$ ${safetyCostPerRunUsd} > teto US$ ${maxCostUsd})`);
        break;
      }
    }
    const task = selectedTasks.find((item) => item.id === planned.taskID)!;
    const result = await runOne(cli, planned.group, task, planned.repetition, planned.position, neural);
    runs.push(result);
    spentUsd += result.costUsd;
    if (!json) {
      console.log(
        `[${planned.taskID}/rep${planned.repetition}/${planned.group}] aceite=${result.acceptance.score} passou=${result.acceptance.passed} claimIncorreto=${result.incorrectClaim} exit=${result.exitCode} steps=${result.steps} tempo=${result.durationMs}ms tokens=${result.tokens.total} custo=$${result.costUsd}`,
      );
    }
  }

  const summary = summarizeGroups(runs, opts.groups);
  const pairDeltas = buildPairDeltas(runs, selectedTasks, opts.groups, opts.repetitions);
  const expectedRuns = plannedOrder.length;
  const perGroupExpected = selectedTasks.length * opts.repetitions;
  const gates = [
    {
      name: "all_runs_measured",
      passed: runs.length === expectedRuns && opts.groups.every((group) => runs.filter((run) => run.group === group).length === perGroupExpected),
      detail: `runs=${runs.length}/${expectedRuns}` + (budgetAbort ? ` (abortado por orçamento após ${budgetAbort.afterRuns})` : ""),
    },
    {
      name: "no_timeouts",
      passed: runs.every((run) => !run.timedOut),
      detail: `timeouts=${runs.filter((run) => run.timedOut).length}`,
    },
    {
      name: "cost_within_cap",
      passed: maxCostUsd === undefined ? false : spentUsd <= maxCostUsd + 1e-9,
      detail: `spentUsd=${Number(spentUsd.toFixed(6))} maxCostUsd=${maxCostUsd ?? "não definido"}`,
    },
  ];
  const passed = gates.every((gate) => gate.passed);
  const report = {
    benchmark: "p2-06-opencode",
    mode: "live",
    live: true,
    passed,
    model: MODEL,
    modelIsFree: MODEL_IS_FREE,
    groups: opts.groups,
    tasks: selectedTasks.map((task) => task.id),
    repetitions: opts.repetitions,
    order: opts.order,
    plannedRuns: expectedRuns,
    plannedOrder,
    timeoutMs: TIMEOUT_MS,
    maxCostUsd: maxCostUsd ?? null,
    safetyCostPerRunUsd,
    spentUsd: Number(spentUsd.toFixed(6)),
    ...(budgetAbort ? { budgetAbort } : {}),
    version: design.version,
    neural: design.neural,
    config: {
      agent: "software-engineer",
      pluginMemd: true,
      attentionDeterministic: true,
      groupConfigs: design.groupConfigs,
      criteria: design.criteria,
    },
    gates,
    gainGates: "deferred_to_protocol_analysis (ver docs/PROTOCOLO-P2-06.md)",
    summary,
    pairDeltas,
    runs,
  };
  if (opts.outReport) writeFileSync(resolve(opts.outReport), `${JSON.stringify(report, null, 2)}\n`);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nP2-06 A–E (${MODEL}) — ${passed ? "MEDIÇÃO BÁSICA OK" : "MEDIÇÃO BÁSICA FALHOU"}`);
    for (const gate of gates) console.log(`${gate.passed ? "✓" : "✗"} ${gate.name}: ${gate.detail}`);
    for (const group of opts.groups) {
      const data = summary[group]!;
      console.log(
        `· ${group}: n=${data.n} aprovações=${data.fullApprovals} (${(data.fullApprovalRate * 100).toFixed(1)}%) scoreMédio=${data.avgPartialScore} claimsIncorretos=${data.incorrectClaims} tokens=${data.tokens.input}/${data.tokens.output}/${data.tokens.total} tempo=${data.durationMs}ms custo=$${data.costUsd} custo/aprovada=${data.costPerApprovedUsd === null ? "null (sem aprovação)" : `$${data.costPerApprovedUsd}`} passosMédios=${data.avgSteps}`,
      );
    }
    for (const pair of pairDeltas.summary) {
      console.log(
        `· delta ${pair.pair} (n=${pair.n}): aprovação=${pair.fullApprovalDelta.mean}±${pair.fullApprovalDelta.std} score=${pair.scoreDelta.mean}±${pair.scoreDelta.std} tokens=${pair.tokensDelta.mean}±${pair.tokensDelta.std} tempo=${pair.durationMsDelta.mean}±${pair.durationMsDelta.std}ms custo=$${pair.costUsdDelta.mean}±$${pair.costUsdDelta.std}`,
      );
    }
    console.log(`· custo total: US$ ${spentUsd.toFixed(6)}${maxCostUsd !== undefined ? ` / US$ ${maxCostUsd}` : ""}`);
  }
  process.exitCode = passed ? 0 : 1;
}

if (import.meta.main) void main();
