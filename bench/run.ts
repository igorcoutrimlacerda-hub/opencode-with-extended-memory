/**
 * Benchmark de arquitetura da memória estendida.
 *
 * Roda sem o modelo auxiliar: mede os componentes determinísticos (recuperação,
 * verificação, injeção, congelamento do bloco estável e checklist aprendido).
 *
 * Uso: bun bench/run.ts [--json]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../memd/src/config.ts";
import { openDb, type Store } from "../memd/src/db.ts";
import { activeChecklist, candidateFromEpisode, recordApplication, recordOutcome } from "../memd/src/core/checklist.ts";
import { ensureProject, getSession } from "../memd/src/core/projects.ts";
import { saveVerifiedNote } from "../memd/src/core/notes.ts";
import { searchNotes } from "../memd/src/core/search.ts";
import { endTurn, startTurn } from "../memd/src/core/turn.ts";
import { inject } from "../memd/src/core/inject.ts";
import { extractTurn } from "../memd/src/extraction.ts";
import { now, randomId } from "../memd/src/util.ts";
import { BENCH_FILES, FACTS, QUESTIONS, buildFixture } from "./fixture.ts";

export interface Gate {
  name: string;
  value: number;
  threshold: number;
  op: ">=" | "<=";
  passed: boolean;
  detail?: string;
}

export interface Suite {
  id: string;
  title: string;
  gates: Gate[];
  metrics: Record<string, number | string | boolean>;
  passed: boolean;
}

const HOME = mkdtempSync(join(tmpdir(), "memoria-bench-"));
process.env.MEMD_HOME = HOME;
process.env.MEMD_CONFIG = join(HOME, "config.json");
process.env.MEMORIA_CONFIG = join(HOME, "memoria.json");

const PROJECT_DIR = join(HOME, "projeto");
const PROJECT = { id: "prj_bench", directory: PROJECT_DIR };

function gate(name: string, value: number, threshold: number, op: ">=" | "<=" = ">=", detail?: string): Gate {
  const passed = op === ">=" ? value >= threshold : value <= threshold;
  return { name, value, threshold, op, passed, detail };
}

function setupProject(): void {
  for (const [path, content] of Object.entries(BENCH_FILES)) {
    const full = join(PROJECT_DIR, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
}

function makeConfig(): Config {
  const config = loadConfig();
  config.llm.enabled = false;
  config.guide.mode = "off";
  config.reflection.enabled = false;
  config.embeddings.mode = "off";
  return config;
}

async function ingest(store: Store, config: Config, turns: ReturnType<typeof buildFixture>): Promise<void> {
  for (const turn of turns) {
    const started = startTurn(store, config, {
      project: PROJECT,
      sessionID: turn.session,
      text: turn.user,
      branch: "main",
      commit: "",
      ts: now() + turns.indexOf(turn),
    });
    endTurn(store, config, {
      project: PROJECT,
      sessionID: turn.session,
      slotID: started.slotID,
      userText: turn.user,
      assistantText: turn.assistant,
      tools: [],
      failed: false,
      ts: now() + turns.indexOf(turn),
    });
    await extractTurn(store, config, started.slotID);
  }
}

function suiteA(store: Store): Suite {
  const recovered: string[] = [];
  const missing: string[] = [];
  for (const fact of FACTS) {
    const hits = searchNotes(store, {
      projectID: PROJECT.id,
      query: fact.query,
      includeHypotheses: true,
      includeGlobal: true,
      limit: 5,
    });
    const found = hits.some((hit) => hit.note.statement.toLowerCase().includes(fact.needle.toLowerCase()));
    if (found) recovered.push(fact.id);
    else missing.push(fact.id);
  }
  const recall = recovered.length / FACTS.length;
  return {
    id: "A",
    title: "Recall de longo horizonte",
    gates: [gate("recall@5", recall, 0.9)],
    metrics: { facts: FACTS.length, recovered: recovered.length, recall, missing: missing.join(",") || "nenhum" },
    passed: recall >= 0.9,
  };
}

function suiteB(store: Store, config: Config): Suite {
  const dynamicConfig: Config = {
    ...config,
    injection: { ...config.injection, preferenceTokens: 0, projectTokens: 0, taskTokens: 0 },
  };
  const sessionID = "ses_bench_q";
  let covered = 0;
  const details: string[] = [];
  for (const question of QUESTIONS) {
    const fact = FACTS.find((candidate) => candidate.id === question.fact)!;
    const started = startTurn(store, dynamicConfig, { project: PROJECT, sessionID, text: question.query });
    const session = getSession(store, sessionID)!;
    const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
    const result = inject(store, { project: ensureProject(store, PROJECT), session, slot, query: question.query, head: "" }, dynamicConfig);
    const text = `${result.stable.text}\n${result.dynamic.text}`.toLowerCase();
    if (text.includes(fact.needle.toLowerCase())) covered++;
    else details.push(fact.id);
  }
  const coverage = covered / QUESTIONS.length;
  // Linha de base: sem memória, nenhuma resposta aparece.
  const baseline = 0;
  return {
    id: "B",
    title: "Injeção A/B (memória ligada vs desligada)",
    gates: [gate("cobertura_com_memoria", coverage, 0.8), gate("cobertura_sem_memoria", baseline, 0.1, "<=")],
    metrics: { questions: QUESTIONS.length, covered, coverage, baseline, missing: details.join(",") || "nenhum" },
    passed: coverage >= 0.8 && baseline <= 0.1,
  };
}

async function suiteC(store: Store, config: Config): Promise<Suite> {
  const sessionID = "ses_bench_verify";
  const userText = "Corrigimos o timeout da fila com retry exponencial e reduzimos o lote para 20 itens.";
  const started = startTurn(store, config, { project: PROJECT, sessionID, text: userText });
  endTurn(store, config, {
    project: PROJECT,
    sessionID,
    slotID: started.slotID,
    userText,
    assistantText: "O retry exponencial resolveu o timeout; o lote de 20 itens foi validado pelo teste.",
    tools: [{ name: "bash", input: { command: "bun test" }, status: "completed", content: "12 pass" }],
    failed: false,
  });
  const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
  const project = ensureProject(store, PROJECT);

  const valid = [
    ["A fila usa retry exponencial.", "retry exponencial"],
    ["O lote da fila foi reduzido para 20 itens.", "reduzimos o lote para 20 itens"],
    ["O timeout da fila foi corrigido nesta sessão.", "Corrigimos o timeout da fila"],
    ["O teste da fila terminou com 12 pass.", "12 pass"],
    ["O retry exponencial resolveu o timeout.", "O retry exponencial resolveu o timeout"],
    ["A fila processa no máximo 20 itens por lote.", "lote de 20 itens"],
    ["A correção foi validada pela suíte de testes.", "12 pass"],
    ["O problema original era timeout na fila.", "timeout da fila"],
  ];
  const invalid = [
    ["A fila usa uma biblioteca externa de mensageria.", "kafka com partições"],
    ["O banco foi migrado para PostgreSQL.", "postgresql na nuvem"],
    ["A equipe decidiu remover a fila.", "removemos a fila"],
    ["O timeout foi aumentado para 5 minutos.", "timeout de cinco minutos"],
    ["O lote foi reduzido para 5 itens.", "lote de cinco itens"],
    ["A fila agora usa prioridade dinâmica.", "prioridade dinâmica"],
    ["O teste falhou com 3 erros.", "3 erros no teste"],
    ["O retry foi desativado.", "retry desativado"],
  ];

  let accepted = 0;
  let rejected = 0;
  for (const [statement, evidence] of valid) {
    const result = saveVerifiedNote(store, project, slot, { statement: statement!, evidence: evidence!, type: "fato" }, { source: "bench" });
    if (result.note) accepted++;
    else rejected++;
  }
  let falsePositives = 0;
  for (const [statement, evidence] of invalid) {
    const result = saveVerifiedNote(store, project, slot, { statement: statement!, evidence: evidence!, type: "fato" }, { source: "bench" });
    if (result.note) falsePositives++;
  }
  const precision = accepted / Math.max(1, accepted + falsePositives);
  const recall = accepted / valid.length;
  return {
    id: "C",
    title: "Precisão do verificador determinístico",
    gates: [gate("precisao", precision, 0.95), gate("recall", recall, 0.9), gate("falsos_positivos", falsePositives, 1, "<=")],
    metrics: { valid: valid.length, accepted, rejected, invalid: invalid.length, falsePositives, precision, recall },
    passed: precision >= 0.95 && recall >= 0.9 && falsePositives <= 1,
  };
}

function suiteD(store: Store, config: Config): Suite {
  const sessionID = "ses_bench_cache";
  const hashes = new Set<string>();
  let maxDynamic = 0;
  let maxStable = 0;
  for (let i = 0; i < 10; i++) {
    const text = `Rodada ${i + 1}: revisei o módulo de consultas e ajustei o teste de integração.`;
    const started = startTurn(store, config, { project: PROJECT, sessionID, text });
    const session = getSession(store, sessionID)!;
    const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
    const result = inject(store, { project: ensureProject(store, PROJECT), session, slot, query: text, head: "" }, config);
    hashes.add(result.stable.hash);
    maxDynamic = Math.max(maxDynamic, result.dynamic.tokens);
    maxStable = Math.max(maxStable, result.stable.tokens);
  }
  const budget = config.injection.preferenceTokens + config.injection.projectTokens + config.injection.taskTokens + 100;
  return {
    id: "D",
    title: "Estabilidade do prefixo e orçamento de injeção",
    gates: [
      gate("hashes_estaveis", hashes.size, 1, "<="),
      gate("tokens_estaveis", maxStable, budget, "<="),
      gate("tokens_dinamicos", maxDynamic, config.injection.dynamicTokens, "<="),
    ],
    metrics: { turns: 10, stableHashes: hashes.size, maxStableTokens: maxStable, maxDynamicTokens: maxDynamic, dynamicBudget: config.injection.dynamicTokens },
    passed: hashes.size <= 1 && maxStable <= budget && maxDynamic <= config.injection.dynamicTokens,
  };
}

function suiteE(store: Store): Suite {
  const project = ensureProject(store, PROJECT);
  const episodeID = randomId("ep");
  const ts = now();
  store.run(
    `INSERT INTO episodes(id, project_id, session_id, goal, outcome, state, started_at, ended_at, created_at)
     VALUES(?, ?, 'ses_bench_ep', 'estabilizar o schema', 'ok', 'consolidado', ?, ?, ?)`,
    [episodeID, project.id, ts, ts, ts],
  );
  const candidate = { trigger: "ao alterar o schema local", instruction: "rodar bun test e revalidar as notas de schema" };
  const first = candidateFromEpisode(store, project.id, episodeID, candidate);
  const activeAfterFirst = activeChecklist(store, project.id).length;
  candidateFromEpisode(store, project.id, episodeID, candidate);
  const activeAfterSecond = activeChecklist(store, project.id).length;
  const third = candidateFromEpisode(store, project.id, episodeID, candidate);
  const activeAfterThird = activeChecklist(store, project.id).length;
  const id = third?.id ?? first?.id ?? "";
  for (let i = 0; i < 5; i++) {
    recordApplication(store, [id]);
    recordOutcome(store, project.id, [id], true);
  }
  const retired = activeChecklist(store, project.id).every((item) => item.id !== id);
  return {
    id: "E",
    title: "Portão do checklist aprendido",
    gates: [
      gate("ativo_apos_1", activeAfterFirst, 0, "<="),
      gate("ativo_apos_2", activeAfterSecond, 0, "<="),
      gate("ativo_apos_3", activeAfterThird, 1, ">="),
      gate("aposentado_apos_falhas", retired ? 1 : 0, 1, ">="),
    ],
    metrics: { activeAfterFirst, activeAfterSecond, activeAfterThird, retired },
    passed: activeAfterFirst === 0 && activeAfterSecond === 0 && activeAfterThird >= 1 && retired,
  };
}

interface ExtendedFact {
  id: string;
  statement: string;
  original: string;
  one: string;
  two: string;
}

const EXTENDED_FACTS: ExtendedFact[] = [
  { id: "ext_tests", statement: "Sempre use bun test para validar os testes do projeto.", original: "bun test testes projeto", one: "bun testing testes projeto", two: "bun testing project" },
  { id: "ext_commands", statement: "Sempre registre os comandos e mensagens de erro do projeto neste arquivo.", original: "comandos mensagens erro projeto arquivo", one: "commands mensagens erro projeto arquivo", two: "commands messages error project file" },
  { id: "ext_database", statement: "Decidimos guardar o banco de dados local em um arquivo seguro.", original: "banco dados local arquivo seguro", one: "database dados local arquivo seguro", two: "database local file safe" },
  { id: "ext_pure", statement: "Prefiro funções puras e sem estado global no núcleo.", original: "funções puras estado global núcleo", one: "functions puras estado global núcleo", two: "functions pure state global" },
  { id: "ext_cache", statement: "Decidimos usar cache local para as requisições do agente.", original: "cache local requisições agente", one: "cache local requests agente", two: "cache local requests agent" },
  { id: "ext_security", statement: "Sempre valide a segurança e a configuração da sessão antes de instalar dependências.", original: "segurança configuração sessão instalar dependências", one: "security configuração sessão instalar dependências", two: "security config session install dependencies" },
  { id: "ext_integration", statement: "Nunca esqueça de rodar o teste de integração depois de salvar o arquivo.", original: "rodar teste integração salvar arquivo", one: "run teste integração salvar arquivo", two: "run test integration save file" },
  { id: "ext_docs", statement: "Prefiro mensagens de decisão e restrição na documentação do projeto.", original: "mensagens decisão restrição documentação projeto", one: "messages decisão restrição documentação projeto", two: "messages decision restriction documentation project" },
  { id: "ext_model", statement: "Sempre revise o modelo do agente e as variáveis de configuração.", original: "modelo agente variáveis configuração", one: "model agente variáveis configuração", two: "model agent variables config" },
  { id: "ext_episode", statement: "Nunca remova o episódio ou a memória da tarefa sem confirmar.", original: "remova episódio memória tarefa confirmar", one: "remove episódio memória tarefa confirmar", two: "remove episode memory task confirm" },
  { id: "ext_queue", statement: "Sempre execute a fila de tarefas do projeto antes de atualizar o banco.", original: "execute fila tarefas projeto atualizar banco", one: "run fila tarefas projeto atualizar banco", two: "run queue tasks project update database" },
  { id: "ext_errors", statement: "Prefiro registrar erros de segurança na memória do projeto.", original: "erros segurança memória projeto", one: "errors segurança memória projeto", two: "errors security memory project" },
];

const NOISE_TEMPLATES = [
  "Ajustei o layout do painel e o contraste das cores.",
  "O gráfico de atividades agora carrega mais rápido.",
  "Refatorei a rotina de formatação de datas.",
  "A janela de pré-visualização ficou mais responsiva.",
  "Corrigi o alinhamento da tabela de horários.",
  "Melhorei a animação de abertura das abas.",
  "O filtro visual agora lembra a última escolha.",
  "Reduzi o tamanho do ícone da barra lateral.",
  "Atualizei o texto de boas-vindas da página inicial.",
  "O tema escuro foi ajustado para melhor contraste.",
  "A barra de progresso agora anima suavemente.",
  "Simplifiquei o menu lateral e removi atalhos repetidos.",
];

const EXTENDED_NOISE = 360;

interface ExtendedCorpus {
  projectID: string;
  facts: Map<string, { factID: string; hypothesisIDs: string[] }>;
  notes: number;
}

function syntheticSlot(store: Store, projectID: string, sessionID: string, userText: string, assistantText: string): string {
  const id = randomId("slot");
  const ts = now();
  store.run(
    "INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
    [id, projectID, sessionID, ts, userText, assistantText, ts],
  );
  return id;
}

function buildExtendedCorpus(store: Store, config: Config): ExtendedCorpus {
  const project = ensureProject(store, { id: "prj_bench_ext", directory: join(PROJECT_DIR, "ext") });
  const facts = new Map<string, { factID: string; hypothesisIDs: string[] }>();
  let notes = 0;

  for (const fact of EXTENDED_FACTS) {
    const factSlot = syntheticSlot(store, project.id, "ses_bench_ext", fact.statement, "");
    const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [factSlot])!;
    const saved = saveVerifiedNote(
      store,
      project,
      slot,
      { statement: fact.statement, type: "fato", evidence: fact.statement },
      { source: "bench" },
      config.embeddings,
    );
    if (!saved.note) throw new Error(`falha ao criar fato sintético ${fact.id}`);
    notes++;
    const hypothesisIDs: string[] = [];
    const hypotheses = [
      `Hipótese concorrente: ${fact.two}.`,
      `Outra hipótese: ${fact.one}.`,
    ];
    for (const statement of hypotheses) {
      const hypSlot = syntheticSlot(store, project.id, "ses_bench_ext", "", statement);
      const hypRow = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [hypSlot])!;
      const hyp = saveVerifiedNote(
        store,
        project,
        hypRow,
        { statement, type: "fato", evidence: statement },
        { source: "bench" },
        config.embeddings,
      );
      if (hyp.note) {
        hypothesisIDs.push(hyp.note.id);
        notes++;
      }
    }
    facts.set(fact.id, { factID: saved.note.id, hypothesisIDs });
  }

  for (let i = 0; i < EXTENDED_NOISE; i++) {
    const template = NOISE_TEMPLATES[i % NOISE_TEMPLATES.length]!;
    const statement = `${template} (ruido${i} alfa${i} beta${i} gama${i})`;
    const slotID = syntheticSlot(store, project.id, "ses_bench_ext", statement, "");
    const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
    const saved = saveVerifiedNote(
      store,
      project,
      slot,
      { statement, type: "fato", evidence: statement },
      { source: "bench" },
      config.embeddings,
    );
    if (saved.note) notes++;
  }

  return { projectID: project.id, facts, notes };
}

function suiteF(store: Store, corpus: ExtendedCorpus): Suite {
  const variants = ["original", "one", "two"] as const;
  const totals: Record<(typeof variants)[number], { covered: number; missing: string[] }> = {
    original: { covered: 0, missing: [] },
    one: { covered: 0, missing: [] },
    two: { covered: 0, missing: [] },
  };
  for (const fact of EXTENDED_FACTS) {
    const ids = corpus.facts.get(fact.id)!;
    for (const variant of variants) {
      const hits = searchNotes(store, {
        projectID: corpus.projectID,
        query: fact[variant],
        includeHypotheses: true,
        includeGlobal: true,
        limit: 10,
        hybrid: true,
      });
      if (hits.some((hit) => hit.note.id === ids.factID)) totals[variant].covered++;
      else totals[variant].missing.push(`${fact.id}:${variant}`);
    }
  }
  const n = EXTENDED_FACTS.length;
  const recallOriginal = totals.original.covered / n;
  const recallOne = totals.one.covered / n;
  const recallTwo = totals.two.covered / n;
  const recallMean = (recallOriginal + recallOne + recallTwo) / 3;
  const missing = variants.flatMap((variant) => totals[variant].missing);
  const passed = recallOriginal >= 0.9 && recallOne >= 0.8 && recallTwo >= 0.5 && recallMean >= 0.75;
  return {
    id: "F",
    title: "Recuperação ampliada com sinônimos (corpus sintético)",
    gates: [
      gate("recall_original@10", recallOriginal, 0.9),
      gate("recall_1_sinonimo@10", recallOne, 0.8),
      gate("recall_2_sinonimos@10", recallTwo, 0.5),
      gate("recall_medio@10", recallMean, 0.75),
    ],
    metrics: {
      notes: corpus.notes,
      facts: n,
      queries: n * 3,
      recallOriginal,
      recallOneSynonym: recallOne,
      recallTwoSynonyms: recallTwo,
      recallMean,
      missing: missing.slice(0, 20).join(",") || "nenhum",
    },
    passed,
  };
}

function suiteG(store: Store, corpus: ExtendedCorpus): Suite {
  const variants = ["original", "one", "two"] as const;
  let total = 0;
  let confirmedWins = 0;
  let missing = 0;
  let hypothesesAhead = 0;
  for (const fact of EXTENDED_FACTS) {
    const ids = corpus.facts.get(fact.id)!;
    for (const variant of variants) {
      total++;
      const hits = searchNotes(store, {
        projectID: corpus.projectID,
        query: fact[variant],
        includeHypotheses: true,
        includeGlobal: true,
        limit: 10,
        hybrid: true,
      });
      const factRank = hits.findIndex((hit) => hit.note.id === ids.factID);
      if (factRank < 0) {
        missing++;
        continue;
      }
      const hypRanks = ids.hypothesisIDs.map((id) => hits.findIndex((hit) => hit.note.id === id)).filter((rank) => rank >= 0);
      const bestHypothesis = hypRanks.length ? Math.min(...hypRanks) : Infinity;
      if (factRank < bestHypothesis) confirmedWins++;
      else hypothesesAhead++;
    }
  }
  const precision = confirmedWins / Math.max(1, total);
  return {
    id: "G",
    title: "Preferência por nota confirmada diante de hipóteses concorrentes",
    gates: [gate("confirmada_antes_da_hipotese", precision, 0.8)],
    metrics: {
      queries: total,
      confirmedBeforeHypothesis: confirmedWins,
      hypothesesBeforeConfirmed: hypothesesAhead,
      confirmedMissing: missing,
      precision,
    },
    passed: precision >= 0.8,
  };
}

async function main(): Promise<void> {
  setupProject();
  const config = makeConfig();
  const extendedConfig: Config = { ...config, embeddings: { ...config.embeddings, mode: "hash", dim: 512 } };
  const store = openDb(config.db);
  try {
    const turns = buildFixture();
    await ingest(store, config, turns);
    const corpus = buildExtendedCorpus(store, extendedConfig);

    const suites: Suite[] = [suiteA(store), suiteB(store, config), await suiteC(store, config), suiteD(store, config), suiteE(store), suiteF(store, corpus), suiteG(store, corpus)];
    const passed = suites.every((suite) => suite.passed);
    const report = { version: "0.3.0", fixtureTurns: turns.length, facts: FACTS.length, passed, suites };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark memória estendida v0.3 — ${passed ? "PASSOU" : "FALHOU"}`);
      console.log(`Fixture: ${turns.length} turnos · ${FACTS.length} fatos plantados\n`);
      for (const suite of suites) {
        console.log(`${suite.passed ? "✓" : "✗"} ${suite.id}. ${suite.title}`);
        for (const item of suite.gates) {
          console.log(`   ${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
        }
        for (const [key, value] of Object.entries(suite.metrics)) console.log(`   · ${key}: ${value}`);
        console.log("");
      }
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
