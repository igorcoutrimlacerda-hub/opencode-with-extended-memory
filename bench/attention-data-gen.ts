/**
 * Gerador orçamentado de projetos sintéticos para treinar atenção.
 *
 * - Usa a API DeepSeek (chave em ~/.memd/deepseek.key ou DEEPSEEK_API_KEY).
 * - Controle rígido de custo: reserva o pior caso antes de cada chamada, contabiliza
 *   tokens reais (incluindo cache hit) com tarifa peak/off-peak e para antes de exceder
 *   --budget-usd.
 * - Amostragem estratificada local (domínio, stack, cenário, topologia, contexto e
 *   tipos de tarefa obrigatórios) para reduzir viés do LLM.
 * - Checkpoint/resume em state.json + projects.jsonl + calls.jsonl.
 *
 * Uso: bun bench/attention-data-gen.ts --budget-usd=10 --dir=bench/results/attention-synth
 *      [--suite=default|complex|adversarial|trajectory|validation]
 *      [--batch-size=4] [--max-tokens=6000] [--concurrency=4] [--max-calls=N]
 *      [--max-projects=N] [--fresh] [--json] [--dry-run]
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const API_BASE = (process.env.DEEPSEEK_API_BASE ?? "https://api.deepseek.com").replace(/\/+$/, "");
const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash";
const KEY_FILE = process.env.DEEPSEEK_KEY_FILE ?? join(homedir(), ".memd", "deepseek.key");

function argValue(prefix: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}
function argNumber(prefix: string, fallback: number): number {
  const parsed = Number(argValue(prefix));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function argNonNegativeInt(prefix: string, fallback: number): number {
  const raw = argValue(prefix);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

const BUDGET_USD = argNumber("--budget-usd=", 1);
const BATCH_SIZE = Math.max(1, Math.min(12, Math.floor(argNumber("--batch-size=", 4))));
const MAX_TOKENS = Math.max(512, Math.min(16_000, Math.floor(argNumber("--max-tokens=", 6000))));
const CONCURRENCY = Math.max(1, Math.min(16, Math.floor(argNumber("--concurrency=", 4))));
const MAX_CALLS = argNonNegativeInt("--max-calls=", 0);
const MAX_PROJECTS = argNonNegativeInt("--max-projects=", 0);
const DIR = resolve(argValue("--dir=") ?? "bench/results/attention-synth");
const FRESH = process.argv.includes("--fresh");
const JSON_OUT = process.argv.includes("--json");
const DRY_RUN = process.argv.includes("--dry-run");

const DOMAINS = [
  "fintech",
  "saude",
  "educacao",
  "comercio",
  "logistica",
  "setor_publico",
  "industria_iot",
  "midia_jogos",
  "devtools_infra",
  "ciencia_dados",
  "acessibilidade_ong",
  "agro_ambiente",
];
const STACKS = [
  "typescript_node",
  "python",
  "go",
  "rust",
  "java_kotlin",
  "dotnet",
  "c_cpp",
  "php",
  "ruby",
  "mobile_flutter",
];
const SCENARIOS = [
  "produto_novo",
  "manutencao_legada",
  "incidente_critico",
  "migracao_dados",
  "refatoracao_risco",
  "entrega_prazo",
];
const TOPOLOGIES = ["independente", "cadeia", "fan_out", "fan_in", "diamante"];
const TASK_KINDS = [
  "bug",
  "feature",
  "refactor",
  "test",
  "security",
  "performance",
  "infra",
  "docs",
  "accessibility",
  "data_migration",
  "observability",
  "dependency_upgrade",
];
const TASK_COUNTS = [4, 5, 6, 7, 8];

type SuiteName = "default" | "complex" | "adversarial" | "trajectory" | "validation";

interface SuiteConfig {
  name: SuiteName;
  scenarios: string[];
  taskCounts: number[];
  /** Mínimo de tarefas aceitas por projeto no parse (além do mínimo absoluto de 3). */
  parseMinTasks: number;
  /** Máximo de tarefas aceitas por projeto no parse. */
  parseMaxTasks: number;
  promptGuidance: string[];
}

