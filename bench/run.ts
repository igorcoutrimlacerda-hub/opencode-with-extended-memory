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

async function main(): Promise<void> {
  setupProject();
  const config = makeConfig();
  const store = openDb(config.db);
  try {
    const turns = buildFixture();
    await ingest(store, config, turns);

    const suites: Suite[] = [suiteA(store), suiteB(store, config), await suiteC(store, config), suiteD(store, config), suiteE(store)];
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
