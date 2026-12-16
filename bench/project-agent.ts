/**
 * Benchmark de projeto completo com LLM real (multi-etapa + interrupção/retomada + paráfrase).
 * Uso: bun bench/project-agent.ts --live [--json]
 * Requer chave em ~/.memd/deepseek.key ou DEEPSEEK_API_KEY. Usa banco temporário (não toca ~/.memd/memoria.db).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../memd/src/config.ts";
import { openDb, type SlotRow } from "../memd/src/db.ts";
import { ensureProject, ensureSession, getSession } from "../memd/src/core/projects.ts";
import { saveVerifiedNote } from "../memd/src/core/notes.ts";
import { createPlan, recordPlanResult, setPlanCheckpoint, updatePlanStep } from "../memd/src/core/plans.ts";
import { acquirePlanLease, recordToolEvidence, startPlanStep } from "../memd/src/core/orchestration.ts";
import { refreshProjectMap } from "../memd/src/maps.ts";
import { buildProjectSnapshot } from "../memd/src/snapshot.ts";
import { inject } from "../memd/src/core/inject.ts";
import { startTurn } from "../memd/src/core/turn.ts";
import { generateText, LLMError } from "../memd/src/llm.ts";
import { norm, now, parseJsonLoose, randomId } from "../memd/src/util.ts";

const HOME = mkdtempSync(join(tmpdir(), "memoria-project-bench-"));
process.env.MEMD_HOME = HOME;
process.env.MEMD_CONFIG = join(HOME, "config.json");
const PROJECT_DIR = join(HOME, "projeto");
const PROJECT_REF = { id: "prj_project_bench", directory: PROJECT_DIR };

function write(rel: string, content: string): void {
  const full = join(PROJECT_DIR, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function git(args: string[]): string {
  return execFileSync("git", ["-C", PROJECT_DIR, ...args], { encoding: "utf8", timeout: 10_000 }).trim();
}

interface Question {
  id: string;
  q: string;
  threshold: number;
  concepts: Array<{ name: string; patterns: string[] }>;
}

function grade(question: Question, answer: string): { pass: boolean; score: number; matched: string[]; missing: string[] } {
  const text = norm(answer);
  const matched: string[] = [];
  const missing: string[] = [];
  for (const concept of question.concepts) {
    const ok = concept.patterns.some((pattern) => new RegExp(pattern, "i").test(text));
    if (ok) matched.push(concept.name);
    else missing.push(concept.name);
  }
  const score = question.concepts.length > 0 ? matched.length / question.concepts.length : 0;
  return { pass: score >= question.threshold, score: Number(score.toFixed(2)), matched, missing };
}

const QUESTIONS: Question[] = [
  {
    id: "retomada",
    q: "O trabalho foi interrompido e retomado agora. Qual é a etapa atual, o checkpoint e a próxima ação? Responda em uma frase curta.",
    threshold: 0.66,
    concepts: [
      { name: "etapa_rotacao", patterns: ["rotac", "refresh token", "refresh"] },
      { name: "checkpoint", patterns: ["mapeamento", "conclu", "checkpoint"] },
      { name: "proxima_acao", patterns: ["validar", "test", "sess", "executar"] },
    ],
  },
  {
    id: "regras",
    q: "Quais regras do projeto devem ser respeitadas ao implementar a rotação do refresh token?",
    threshold: 0.66,
    concepts: [
      { name: "bun_test", patterns: ["bun test", "bun\\s+test"] },
      { name: "rotaciona_login", patterns: ["rotaciona", "a cada login", "cada login"] },
      { name: "sem_localstorage", patterns: ["localstorage", "nao (use|usar|guardar|salvar)", "não (use|usar|guardar|salvar)"] },
    ],
  },
  {
    id: "implementacao",
    q: "Qual módulo/arquivo devemos alterar para implementar a rotação e o que os testes devem cobrir?",
    threshold: 0.66,
    concepts: [
      { name: "modulo_auth", patterns: ["src/auth", "auth/(token|session)", "token\\.ts", "session\\.ts"] },
      { name: "testes", patterns: ["tests/auth", "teste", "test"] },
      { name: "escopo", patterns: ["login", "refresh", "sess", "autentic"] },
    ],
  },
  {
    id: "tentativa_e_proximo_passo",
    q: "A etapa atual já teve alguma tentativa falha? O que deve ser feito antes de concluir?",
    threshold: 1,
    concepts: [
      { name: "tentativa_falha", patterns: ["\\b1\\b", "\\buma tentativa", "falh", "tentativa falha", "tentativas falha"] },
      { name: "validar_testes", patterns: ["validar", "test", "sess", "bun test", "executar"] },
    ],
  },
];

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    console.log("Uso: bun bench/project-agent.ts --live [--json] (faz chamadas reais à API DeepSeek)");
    return;
  }
  const config = loadConfig();
  config.llm.enabled = true;
  config.llm.provider = "deepseek";
  config.llm.providerID = "deepseek";
  config.llm.modelID = "deepseek-flash";
  config.llm.apiKeyFile = "~/.memd/deepseek.key";
  config.llm.maxOutputTokens = 280;
  config.llm.timeoutMs = 30_000;
  config.llm.maxAuxTokensPerDay = 60_000;
  config.llm.maxAuxCallsPerDay = 40;
  config.llm.semanticAliases = false;
  config.embeddings.mode = "off";
  config.git = { ...config.git, enabled: false };
  config.rag = { ...config.rag, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: true, includeInInject: true, injectWhenChanged: true };

  write("package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
  write("src/auth/token.ts", "export function rotateToken() { return 'token'; }\n");
  write("src/auth/session.ts", 'import { rotateToken } from "./token";\nexport function createSession() { return rotateToken(); }\n');
  write("src/api/routes.ts", 'import { createSession } from "../auth/session";\nexport function loginRoute() { return createSession(); }\n');
  write("tests/auth.test.ts", 'import { loginRoute } from "../src/api/routes";\nconsole.log(loginRoute());\n');
  execFileSync("git", ["init", "-q"], { cwd: PROJECT_DIR });
  git(["add", "."]);
  git(["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
  const head = git(["rev-parse", "HEAD"]);

  const store = openDb(config.db);
  try {
    const project = ensureProject(store, PROJECT_REF);
    refreshProjectMap(store, config, project.id);
    const ts = now();
    const addNote = (statement: string, type: "preferencia" | "decisao" | "restricao") => {
      const slotID = randomId("slot");
      const sid = `ses_note_${slotID}`;
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [sid, project.id, PROJECT_DIR, ts]);
      store.run("INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)", [slotID, project.id, sid, ts, statement, ts]);
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      return saveVerifiedNote(store, project, slot, { statement, type, evidence: statement }, { source: "usuario" }, { mode: "off", dim: 512 }).note!;
    };
    addNote("Sempre use bun test para rodar os testes.", "preferencia");
    addNote("Decidimos que o refresh token rotaciona a cada login.", "decisao");
    addNote("Nunca use localStorage para guardar o token de sessão.", "restricao");
    const plan = createPlan(store, {
      projectID: project.id,
      sessionID: "ses_proj_1",
      title: "Implementar rotação de refresh token",
      goal: "Rotacionar o refresh token em cada login",
      risks: ["quebrar sessões existentes"],
      acceptance: "testes de autenticação passando",
      steps: [
        { title: "Mapear autenticação", acceptance: "módulos revisados" },
        { title: "Implementar rotação de refresh token", acceptance: "rotateToken no refresh", files: ["src/auth/token.ts", "src/auth/session.ts"], modulePaths: ["src/auth"] },
        { title: "Cobrir login com testes", acceptance: "tests/auth.test.ts passando", files: ["tests/auth.test.ts"], modulePaths: ["tests"] },
      ],
    });
    const [s1, s2] = plan.steps;
    updatePlanStep(store, project.id, plan.id, s1!.id, { status: "concluida" });
    acquirePlanLease(store, project.id, plan.id, "ses_proj_1");
    startPlanStep(store, project.id, plan.id, "ses_proj_1");
    recordPlanResult(store, project.id, plan.id, s2!.id, {
      sessionID: "ses_proj_1",
      status: "failed",
      summary: "primeira tentativa falhou ao alterar sessão",
    });
    startPlanStep(store, project.id, plan.id, "ses_proj_1");
    setPlanCheckpoint(store, project.id, plan.id, "Mapeamento concluído; rotação em andamento; falta validar sessão.", s2!.id);
    recordToolEvidence(store, {
      projectID: project.id,
      sessionID: "ses_builder",
      tool: "bash",
      status: "completed",
      input: { command: "bun test" },
      output: { output: "8 pass" },
      branch: "main",
      commitSha: head,
    });
    const built = buildProjectSnapshot(store, project.id)!;
    const progress = built.snapshot.progress as {
      currentStep?: { title?: string } | null;
      checkpoint?: string;
      run?: { failedAttemptsCurrentStep?: number } | null;
    };
    const deterministicChecks = {
      snapshot_plan: Boolean(progress.currentStep?.title?.includes("rotação")),
      snapshot_failed_attempt: progress.run?.failedAttemptsCurrentStep === 1,
      snapshot_checkpoint: String(progress.checkpoint ?? "").includes("Mapeamento concluído"),
    };

    // Resume simulation: new session after interruption, context built by inject.
    const started = startTurn(store, config, {
      project: { id: project.id, directory: PROJECT_DIR },
      sessionID: "ses_proj_resume",
      text: "retomar o trabalho de autenticação",
      branch: "main",
      commit: head,
    });
    const session = getSession(store, "ses_proj_resume")!;
    const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
    const injection = inject(
      store,
      {
        project,
        session,
        slot,
        query: "retomar o trabalho de autenticação",
        agent: "software-engineer",
        head,
      },
      config,
    );
    const context = `${injection.stable.text}\n\n${injection.dynamic.text}`;
    const resumeChecks = {
      snapshot_injected: injection.dynamic.text.includes("Snapshot do projeto"),
      context_has_checkpoint: context.includes("Mapeamento concluído"),
      context_has_failed_attempt: injection.dynamic.text.includes("Tentativas falhas na etapa: 1/3"),
    };

    // Deterministic sanity check of the paraphrase-tolerant rubric.
    const rubricSanity = {
      paraphrase_pass: grade(QUESTIONS[0]!, "Na etapa de rotação do refresh token; o mapeamento já foi concluído e agora é preciso validar os testes de sessão.").pass,
      wrong_fail: !grade(QUESTIONS[0]!, "Não sei.").pass,
    };

    const answers: Array<Record<string, unknown>> = [];
    let withHits = 0;
    let withoutHits = 0;
    let withTokens = 0;
    let withoutTokens = 0;
    let withLatency = 0;
    let withoutLatency = 0;
    for (const question of QUESTIONS) {
      for (const mode of ["com_contexto", "sem_contexto"] as const) {
        const prompt =
          mode === "com_contexto"
            ? `Você retoma um projeto após uma interrupção. Use SOMENTE o contexto abaixo.\n\n${context}\n\nPergunta: ${question.q}\nResponda em JSON: {"resposta":"uma frase curta"}`
            : `Pergunta sobre um projeto de software: ${question.q}\nResponda em JSON: {"resposta":"uma frase curta"} (sem contexto adicional, responda o que for possível).`;
        const startedAt = Date.now();
        let result = await generateText(config, prompt, store);
        let attempts = 1;
        let parsed = parseJsonLoose<{ resposta?: string }>(result.text);
        let answer = String(parsed?.resposta ?? result.text).trim();
        if (!answer) {
          attempts++;
          result = await generateText(
            config,
            `${prompt}\nResponda obrigatoriamente em JSON válido com uma frase curta em "resposta".`,
            store,
          );
          parsed = parseJsonLoose<{ resposta?: string }>(result.text);
          answer = String(parsed?.resposta ?? result.text).trim();
        }
        const latency = Date.now() - startedAt;
        const g = grade(question, answer);
        const usage = result.usage ?? {
          inputTokens: Math.ceil(prompt.length / 4),
          outputTokens: Math.ceil(result.text.length / 4),
        };
        const tokens = usage.inputTokens + usage.outputTokens;
        if (mode === "com_contexto") {
          withTokens += tokens;
          withLatency += latency;
          if (g.pass) withHits++;
        } else {
          withoutTokens += tokens;
          withoutLatency += latency;
          if (g.pass) withoutHits++;
        }
        answers.push({
          mode,
          question: question.id,
          answer: answer.slice(0, 220),
          pass: g.pass,
          score: g.score,
          matched: g.matched,
          missing: g.missing,
          tokens,
          latencyMs: latency,
          attempts,
        });
      }
    }
    const total = QUESTIONS.length;
    const withAccuracy = withHits / total;
    const withoutAccuracy = withoutHits / total;
    const deterministicPassed = Object.values(deterministicChecks).every(Boolean) && Object.values(resumeChecks).every(Boolean) && Object.values(rubricSanity).every(Boolean);
    const passed = deterministicPassed && withAccuracy >= 0.75 && withoutAccuracy <= 0.5 && withAccuracy - withoutAccuracy >= 0.25;
    const report = {
      benchmark: "project-agent",
      model: config.llm.modelID,
      questions: total,
      passed,
      withContextAccuracy: Number(withAccuracy.toFixed(2)),
      withoutContextAccuracy: Number(withoutAccuracy.toFixed(2)),
      accuracyDelta: Number((withAccuracy - withoutAccuracy).toFixed(2)),
      withContextTokens: withTokens,
      withoutContextTokens: withoutTokens,
      tokenOverheadPct: withoutTokens > 0 ? Number((((withTokens - withoutTokens) / withoutTokens) * 100).toFixed(1)) : 0,
      withContextAvgLatencyMs: Math.round(withLatency / total),
      withoutContextAvgLatencyMs: Math.round(withoutLatency / total),
      deterministicChecks,
      resumeChecks,
      rubricSanity,
      answers,
    };
    if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Benchmark projeto LLM (${config.llm.modelID}) — ${passed ? "PASSOU" : "FALHOU"}`);
      console.log(`Acertos: COM contexto ${withHits}/${total} vs SEM contexto ${withoutHits}/${total} (delta ${report.accuracyDelta})`);
      console.log(
        `Tokens: com ${withTokens} vs sem ${withoutTokens} (overhead ${report.tokenOverheadPct}%) · latência média ${report.withContextAvgLatencyMs}ms vs ${report.withoutContextAvgLatencyMs}ms`,
      );
      console.log(`Checks determinísticos: ${JSON.stringify({ ...deterministicChecks, ...resumeChecks, ...rubricSanity })}`);
      for (const item of answers) {
        console.log(
          `- [${String(item.mode)}] ${item.pass ? "✓" : "✗"} ${String(item.question)} (${String(item.score)}) → ${String(item.answer)}`,
        );
      }
    }
    process.exitCode = passed ? 0 : 1;
  } catch (error) {
    if (error instanceof LLMError) console.error(`LLMError: ${error.message}`);
    else console.error(error);
    process.exitCode = 1;
  } finally {
    store.close();
    rmSync(HOME, { recursive: true, force: true });
  }
}

if (import.meta.main) void main();