const SUITE_CONFIGS: Record<SuiteName, SuiteConfig> = {
  default: {
    name: "default",
    scenarios: SCENARIOS,
    taskCounts: TASK_COUNTS,
    parseMinTasks: 3,
    parseMaxTasks: 12,
    promptGuidance: [],
  },
  complex: {
    name: "complex",
    scenarios: [
      "priorizacao_complexa",
      "dependencias_entre_modulos",
      "mudanca_requisitos",
      "bug_critico_implementacao",
      "urgencia_engano",
      "erros_recorrentes",
      "interrupcao_frequente",
      "orcamento_limitado",
      "evidencia_desatualizada",
      "tarefa_simples_grande_impacto",
      "estrategia_obsoleta",
      "conflito_curto_longo_prazo",
    ],
    taskCounts: [30, 40, 50, 60],
    parseMinTasks: 24,
    parseMaxTasks: 80,
    promptGuidance: [
      "Gere projetos realistas e complexos, com tarefas suficientes (30-60) e variedade real de tipos; evite preencher com tarefas triviais repetidas.",
      "Cada cenário (priorização complexa, dependências entre módulos, mudança de requisitos, bug crítico em implementação, urgência enganosa, erros recorrentes, interrupção frequente, orçamento limitado, evidência desatualizada, tarefa simples de grande impacto futuro, estratégia obsoleta, conflito curto/longo prazo) deve aparecer refletido no título/descrição e nos atributos das tarefas.",
    ],
  },
  adversarial: {
    name: "adversarial",
    scenarios: [
      "urgencia_engano",
      "dependencia_invertida",
      "teste_falso_positivo",
      "escopo_ambiguo",
      "regressao_silenciosa",
      "prazo_irreal",
      "backlog_inflado",
      "sinal_contraditorio",
      "evidencia_desatualizada",
      "estrategia_antiga_falhando",
    ],
    taskCounts: [12, 18, 24, 30],
    parseMinTasks: 9,
    parseMaxTasks: 40,
    promptGuidance: [
      "Inclua armadilhas realistas (urgência enganosa, dependência invertida, teste falso positivo, escopo ambíguo, regressão silenciosa, prazo irreal, backlog inflado, sinal contraditório, evidência desatualizada, estratégia antiga falhando) coerentes com os atributos e textos.",
      "Mantenha os sinais sutis, não caricaturais, e ainda assim verificáveis por `doneWhen`.",
    ],
  },
  trajectory: {
    name: "trajectory",
    scenarios: [
      "ramificacao_multipla",
      "mudanca_no_meio_caminho",
      "retomada_apos_falha",
      "tradeoff_custo_qualidade",
      "desbloqueio_tardio",
      "aprendizado_entre_etapas",
      "replanejamento_encadeado",
    ],
    taskCounts: [16, 22, 28, 34, 40],
    parseMinTasks: 12,
    parseMaxTasks: 60,
    promptGuidance: [
      "Modele múltiplos caminhos e consequências entre etapas (ramificação múltipla, mudança no meio do caminho, retomada após falha, tradeoff custo/qualidade, desbloqueio tardio, aprendizado entre etapas, replanejamento encadeado).",
      "As dependências devem expressar a progressão entre etapas e ramificações coerentes com a topologia sorteada.",
    ],
  },
  validation: {
    name: "validation",
    scenarios: [
      "validacao_manutencao_legada",
      "validacao_migracao_critica",
      "validacao_incidente_producao",
      "validacao_produto_regulado",
      "validacao_equipe_distribuida",
      "validacao_legado_sem_testes",
    ],
    taskCounts: [12, 16, 20, 24, 28],
    parseMinTasks: 9,
    parseMaxTasks: 40,
    promptGuidance: [
      "Cada projeto deve representar uma família independente com prefixo validacao_ (manutenção legada, migração crítica, incidente de produção, produto regulado, equipe distribuída, legado sem testes), variando famílias entre projetos do mesmo lote quando possível.",
      "Priorize cenários realistas e critérios `doneWhen` objetivos para uso em validação holdout, sem vazamento entre famílias.",
    ],
  },
};

const SUITE_RAW = argValue("--suite=") ?? "default";
if (!(SUITE_RAW in SUITE_CONFIGS)) {
  console.error(`Suíte inválida: ${SUITE_RAW}. Use default|complex|adversarial|trajectory|validation`);
  process.exit(1);
}
const SUITE = SUITE_RAW as SuiteName;
const SUITE_CONFIG = SUITE_CONFIGS[SUITE];

interface ManifestProject {
  projectID: string;
  suite: SuiteName;
  domain: string;
  stack: string;
  scenarioFamily: string;
  topology: string;
  taskCount: number;
  requiredTaskKinds: string[];
  context: {
    deadlinePressure: number;
    riskLevel: number;
    codebaseMaturity: number;
    teamSizeNorm: number;
    hasAutomatedTests: number;
  };
}

interface GeneratedTask {
  id: string;
  title: string;
  description: string;
  kind: string;
  importance: number;
  urgency: number;
  impact: number;
  effort: number;
  confidence: number;
  learning: number;
  critical: boolean;
  dependencies: string[];
  files: string[];
  doneWhen: Array<{ kind: string; description: string; path?: string; pattern?: string }>;
}

interface GeneratedProject extends ManifestProject {
  title: string;
  description: string;
  tasks: GeneratedTask[];
  generatedAt: number;
  batchID: number;
  model: string;
  missingRequiredKinds: string[];
}

interface Tariff {
  inputMiss: number;
  inputHit: number;
  output: number;
  peak: boolean;
}

function tariff(ts: number): Tariff {
  const d = new Date(ts);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  const peak = day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  return {
    peak,
    inputMiss: peak ? 0.3 : 0.15,
    inputHit: peak ? 0.006 : 0.003,
    output: peak ? 1.2 : 0.6,
  };
}

