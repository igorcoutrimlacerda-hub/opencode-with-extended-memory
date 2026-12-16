/**
 * Medição opcional com LLM real (DeepSeek): compara respostas COM memória+plano+mapa vs SEM.
 * Uso: bun bench/llm-agent.ts --live [--json]
 * Requer chave em ~/.memd/deepseek.key ou DEEPSEEK_API_KEY. Usa banco temporário (não toca ~/.memd/memoria.db).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../memd/src/config.ts";
import { openDb } from "../memd/src/db.ts";
import { ensureProject, ensureSession } from "../memd/src/core/projects.ts";
import { saveVerifiedNote } from "../memd/src/core/notes.ts";
import { createPlan, renderPlanInjection, setPlanCheckpoint, updatePlanStep } from "../memd/src/core/plans.ts";
import { getProjectMap, listModuleMaps, refreshProjectMap, renderMapInjection } from "../memd/src/maps.ts";
import { buildStableBlock } from "../memd/src/core/inject.ts";
import { generateText, LLMError } from "../memd/src/llm.ts";
import { norm, now, parseJsonLoose, randomId } from "../memd/src/util.ts";

const HOME = mkdtempSync(join(tmpdir(), "memoria-llm-bench-"));
process.env.MEMD_HOME = HOME;
process.env.MEMD_CONFIG = join(HOME, "config.json");
const PROJECT_DIR = join(HOME, "projeto");
const PROJECT_REF = { id: "prj_llm", directory: PROJECT_DIR };

function write(rel: string, content: string): void {
  const full = join(PROJECT_DIR, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    console.log("Uso: bun bench/llm-agent.ts --live [--json] (faz chamadas reais à API DeepSeek)");
    return;
  }
  const config = loadConfig();
  config.llm.enabled = true;
  config.llm.provider = "deepseek";
  config.llm.providerID = "deepseek";
  config.llm.modelID = "deepseek-flash";
  config.llm.apiKeyFile = "~/.memd/deepseek.key";
  config.llm.maxOutputTokens = 300;
  config.llm.timeoutMs = 30_000;
  config.llm.maxAuxTokensPerDay = 100_000;
  config.llm.maxAuxCallsPerDay = 100;
  config.llm.semanticAliases = false;
  config.embeddings.mode = "off";
  config.git.enabled = false;

  write("package.json", JSON.stringify({ scripts: { test: "bun test" } }));
  write("src/auth/token.ts", "export function rotateToken() { return 'token'; }\n");
  write("src/auth/session.ts", 'import { rotateToken } from "./token";\nexport function createSession() { return rotateToken(); }\n');
  write("src/api/routes.ts", 'import { createSession } from "../auth/session";\nexport function loginRoute() { return createSession(); }\n');
  write("tests/auth.test.ts", 'import { loginRoute } from "../src/api/routes";\nconsole.log(loginRoute());\n');
  execFileSync("git", ["init", "-q"], { cwd: PROJECT_DIR });
  execFileSync("git", ["-C", PROJECT_DIR, "add", "."]);
  execFileSync("git", ["-C", PROJECT_DIR, "-c", "user.name=B", "-c", "user.email=b@local", "commit", "-q", "-m", "init"]);

  const store = openDb(config.db);
  try {
    const project = ensureProject(store, PROJECT_REF);
    const ts = now();
    const addNote = (statement: string, type: "preferencia" | "decisao") => {
      const slotID = randomId("slot");
      const sid = `ses_note_${slotID}`;
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [sid, project.id, PROJECT_DIR, ts]);
      store.run("INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)", [slotID, project.id, sid, ts, statement, ts]);
      const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      return saveVerifiedNote(store, project, slot, { statement, type, evidence: statement }, { source: "usuario" }, { mode: "off", dim: 512 }).note!;
    };
    const testNote = addNote("Sempre use bun test para rodar os testes.", "preferencia");
    const decision = addNote("Decidimos que o refresh token rotaciona a cada login.", "decisao");
    const map = refreshProjectMap(store, config, project.id);
    const plan = createPlan(store, {
      projectID: project.id,
      title: "Implementar rotação de refresh token",
      goal: "Rotacionar o refresh token em cada login",
      acceptance: "testes de autenticação passando",
      steps: [
        { title: "Mapear autenticação", acceptance: "módulos revisados" },
        { title: "Implementar rotação de refresh token", acceptance: "rotateToken no refresh" },
      ],
    });
    const [s1, s2] = plan.steps;
    updatePlanStep(store, project.id, plan.id, s2!.id, { status: "fazendo", noteIDs: [decision.id], modulePaths: ["src/auth"] });
    updatePlanStep(store, project.id, plan.id, s1!.id, { status: "concluida" });
    setPlanCheckpoint(store, project.id, plan.id, "Mapeamento concluído; implementar rotação do refresh token.", s2!.id);
    const session = ensureSession(store, { sessionID: "ses_llm", projectID: project.id, directory: PROJECT_DIR });
    const planText = clip(renderPlanInjection({ ...plan, checkpoint: "Mapeamento concluído; implementar rotação do refresh token.", currentStepID: s2!.id, steps: plan.steps.map((s) => s.id === s2!.id ? { ...s, status: "fazendo" as const } : s.id === s1!.id ? { ...s, status: "concluida" as const } : s) }), config.injection.planTokens * 4);
    void map;
    const mapText = clip(renderMapInjection(map, listModuleMaps(store, project.id), "autenticação testes módulos"), config.map.injectTokens * 4);
    const context = [
      `Notas: ${testNote.statement} ${decision.statement}`,
      `Plano ativo:\n${planText}`,
      `Mapa do projeto:\n${mapText}`,
    ].join("\n");
    void session;

    const questions = [
      { q: "Qual comando roda os testes neste projeto?", expected: ["bun test"] },
      { q: "O que deve acontecer com o refresh token a cada login?", expected: ["refresh token", "rotaciona"] },
      { q: "Qual é a etapa atual do plano e o checkpoint?", expected: ["rotação", "mapeamento"] },
      { q: "Em quais módulos fica a autenticação e quais testes existem?", expected: ["src/auth", "tests"] },
    ];
    const answers: Array<Record<string, unknown>> = [];
    let withHits = 0;
    let withoutHits = 0;
    let withTokens = 0;
    let withoutTokens = 0;
    for (const question of questions) {
      for (const mode of ["com_memoria", "sem_memoria"] as const) {
        const prompt = `${mode === "com_memoria" ? `${context}\n\n` : ""}Pergunta: ${question.q}\nResponda em JSON: {"resposta":"..."} com uma frase curta baseada no contexto fornecido (se não houver contexto, responda o que souber).`;
        const started = Date.now();
        const result = await generateText(config, prompt, store);
        const parsed = parseJsonLoose<{ resposta?: string }>(result.text);
        const answer = String(parsed?.resposta ?? result.text).trim();
        const pass = question.expected.every((term) => norm(answer).includes(norm(term)));
        const tokens = result.usage ?? { inputTokens: Math.ceil(prompt.length / 4), outputTokens: Math.ceil(result.text.length / 4) };
        if (mode === "com_memoria") {
          withTokens += tokens.inputTokens + tokens.outputTokens;
          if (pass) withHits++;
        } else {
          withoutTokens += tokens.inputTokens + tokens.outputTokens;
          if (pass) withoutHits++;
        }
        answers.push({ mode, question: question.q, answer: answer.slice(0, 240), pass, tokens, latencyMs: Date.now() - started });
      }
    }
    const total = questions.length;
    const report = {
      benchmark: "llm-agent",
      model: config.llm.modelID,
      questions: total,
      withMemoryAccuracy: withHits / total,
      withoutMemoryAccuracy: withoutHits / total,
      withMemoryTokens: withTokens,
      withoutMemoryTokens: withoutTokens,
      answers,
    };
    if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`LLM real (${config.llm.modelID}) — COM memória ${withHits}/${total} vs SEM memória ${withoutHits}/${total}`);
      console.log(`Tokens: com memória ${withTokens} · sem memória ${withoutTokens}`);
      for (const item of answers) console.log(`- [${item.mode}] ${item.pass ? "✓" : "✗"} ${String(item.question)} → ${String(item.answer)}`);
    }
    const passed = withHits / total >= 0.75 && withoutHits / total <= 0.25;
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
