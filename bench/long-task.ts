/**
 * Benchmark determinístico de tarefa longa: memória + plano + mapa + ledger git.
 * Uso: bun bench/long-task.ts [--json]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../memd/src/config.ts";
import { openDb, type NoteRow, type Store } from "../memd/src/db.ts";
import { ensureProject, getSession } from "../memd/src/core/projects.ts";
import { startTurn, endTurn } from "../memd/src/core/turn.ts";
import { extractTurn } from "../memd/src/extraction.ts";
import { inject } from "../memd/src/core/inject.ts";
import { searchNotes } from "../memd/src/core/search.ts";
import { createPlan, getPlan, renderPlanInjection, setPlanCheckpoint, updatePlan, updatePlanStep } from "../memd/src/core/plans.ts";
import { getProjectMap, listModuleMaps, refreshProjectMap, renderMapInjection } from "../memd/src/maps.ts";
import { flushProjectLedger, restoreFromLedger } from "../memd/src/ledger.ts";
import { forgetNotes } from "../memd/src/core/notes.ts";
import { estimateTokens, now } from "../memd/src/util.ts";

const HOME = mkdtempSync(join(tmpdir(), "memoria-long-"));
process.env.MEMD_HOME = HOME;
process.env.MEMD_CONFIG = join(HOME, "config.json");
process.env.MEMORIA_CONFIG = join(HOME, "memoria.json");
const PROJECT_DIR = join(HOME, "projeto");
const PROJECT_REF = { id: "prj_long", directory: PROJECT_DIR };

interface Gate {
  name: string;
  value: number;
  threshold: number;
  op: ">=" | "<=";
  passed: boolean;
}
interface Check {
  name: string;
  passed: boolean;
}
function gate(name: string, value: number, threshold: number, op: ">=" | "<="): Gate {
  return { name, value, threshold, op, passed: op === ">=" ? value >= threshold : value <= threshold };
}
function write(rel: string, content: string): void {
  const full = join(PROJECT_DIR, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}
function git(args: string[]): string {
  return execFileSync("git", ["-C", PROJECT_DIR, ...args], { encoding: "utf8", timeout: 10_000 }).trim();
}
function clipText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
}
function setupProject(config: Config): void {
  write("package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }));
  write("src/auth/token.ts", "export function signToken() { return 'token'; }\nexport function rotateToken() { return signToken(); }\n");
  write("src/auth/session.ts", 'import { signToken } from "./token";\nexport function createSession() { return signToken(); }\n');
  write("src/api/routes.ts", 'import { createSession } from "../auth/session";\nexport function loginRoute() { return createSession(); }\n');
  write("tests/auth.test.ts", 'import { loginRoute } from "../src/api/routes";\nconsole.log(loginRoute());\n');
  execFileSync("git", ["init", "-q"], { cwd: PROJECT_DIR });
  git(["add", "."]);
  git(["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
  void config;
}
function noteByText(store: Store, projectID: string, needle: string): NoteRow | undefined {
  return store.get<NoteRow>("SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND statement LIKE ? ORDER BY updated_at DESC LIMIT 1", [
    projectID,
    `%${needle}%`,
  ]);
}

async function main(): Promise<void> {
  const config = loadConfig();
  config.llm.enabled = false;
  config.embeddings.mode = "hash";
  config.git.repoDir = join(HOME, "repos");
  config.map.autoRefresh = true;
  setupProject(config);
  const store = openDb(config.db);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean) => checks.push({ name, passed });
  try {
    const project = ensureProject(store, PROJECT_REF);
    const turns = [
      { session: "ses_long_1", text: "Decidimos que o refresh token deve rotacionar a cada login." },
      { session: "ses_long_1", text: "Nunca use localStorage para guardar o token de sessão." },
      { session: "ses_long_2", text: "Sempre valide o token expirado nos testes de autenticação." },
    ];
    for (const turn of turns) {
      const started = startTurn(store, config, { project: PROJECT_REF, sessionID: turn.session, text: turn.text, branch: "main", commit: "" });
      endTurn(store, config, {
        project: PROJECT_REF,
        sessionID: turn.session,
        slotID: started.slotID,
        userText: turn.text,
        assistantText: "Registrado.",
        tools: [],
        failed: false,
      });
      await extractTurn(store, config, started.slotID);
    }
    const decision = noteByText(store, project.id, "refresh token");
    const restriction = noteByText(store, project.id, "localStorage");
    check("notas_deterministicas_extraidas", Boolean(decision && restriction));

    const map1 = refreshProjectMap(store, config, project.id);
    check("mapa_inicial_modulos", map1.modules.some((m) => m.modulePath === "src/auth") && map1.modules.some((m) => m.modulePath === "src/api"));

    const plan = createPlan(store, {
      projectID: project.id,
      sessionID: "ses_long_plan",
      title: "Implementar rotação de refresh token",
      goal: "Rotacionar refresh token no login mantendo sessões válidas",
      scope: "src/auth, src/api e tests",
      acceptance: "testes de autenticação passando e token rotacionado a cada login",
      risks: ["não guardar tokens em localStorage", "manter compatibilidade das sessões existentes"],
      steps: [
        { title: "Mapear autenticação", acceptance: "submapas src/auth, src/api e tests revisados", modulePaths: ["src/auth", "src/api", "tests"] },
        { title: "Implementar rotação de refresh token", acceptance: "rotateToken chamado no refresh", modulePaths: ["src/auth"], files: ["src/auth/session.ts", "src/auth/token.ts"] },
        { title: "Cobrir login com testes", acceptance: "testes de autenticação passando", modulePaths: ["tests"], files: ["tests/auth.test.ts"] },
      ],
    });
    const [s1, s2, s3] = plan.steps;
    updatePlanStep(store, project.id, plan.id, s2!.id, {
      dependsOn: [s1!.id],
      noteIDs: [decision!.id, restriction!.id],
      files: ["src/auth/session.ts", "src/auth/token.ts"],
      modulePaths: ["src/auth"],
    });
    updatePlanStep(store, project.id, plan.id, s1!.id, { status: "concluida" });
    setPlanCheckpoint(store, project.id, plan.id, "Mapeamento inicial concluído; iniciar rotação do refresh token.", s2!.id);
    check("plano_aponta_para_mapa", getPlan(store, project.id, plan.id)!.mapID === map1.id);

    const commit1 = flushProjectLedger(store, config, project.id);
    check("primeiro_commit_ledger", commit1.committed === true && Boolean(commit1.sha));
    const commitsTable1 = store.all<{ sha: string; event_count: number }>("SELECT sha, event_count FROM ledger_commits WHERE project_id = ?", [project.id]);
    check("ledger_agrupou_eventos", commitsTable1.length >= 1 && (commitsTable1[0]?.event_count ?? 0) >= 4);
    const gitBase = join(HOME, "repos", project.id);
    check("espelho_git_plano_mapa_nota", ["plans", "maps/project.md", `notes/${decision!.id}.json`].every((rel) => {
      try {
        execFileSync("git", ["-C", gitBase, "cat-file", "-e", `${commit1.sha}:${rel}`], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    }));

    const tokens: Array<{ stable: number; dynamic: number; planMap: number; name: string }> = [];
    const probes: Array<{ name: string; session: string; query: string; must: string[]; mustNot: string[] }> = [];
    const runProbe = (name: string, sessionID: string, query: string, must: string[], mustNot: string[] = []) => {
      const started = startTurn(store, config, { project: PROJECT_REF, sessionID, text: query, branch: "main", commit: git(["rev-parse", "HEAD"]) });
      const session = getSession(store, sessionID)!;
      const slot = store.get<import("../memd/src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
      const injected = inject(store, { project, session, slot, query, head: git(["rev-parse", "HEAD"]) }, config);
      const text = `${injected.stable.text}\n${injected.dynamic.text}`;
      const current = getPlan(store, project.id, plan.id);
      const currentMap = getProjectMap(store, project.id);
      const planApprox = current ? clipText(renderPlanInjection(current), config.injection.planTokens * 4) : "";
      const mapApprox = currentMap
        ? clipText(renderMapInjection(currentMap, listModuleMaps(store, project.id), query), config.map.injectTokens * 4)
        : "";
      tokens.push({
        name,
        stable: injected.stable.tokens,
        dynamic: injected.dynamic.tokens,
        planMap: estimateTokens(planApprox) + estimateTokens(mapApprox),
      });
      const missing = must.filter((needle) => !text.includes(needle));
      const forbidden = mustNot.filter((needle) => text.includes(needle));
      check(name, missing.length === 0 && forbidden.length === 0);
      probes.push({ name, session: sessionID, query, must, mustNot });
      return injected;
    };

    const i1 = runProbe(
      "retomada_sessao_1",
      "ses_long_probe_1",
      "refresh token rotação autenticação",
      ["Plano ativo", "Implementar rotação de refresh token", "Implementar rotação de refresh token", "Mapeamento inicial concluído", "Mapa do projeto", "src/auth"],
    );
    check("nota_ligada_injetada", i1.dynamic.text.includes("refresh token"));

    // Evolui o código (mapa muda) e o plano (nova etapa/checkpoint).
    write("src/auth/session.ts", 'import { rotateToken } from "./token";\nexport function createSession() { return rotateToken(); }\n');
    git(["add", "."]);
    git(["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "feat: rotate refresh token"]);
    const map2 = refreshProjectMap(store, config, project.id);
    check("mapa_atualizado_apos_codigo", map2.version > map1.version && map2.sourceCommitSha === git(["rev-parse", "HEAD"]));
    const noOp = refreshProjectMap(store, config, project.id);
    check("mapa_refresh_idempotente", noOp.version === map2.version);

    updatePlanStep(store, project.id, plan.id, s2!.id, { status: "concluida" });
    updatePlanStep(store, project.id, plan.id, s3!.id, { noteIDs: [restriction!.id], files: ["tests/auth.test.ts"], modulePaths: ["tests"] });
    setPlanCheckpoint(store, project.id, plan.id, "Rotação implementada e mapa atualizado; iniciar testes.", s3!.id);
    const planAfterMap = getPlan(store, project.id, plan.id)!;
    check("plano_repontou_para_mapa_novo", planAfterMap.mapVersion === map2.version && planAfterMap.mapFingerprint === map2.fingerprint);
    const commit2 = flushProjectLedger(store, config, project.id);
    check("segundo_commit_ledger", commit2.committed === true && commit2.sha !== commit1.sha);

    runProbe(
      "retomada_sessao_2",
      "ses_long_probe_2",
      "testes autenticação refresh token",
      ["Plano ativo", "Cobrir login com testes", "Rotação implementada e mapa atualizado", "Mapa do projeto", "localStorage"],
    );

    updatePlanStep(store, project.id, plan.id, s3!.id, { status: "concluida" });
    updatePlan(store, project.id, plan.id, { status: "concluido" });
    const commit3 = flushProjectLedger(store, config, project.id);
    check("terceiro_commit_ledger", commit3.committed === true);
    runProbe("plano_concluido_nao_injetado", "ses_long_probe_3", "refresh token autenticação", ["Mapa do projeto"], ["Plano ativo"]);

    // Rollback de nota a partir do primeiro commit do ledger.
    forgetNotes(store, project.id, [decision!.id]);
    const restored = restoreFromLedger(store, config, {
      projectID: project.id,
      commitSha: commit1.sha!,
      entityType: "note",
      entityID: decision!.id,
    });
    check("restauracao_nota_ledger", restored.restored === true && Boolean(noteByText(store, project.id, "refresh token")));
    const recall = searchNotes(store, { projectID: project.id, query: "refresh token rotação", limit: 5 });
    check("recall_decisao_restaurada", recall.some((hit) => hit.note.id === decision!.id));

    const commits = store.all<{ event_count: number }>("SELECT event_count FROM ledger_commits WHERE project_id = ?", [project.id]);
    const events = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ?", [project.id])?.n ?? 0;
    const totalCommits = commits.length;
    const eventCount = commits.reduce((sum, row) => sum + row.event_count, 0);
    const maxStable = Math.max(...tokens.map((t) => t.stable));
    const maxDynamic = Math.max(...tokens.map((t) => t.dynamic));
    const maxPlanMap = Math.max(...tokens.map((t) => t.planMap));
    const continuityTotal = 4;
    const continuityPassed = checks.filter((c) => (c.name.startsWith("retomada") || c.name.startsWith("nota_ligada") || c.name.startsWith("plano_concluido")) && c.passed).length;
    const rollbackPassed = checks.find((c) => c.name === "restauracao_nota_ledger")?.passed ? 1 : 0;
    const gates: Gate[] = [
      gate("continuidade_tarefa_longa", continuityPassed / continuityTotal, 0.9, ">="),
      gate("rollback_ledger", rollbackPassed, 1, ">="),
      gate("tokens_estaveis_max", maxStable, config.injection.stableTokens, "<="),
      gate("tokens_dinamicos_max", maxDynamic, config.injection.dynamicTokens, "<="),
      gate("tokens_plano_mapa_max", maxPlanMap, config.injection.planTokens + config.map.injectTokens, "<="),
      gate("commits_portadores", totalCommits, 3, ">="),
      gate("eventos_agrupados_por_commit", Number((eventCount / Math.max(1, totalCommits)).toFixed(2)), 1.5, ">="),
    ];
    const passed = gates.every((g) => g.passed) && checks.filter((c) => !c.passed).length === 0;
    const report = {
      benchmark: "long-task",
      passed,
      gates,
      checks,
      metrics: {
        continuityPassed,
        continuityTotal,
        tokens,
        maxStableTokens: maxStable,
        maxDynamicTokens: maxDynamic,
        maxPlanMapTokens: maxPlanMap,
        totalLedgerCommits: totalCommits,
        totalLedgerEvents: events,
        ledgerEventsCountedInCommits: eventCount,
        commit1EventCount: commitsTable1[0]?.event_count ?? 0,
        noteRestored: restored.restored,
      },
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark de tarefa longa — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const g of gates) console.log(` ${g.passed ? "✓" : "✗"} ${g.name}: ${g.value} (${g.op} ${g.threshold})`);
      console.log("Checks:");
      for (const c of checks) console.log(` ${c.passed ? "✓" : "✗"} ${c.name}`);
      console.log(`Tokens (stable/dynamic/plan+map): ${tokens.map((t) => `${t.name}=${t.stable}/${t.dynamic}/${t.planMap}`).join(" · ")}`);
      console.log(`Ledger: ${totalCommits} commits, ${events} eventos; restauração=${restored.restored}`);
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    store.close();
    rmSync(HOME, { recursive: true, force: true });
  }
}

if (import.meta.main) void main();