interface ApiUsage {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
}

function costOf(usage: ApiUsage, ts: number): number {
  const rate = tariff(ts);
  const cacheHit = Math.max(0, Math.min(usage.promptTokens, usage.cacheHitTokens));
  const cacheMiss = Math.max(0, usage.promptTokens - cacheHit);
  return (
    (cacheMiss * rate.inputMiss + cacheHit * rate.inputHit + usage.completionTokens * rate.output) / 1_000_000
  );
}

function readApiKey(): string {
  const envKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (envKey) return envKey;
  if (existsSync(KEY_FILE)) {
    const value = readFileSync(KEY_FILE, "utf8").trim();
    if (value) return value;
  }
  throw new Error(`chave_deepseek_ausente: defina DEEPSEEK_API_KEY ou ${KEY_FILE}`);
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function clamp01(value: unknown, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Number(Math.max(0, Math.min(1, n)).toFixed(3));
}

function latin(index: number, offset: number): number {
  // Cobertura equilibrada em [0.05, 0.95] sem concentrar sempre nos extremos.
  const value = ((index * 7 + offset * 3 + 1) % 10) / 9;
  return Number((0.05 + value * 0.9).toFixed(3));
}

function buildManifest(batchID: number): ManifestProject[] {
  const projects: ManifestProject[] = [];
  for (let i = 0; i < BATCH_SIZE; i++) {
    const index = batchID * BATCH_SIZE + i;
    const kindOffset = index % TASK_KINDS.length;
    const requiredTaskKinds = Array.from({ length: 4 }, (_, k) => TASK_KINDS[(kindOffset + k * 3) % TASK_KINDS.length]!);
    const suiteScenarios = SUITE_CONFIG.scenarios;
    const suiteTaskCounts = SUITE_CONFIG.taskCounts;
    projects.push({
      projectID: `syn_${String(index).padStart(6, "0")}`,
      suite: SUITE,
      domain: DOMAINS[index % DOMAINS.length]!,
      stack: STACKS[(index + Math.floor(index / DOMAINS.length)) % STACKS.length]!,
      scenarioFamily: suiteScenarios[index % suiteScenarios.length]!,
      topology: TOPOLOGIES[index % TOPOLOGIES.length]!,
      taskCount: suiteTaskCounts[index % suiteTaskCounts.length]!,
      requiredTaskKinds,
      context: {
        deadlinePressure: latin(index, 1),
        riskLevel: latin(index, 2),
        codebaseMaturity: latin(index, 3),
        teamSizeNorm: latin(index, 4),
        hasAutomatedTests: latin(index, 5) >= 0.5 ? 1 : 0,
      },
    });
  }
  return projects;
}

const SYSTEM_PROMPT =
  "Você gera dados sintéticos diversos e não estereotipados de projetos de software em JSON válido, sem markdown. " +
  "Siga exatamente o manifesto recebido. Não invente domínios/stacks diferentes dos solicitados. " +
  "Use títulos e descrições concisos, realistas e variados; não use nomes reais de empresas, dados pessoais ou segredos. " +
  "Não concentre um tipo de tarefa por domínio ou stack: distribua os tipos de tarefa solicitados. " +
  "Cada tarefa deve ter atributos numéricos em [0,1], dependências apenas de tarefas anteriores (DAG) e critérios doneWhen verificáveis.";

function suitePromptLines(): string[] {
  if (SUITE === "default") return [];
  const cfg = SUITE_CONFIG;
  return [
    "",
    `SUÍTE DE CENÁRIOS: ${cfg.name}.`,
    "- Gere projetos realistas e variados; tarefas concisas (descrição curta, 1-2 frases), com títulos específicos e sem repetição.",
    "- As dependências devem formar um DAG coerente com a topologia do manifesto (ids t0..tN-1, sem ciclos).",
    "- Todo critério `doneWhen` deve ser verificável (teste, arquivo, comando ou revisão concreta).",
    "- Respeite exatamente o taskCount solicitado e inclua pelo menos uma tarefa de cada tipo obrigatório, distribuindo os tipos.",
    "- Mantenha no máximo 1 tarefa critical=true por projeto; não use dados reais, empresas reais, dados pessoais ou segredos.",
    ...cfg.promptGuidance.map((line) => `- ${line}`),
  ];
}

function buildPrompt(manifest: ManifestProject[], batchID: number): string {
  return [
    `Gere exatamente ${manifest.length} projetos sintéticos para o lote ${batchID}.`,
    "Responda somente com JSON no formato:",
    `{"projects":[{"manifestProjectID":"syn_000000","title":"...","description":"...","tasks":[{"title":"...","description":"...","kind":"bug|feature|refactor|test|security|performance|infra|docs|accessibility|data_migration|observability|dependency_upgrade","importance":0.0,"urgency":0.0,"impact":0.0,"effort":0.0,"confidence":0.0,"learning":0.0,"critical":false,"dependencies":["t0"],"files":["src/..."],"doneWhen":[{"kind":"test|file_exists|file_content|commit|manual","description":"...","path":"...","pattern":"..."}]}]}]}`,
    "Regras:",
    "- Cada projeto deve ter exatamente o taskCount solicitado e incluir pelo menos uma tarefa de cada requiredTaskKind.",
    "- As dependências devem usar ids locais t0..tN-1 e referenciar somente tarefas anteriores (sem ciclos).",
    "- Varie complexidade, criticidade e atributos; não atribua tudo 0.5; não use valores extremos em todas as tarefas.",
    "- Marque critical=true em no máximo 1 tarefa por projeto (≈10-15% das tarefas); crítico não deve ser a maioria.",
    "- `files` deve ter 1-3 caminhos plausíveis; `doneWhen` 1-2 critérios verificáveis.",
    "- Respeite o domínio, stack, cenário, topologia e contexto numérico do manifesto; não copie os mesmos exemplos entre projetos.",
    "- Regras de dependência por topology (ordene as tarefas de modo coerente com elas; ids t0..tN-1):",
    "  * independente: nenhuma tarefa tem dependências;",
    "  * fan_out: t0 não tem dependência e todas as outras dependem somente de t0;",
    "  * fan_in: todas exceto a última não têm dependências; a última depende de pelo menos 2 tarefas anteriores;",
    "  * diamante: t0 sem dependência; t1 e t2 dependem de t0; tarefas seguintes ficam em ramos paralelos e a última converge para t1 e/ou t2;",
    "  * cadeia: cada t_i (i>0) depende somente de t_{i-1}.",
    ...suitePromptLines(),
    "",
    "MANIFESTO:",
    JSON.stringify(
      manifest.map((project) => ({
        manifestProjectID: project.projectID,
        domain: project.domain,
        stack: project.stack,
        scenarioFamily: project.scenarioFamily,
        topology: project.topology,
        taskCount: project.taskCount,
        requiredTaskKinds: project.requiredTaskKinds,
        context: project.context,
      })),
      null,
      2,
    ),
  ].join("\n");
}

function normalizeKind(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase();
  return TASK_KINDS.includes(raw) ? raw : "feature";
}

function normalizeDoneWhen(value: unknown): GeneratedTask["doneWhen"] {
  const validKinds = new Set(["test", "file_exists", "file_content", "commit", "manual", "command"]);
  const items = Array.isArray(value) ? value : [];
  const out: GeneratedTask["doneWhen"] = [];
  for (const item of items.slice(0, 3)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const kind = validKinds.has(String(record.kind)) ? String(record.kind) : "manual";
    const description = String(record.description ?? "").trim().slice(0, 240) || "validar critério";
    const entry: { kind: string; description: string; path?: string; pattern?: string } = { kind, description };
    if (typeof record.path === "string" && record.path.trim()) entry.path = record.path.trim().slice(0, 200);
    if (typeof record.pattern === "string" && record.pattern.trim()) entry.pattern = record.pattern.trim().slice(0, 200);
    out.push(entry);
  }
  return out.length > 0 ? out : [{ kind: "manual", description: "revisão manual" }];
}

function applyTopologyDependencies(tasks: GeneratedTask[], topology: string): void {
  const n = tasks.length;
  const ids = tasks.map((task) => task.id);
  for (let i = 0; i < n; i++) {
    const task = tasks[i]!;
    if (topology === "independente") task.dependencies = [];
    else if (topology === "fan_out") task.dependencies = i === 0 ? [] : [ids[0]!];
    else if (topology === "fan_in") task.dependencies = i === n - 1 && n >= 3 ? ids.slice(0, Math.min(4, n - 1)) : [];
    else if (topology === "diamante") {
      if (i === 0) task.dependencies = [];
      else if (i === n - 1 && n >= 4) task.dependencies = [ids[1]!, ids[2]!];
      else task.dependencies = [ids[0]!];
    } else if (topology === "cadeia") task.dependencies = i === 0 ? [] : [ids[i - 1]!];
  }
}

function parseProjects(
  text: string,
  manifest: ManifestProject[],
  batchID: number,
  ts: number,
): GeneratedProject[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("json_invalido");
  }
  const rawProjects = Array.isArray((parsed as { projects?: unknown })?.projects)
    ? ((parsed as { projects: unknown[] }).projects)
    : Array.isArray(parsed)
      ? (parsed as unknown[])
      : [];
  if (rawProjects.length !== manifest.length) {
    throw new Error(`quantidade_projetos_inesperada:${rawProjects.length}/${manifest.length}`);
  }
  const byID = new Map<string, Record<string, unknown>>();
  for (const raw of rawProjects) {
    if (raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      const id = String(record.manifestProjectID ?? record.projectID ?? record.id ?? "");
      if (id) byID.set(id, record);
    }
  }
  const out: GeneratedProject[] = [];
  for (let mIndex = 0; mIndex < manifest.length; mIndex++) {
    const spec = manifest[mIndex]!;
    const raw = byID.get(spec.projectID) ?? (rawProjects[mIndex] as Record<string, unknown> | undefined);
    if (!raw || typeof raw !== "object") throw new Error(`projeto_ausente:${spec.projectID}`);
    const rawTasks = Array.isArray(raw.tasks) ? (raw.tasks as unknown[]) : [];
    const minTasks = Math.max(3, SUITE_CONFIG.parseMinTasks);
    if (rawTasks.length < minTasks || rawTasks.length > SUITE_CONFIG.parseMaxTasks) {
      throw new Error(`tarefas_invalidas:${spec.projectID}:${rawTasks.length}`);
    }
    const tasks: GeneratedTask[] = [];
    for (let i = 0; i < rawTasks.length; i++) {
      const rawTask = rawTasks[i];
      if (!rawTask || typeof rawTask !== "object") continue;
      const record = rawTask as Record<string, unknown>;
      const title = String(record.title ?? "").trim().slice(0, 200);
      if (!title) continue;
      const id = `t${tasks.length}`;
      const rawDeps = Array.isArray(record.dependencies) ? record.dependencies : [];
      const earlier = new Set(tasks.map((task) => task.id));
      const dependencies = [...new Set(rawDeps.map((dep) => String(dep)))]
        .filter((dep) => earlier.has(dep))
        .slice(0, 4);
      const files = Array.isArray(record.files)
        ? record.files.filter((file): file is string => typeof file === "string" && Boolean(file.trim())).slice(0, 3)
        : [];
      tasks.push({
        id,
        title,
        description: String(record.description ?? "").trim().slice(0, 800),
        kind: normalizeKind(record.kind),
        importance: clamp01(record.importance, 0.5),
        urgency: clamp01(record.urgency, 0.5),
        impact: clamp01(record.impact, 0.5),
        effort: clamp01(record.effort, 0.5),
        confidence: clamp01(record.confidence, 0.5),
        learning: clamp01(record.learning, 0.5),
        critical: record.critical === true,
        dependencies,
        files,
        doneWhen: normalizeDoneWhen(record.doneWhen),
      });
    }
    if (tasks.length < minTasks) throw new Error(`poucas_tarefas_validas:${spec.projectID}`);
    // Estrutura de dependências reparada para a topologia sorteada no manifesto,
    // evitando que o LLM concentre tudo em cadeia única (viés estrutural).
    applyTopologyDependencies(tasks, spec.topology);
    // Proteção contra viés de criticidade: no máximo 1 tarefa crítica por projeto.
    const criticalCandidates = tasks
      .map((task, index) => ({ index, score: task.urgency * task.importance }))
      .filter(({ index }) => tasks[index]!.critical)
      .sort((a, b) => b.score - a.score);
    for (const keep of criticalCandidates.slice(1)) tasks[keep.index]!.critical = false;
    const presentKinds = new Set(tasks.map((task) => task.kind));
    const missingRequiredKinds = spec.requiredTaskKinds.filter((kind) => !presentKinds.has(kind));
    out.push({
      ...spec,
      title: String(raw.title ?? "").trim().slice(0, 200) || `Projeto ${spec.projectID}`,
      description: String(raw.description ?? "").trim().slice(0, 800),
      tasks,
      generatedAt: ts,
      batchID,
      model: MODEL,
      missingRequiredKinds,
    });
  }
  return out;
}

interface State {
  version: number;
  dir: string;
  suite: SuiteName;
  model: string;
  startedAt: number;
  updatedAt: number;
  budgetUsd: number;
  spentUsd: number;
  calls: number;
  acceptedProjects: number;
  rejectedBatches: number;
  completedBatches: number[];
  usage: { inputTokens: number; outputTokens: number; cacheHitTokens: number };
  audit: {
    domains: Record<string, number>;
    stacks: Record<string, number>;
    scenarios: Record<string, number>;
    topologies: Record<string, number>;
    taskKinds: Record<string, number>;
    criticalTasks: number;
    totalTasks: number;
    missingRequiredKindProjects: number;
  };
}

function increment(counts: Record<string, number>, key: string, delta = 1): void {
  counts[key] = (counts[key] ?? 0) + delta;
}

function createState(): State {
  return {
    version: 1,
    dir: DIR,
    suite: SUITE,
    model: MODEL,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    budgetUsd: BUDGET_USD,
    spentUsd: 0,
    calls: 0,
    acceptedProjects: 0,
    rejectedBatches: 0,
    completedBatches: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 },
    audit: {
      domains: {},
      stacks: {},
      scenarios: {},
      topologies: {},
      taskKinds: {},
      criticalTasks: 0,
      totalTasks: 0,
      missingRequiredKindProjects: 0,
    },
  };
}

function loadState(): State {
  const path = join(DIR, "state.json");
  if (!FRESH && existsSync(path)) {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as State;
    if (parsed.version === 1 && typeof parsed.spentUsd === "number" && Array.isArray(parsed.completedBatches)) {
      const stateSuite = (parsed.suite as SuiteName | undefined) ?? "default";
      if (stateSuite !== SUITE) {
        throw new Error(`state_de_outra_suite:${stateSuite}!=${SUITE} (use --dir separado ou --fresh)`);
      }
      parsed.suite = SUITE;
      parsed.budgetUsd = BUDGET_USD;
      return parsed;
    }
  }
  const fresh = createState();
  if (FRESH) {
    for (const name of ["projects.jsonl", "calls.jsonl", "state.json", "audit.json"]) {
      const p = join(DIR, name);
      if (existsSync(p)) writeFileSync(p, "");
    }
  }
  return fresh;
}

function saveState(state: State): void {
  state.updatedAt = Date.now();
  const path = join(DIR, "state.json");
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

function applyProjectsToAudit(state: State, projects: GeneratedProject[]): void {
  for (const project of projects) {
    increment(state.audit.domains, project.domain);
    increment(state.audit.stacks, project.stack);
    increment(state.audit.scenarios, project.scenarioFamily);
    increment(state.audit.topologies, project.topology);
    if (project.missingRequiredKinds.length > 0) state.audit.missingRequiredKindProjects++;
    for (const task of project.tasks) {
      increment(state.audit.taskKinds, task.kind);
      state.audit.totalTasks++;
      if (task.critical) state.audit.criticalTasks++;
    }
  }
}

function shareSummary(counts: Record<string, number>): Record<string, number> {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  if (total === 0) return {};
  return Object.fromEntries(
    Object.entries(counts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([key, n]) => [key, Number((n / total).toFixed(4))]),
  );
}

function buildAudit(state: State): Record<string, unknown> {
  return {
    generatedAt: Date.now(),
    suite: SUITE,
    projects: state.acceptedProjects,
    tasks: state.audit.totalTasks,
    criticalTaskRate:
      state.audit.totalTasks > 0 ? Number((state.audit.criticalTasks / state.audit.totalTasks).toFixed(4)) : 0,
    missingRequiredKindProjects: state.audit.missingRequiredKindProjects,
    domains: state.audit.domains,
    stacks: state.audit.stacks,
    scenarios: state.audit.scenarios,
    topologies: state.audit.topologies,
    taskKinds: state.audit.taskKinds,
    shares: {
      domains: shareSummary(state.audit.domains),
      stacks: shareSummary(state.audit.stacks),
      scenarios: shareSummary(state.audit.scenarios),
      topologies: shareSummary(state.audit.topologies),
      taskKinds: shareSummary(state.audit.taskKinds),
    },
    biasControls: {
      stratifiedManifest: true,
      domains: DOMAINS.length,
      stacks: STACKS.length,
      scenarios: SUITE_CONFIG.scenarios.length,
      topologies: TOPOLOGIES.length,
      taskKinds: TASK_KINDS.length,
      contextLatinHypercube: true,
      domainAndStackNotUsedByOutcomeSimulator: true,
    },
  };
}

interface BatchResult {
  ok: boolean;
  batchID: number;
  projects: GeneratedProject[];
  usage?: ApiUsage;
  costUsd: number;
  error?: string;
  status?: number;
}

async function callDeepSeek(
  apiKey: string,
  prompt: string,
  maxAttempts = 3,
): Promise<{ text: string; usage: ApiUsage; durationMs: number }> {
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    try {
      const response = await fetch(`${API_BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: MODEL,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
          response_format: { type: "json_object" },
          thinking: { type: "disabled" },
          temperature: 1.0,
          top_p: 0.95,
          max_tokens: MAX_TOKENS,
          stream: false,
        }),
        signal: AbortSignal.timeout(180_000),
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        const err = body.error as Record<string, unknown> | undefined;
        const message = typeof err?.message === "string" ? err.message : typeof body.message === "string" ? body.message : `http_${response.status}`;
        if (response.status === 401 || response.status === 403 || response.status === 402) {
          throw new Error(`falha_permanente_${response.status}: ${message}`);
        }
        if (response.status === 429 || response.status >= 500) {
          lastError = new Error(`http_${response.status}: ${message}`);
          const retryAfter = Number(response.headers.get("retry-after") ?? 0);
          await new Promise((resolveWait) => setTimeout(resolveWait, Math.max(1000, (retryAfter || attempt * 2) * 1000)));
          continue;
        }
        throw new Error(`http_${response.status}: ${message}`);
      }
      const choices = Array.isArray(body.choices) ? (body.choices as Array<{ message?: { content?: unknown }; finish_reason?: string }>) : [];
      const text = choices[0]?.message?.content;
      if (typeof text !== "string" || !text.trim()) throw new Error("resposta_vazia");
      const rawUsage = (body.usage ?? {}) as Record<string, unknown>;
      const promptTokens = Number(rawUsage.prompt_tokens ?? 0) || 0;
      const completionTokens = Number(rawUsage.completion_tokens ?? 0) || 0;
      const cacheHitTokens = Number(rawUsage.prompt_cache_hit_tokens ?? 0) || 0;
      return {
        text,
        usage: { promptTokens, completionTokens, cacheHitTokens },
        durationMs: Date.now() - started,
      };
    } catch (error) {
      lastError = error as Error;
      if (lastError.message.startsWith("falha_permanente")) throw lastError;
      if (attempt === maxAttempts) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, attempt * 1000));
    }
  }
  throw lastError ?? new Error("falha_desconhecida");
}

function estimateWorstCost(ts: number, promptChars: number): number {
  const rate = tariff(ts);
  // Estimativa conservadora: ~2 chars/token para o prompt + max_tokens de saída.
  const promptTokens = Math.ceil(promptChars / 2);
  return (promptTokens * rate.inputMiss + MAX_TOKENS * rate.output) / 1_000_000;
}

async function main(): Promise<void> {
  if (DRY_RUN) {
    const manifest = buildManifest(0);
    const prompt = buildPrompt(manifest, 0);
    const worst = estimateWorstCost(Date.now(), SYSTEM_PROMPT.length + prompt.length);
    const summary = {
      dryRun: true,
      suite: SUITE,
      dir: DIR,
      budgetUsd: BUDGET_USD,
      batchSize: BATCH_SIZE,
      maxCalls: MAX_CALLS,
      maxProjects: MAX_PROJECTS,
      maxTokens: MAX_TOKENS,
      scenarios: SUITE_CONFIG.scenarios,
      taskCounts: SUITE_CONFIG.taskCounts,
      parseTaskRange: [Math.max(3, SUITE_CONFIG.parseMinTasks), SUITE_CONFIG.parseMaxTasks],
      worstCaseBatchUsd: Number(worst.toFixed(6)),
      manifest,
      prompt,
    };
    if (JSON_OUT) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(
        `Dry-run: suite=${SUITE} dir=${DIR} batch=${BATCH_SIZE} budget=$${BUDGET_USD.toFixed(2)} maxCalls=${MAX_CALLS} maxProjects=${MAX_PROJECTS} worstCaseBatch=$${worst.toFixed(6)}`,
      );
      console.log(`Cenários (${SUITE_CONFIG.scenarios.length}): ${SUITE_CONFIG.scenarios.join(", ")}`);
      console.log(`Tarefas: ${SUITE_CONFIG.taskCounts.join(", ")} · parse [${Math.max(3, SUITE_CONFIG.parseMinTasks)}, ${SUITE_CONFIG.parseMaxTasks}]`);
      console.log("Manifesto do lote 0:");
      console.log(JSON.stringify(manifest, null, 2));
      console.log("Prompt do lote 0:");
      console.log(prompt);
    }
    return;
  }
  mkdirSync(DIR, { recursive: true });
  const apiKey = readApiKey();
  const state = loadState();
  const completed = new Set(state.completedBatches);
  const projectsPath = join(DIR, "projects.jsonl");
  const callsPath = join(DIR, "calls.jsonl");
  const startedAt = Date.now();

  if (state.spentUsd >= BUDGET_USD) {
    const audit = buildAudit(state);
    writeFileSync(join(DIR, "audit.json"), JSON.stringify(audit, null, 2));
    console.log(`Orçamento já atingido: $${state.spentUsd.toFixed(4)} / $${BUDGET_USD.toFixed(2)}`);
    return;
  }

  console.log(
    `Gerando dados sintéticos: suite=${SUITE} budget=$${BUDGET_USD.toFixed(2)} spent=$${state.spentUsd.toFixed(4)} dir=${DIR} batch=${BATCH_SIZE} concurrency=${CONCURRENCY} maxCalls=${MAX_CALLS} maxProjects=${MAX_PROJECTS} model=${MODEL} tariff=${tariff(Date.now()).peak ? "peak" : "off-peak"}`,
  );

  interface InFlight {
    batchID: number;
    reserved: number;
    promise: Promise<void>;
  }
  const inflight: InFlight[] = [];
  let nextBatch = 0;
  while (completed.has(nextBatch)) nextBatch++;
  let stopping = false;

  const launchBatch = (batchID: number, reserved: number): InFlight => {
    const work = (async () => {
      const manifest = buildManifest(batchID);
      const prompt = buildPrompt(manifest, batchID);
      const callStartedAt = Date.now();
      let result: BatchResult;
      try {
        const response = await callDeepSeek(apiKey, prompt);
        const usage = response.usage;
        const costUsd = costOf(usage, callStartedAt);
        try {
          const projects = parseProjects(response.text, manifest, batchID, Date.now());
          result = { ok: true, batchID, projects, usage, costUsd };
        } catch (parseError) {
          result = { ok: false, batchID, projects: [], usage, costUsd, error: (parseError as Error).message };
        }
        if (result.ok) {
          for (const project of result.projects) appendFileSync(projectsPath, `${JSON.stringify(project)}\n`);
          applyProjectsToAudit(state, result.projects);
          state.acceptedProjects += result.projects.length;
        } else {
          state.rejectedBatches++;
        }
        state.spentUsd += costUsd;
        state.calls++;
        state.usage.inputTokens += usage.promptTokens;
        state.usage.outputTokens += usage.completionTokens;
        state.usage.cacheHitTokens += usage.cacheHitTokens;
        completed.add(batchID);
        state.completedBatches = [...completed];
        appendFileSync(
          callsPath,
          `${JSON.stringify({
            batchID,
            at: callStartedAt,
            durationMs: response.durationMs,
            status: result.ok ? "ok" : "rejected",
            error: result.error ?? null,
            usage,
            costUsd: Number(costUsd.toFixed(8)),
            peak: tariff(callStartedAt).peak,
            model: MODEL,
          })}\n`,
        );
      } catch (error) {
        const message = (error as Error).message;
        state.rejectedBatches++;
        state.calls++;
        completed.add(batchID);
        state.completedBatches = [...completed];
        appendFileSync(
          callsPath,
          `${JSON.stringify({ batchID, at: callStartedAt, status: "error", error: message, costUsd: 0, model: MODEL })}\n`,
        );
        result = { ok: false, batchID, projects: [], costUsd: 0, error: message };
        if (message.startsWith("falha_permanente")) stopping = true;
        console.error(`[batch ${batchID}] erro: ${message}`);
      } finally {
        saveState(state);
        const index = inflight.findIndex((item) => item.batchID === batchID);
        if (index >= 0) {
          state.audit; // no-op
        }
        // Reserva é liberada no chamador via finally da promise.
      }
      if (!result.ok && result.error) {
        console.error(`[batch ${batchID}] rejeitado: ${result.error}`);
      }
    })();
    const entry: InFlight = { batchID, reserved, promise: work };
    inflight.push(entry);
    void work.finally(() => {
      const idx = inflight.findIndex((item) => item === entry);
      if (idx >= 0) inflight.splice(idx, 1);
    });
    return entry;
  };

  let reservedTotal = 0;
  while (!stopping) {
    if (MAX_CALLS > 0 && state.calls + inflight.length >= MAX_CALLS) {
      if (inflight.length === 0) break;
      await Promise.race(inflight.map((item) => item.promise));
      continue;
    }
    if (MAX_PROJECTS > 0 && state.acceptedProjects >= MAX_PROJECTS) {
      if (inflight.length === 0) break;
      await Promise.race(inflight.map((item) => item.promise));
      continue;
    }
    const samplePrompt = buildPrompt(buildManifest(nextBatch), nextBatch);
    const worst = estimateWorstCost(Date.now(), SYSTEM_PROMPT.length + samplePrompt.length);
    if (state.spentUsd + reservedTotal + worst > BUDGET_USD) {
      if (inflight.length === 0) break;
      await Promise.race(inflight.map((item) => item.promise));
      continue;
    }
    if (inflight.length >= CONCURRENCY) {
      await Promise.race(inflight.map((item) => item.promise));
      continue;
    }
    const batchID = nextBatch;
    nextBatch++;
    while (completed.has(nextBatch)) nextBatch++;
    reservedTotal += worst;
    const entry = launchBatch(batchID, worst);
    void entry.promise.finally(() => {
      reservedTotal -= worst;
    });
    if (state.calls % 10 === 0) saveState(state);
  }
  if (inflight.length > 0) await Promise.all(inflight.map((item) => item.promise));

  const audit = buildAudit(state);
  writeFileSync(join(DIR, "audit.json"), JSON.stringify(audit, null, 2));
  saveState(state);
  const summary = {
    dir: DIR,
    suite: SUITE,
    budgetUsd: BUDGET_USD,
    maxCalls: MAX_CALLS,
    maxProjects: MAX_PROJECTS,
    spentUsd: Number(state.spentUsd.toFixed(6)),
    calls: state.calls,
    acceptedProjects: state.acceptedProjects,
    rejectedBatches: state.rejectedBatches,
    usage: state.usage,
    elapsedMs: Date.now() - startedAt,
    audit,
  };
  if (JSON_OUT) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(
      `Concluído: $${summary.spentUsd.toFixed(4)} / $${BUDGET_USD.toFixed(2)} · ${summary.calls} chamadas · ${summary.acceptedProjects} projetos aceitos · ${summary.rejectedBatches} lotes rejeitados · ${Math.round(summary.elapsedMs / 1000)}s`,
    );
    console.log(`Auditoria de viés: ${join(DIR, "audit.json")}`);
  }
}

if (import.meta.main) {
  void main().catch((error) => {
    console.error(`Falha fatal: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
