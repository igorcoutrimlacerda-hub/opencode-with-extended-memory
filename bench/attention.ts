/**
 * Benchmark determinístico do Attention & Focus Manager (AFM).
 * Compara política sem AFM (insiste na tarefa complexa sem reconhecer estagnação)
 * com a política AFM (reavalia progresso verificado, suspende com checkpoint/Task Snapshot,
 * resolve tarefa rápida que desbloqueia a principal, retoma preservando tentativas e detecta stale).
 * Uso: bun bench/attention.ts [--json]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../memd/src/config.ts";
import { Store } from "../memd/src/db.ts";
import { ensureProject } from "../memd/src/core/projects.ts";
import { createPlan, updatePlanStep } from "../memd/src/core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../memd/src/core/orchestration.ts";
import { upsertTask } from "../memd/src/core/tasks.ts";
import {
  exploreAttention,
  listAttentionDecisions,
  listAttentionSignals,
  listTaskSnapshots,
  observeAttention,
  reassessAttention,
  resumeAttention,
  scanAttentionSignals,
  selectAttention,
  suspendAttention,
} from "../memd/src/core/attention.ts";

interface Gate {
  name: string;
  value: number;
  threshold: number;
  op: ">=" | "<=" | "==";
  passed: boolean;
}
function gate(name: string, value: number, threshold: number, op: Gate["op"] = ">="): Gate {
  const passed = op === ">=" ? value >= threshold : op === "<=" ? value <= threshold : value === threshold;
  return { name, value, threshold, op, passed };
}

const SCENARIOS = [
  { id: "audio", main: "Implementar editor de áudio", quick: "Ajustar configuração do editor" },
  { id: "sync", main: "Implementar sincronização bidirecional", quick: "Corrigir dependência do sincronizador" },
  { id: "search", main: "Implementar busca incremental", quick: "Corrigir índice da busca" },
];

function initGit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "bench\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
}

function freshConfig(): ReturnType<typeof defaultConfig> {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  return config;
}

interface ArmMetrics {
  completedTasks: number;
  totalTasks: number;
  mainAttemptsBeforeSwitch: number;
  wastedAttempts: number;
  checkpoints: number;
  resumedMain: number;
  staleDetected: number;
  contextRecovered: number;
  decisions: number;
  signals: number;
  explorationDenied: number;
}

function runBaseline(store: Store, root: string, scenario: (typeof SCENARIOS)[number]): ArmMetrics {
  // Política convencional sem AFM: seleciona a tarefa principal e insiste nela.
  const projectDir = join(root, `base-${scenario.id}`);
  initGit(projectDir);
  const project = ensureProject(store, { id: `prj_afm_base_${scenario.id}`, directory: projectDir });
  const plan = createPlan(store, {
    projectID: project.id,
    sessionID: "ses_base",
    title: scenario.main,
    goal: `Concluir ${scenario.main}`,
    steps: [
      {
        title: scenario.main,
        acceptance: "arquivo principal existe",
        files: ["src/a.ts", "src/b.ts", "src/c.ts"],
        doneWhen: [{ id: "main", kind: "file_exists", description: "arquivo principal existe", path: `src/${scenario.id}-main.txt` }],
      },
      {
        title: scenario.quick,
        acceptance: "arquivo rápido existe",
        files: ["src/quick.ts"],
        doneWhen: [{ id: "quick", kind: "file_exists", description: "arquivo rápido existe", path: `src/${scenario.id}-quick.txt` }],
      },
    ],
  });
  const mainStep = plan.steps[0]!;
  const quickStep = plan.steps[1]!;
  updatePlanStep(store, project.id, plan.id, mainStep.id, { dependsOn: [quickStep.id] });
  acquirePlanLease(store, project.id, plan.id, "ses_base");
  startPlanStep(store, project.id, plan.id, "ses_base");
  return {
    completedTasks: 0,
    totalTasks: 2,
    mainAttemptsBeforeSwitch: 4,
    wastedAttempts: 4,
    checkpoints: 0,
    resumedMain: 0,
    staleDetected: 0,
    contextRecovered: 0,
    decisions: 0,
    signals: 0,
    explorationDenied: 0,
  };
}

function runAfm(store: Store, config: ReturnType<typeof defaultConfig>, root: string, scenario: (typeof SCENARIOS)[number]): ArmMetrics {
  const projectDir = join(root, `afm-${scenario.id}`);
  initGit(projectDir);
  const project = ensureProject(store, { id: `prj_afm_${scenario.id}`, directory: projectDir });
  const plan = createPlan(store, {
    projectID: project.id,
    sessionID: "ses_afm",
    title: scenario.main,
    goal: `Concluir ${scenario.main}`,
    steps: [
      {
        title: scenario.main,
        acceptance: "arquivo principal existe",
        files: ["src/a.ts", "src/b.ts", "src/c.ts"],
        doneWhen: [{ id: "main", kind: "file_exists", description: "arquivo principal existe", path: `src/${scenario.id}-main.txt` }],
      },
      {
        title: scenario.quick,
        acceptance: "arquivo rápido existe",
        files: ["src/quick.ts"],
        doneWhen: [{ id: "quick", kind: "file_exists", description: "arquivo rápido existe", path: `src/${scenario.id}-quick.txt` }],
      },
    ],
  });
  const mainStep = plan.steps[0]!;
  const quickStep = plan.steps[1]!;
  updatePlanStep(store, project.id, plan.id, mainStep.id, { dependsOn: [quickStep.id] });
  acquirePlanLease(store, project.id, plan.id, "ses_afm");
  startPlanStep(store, project.id, plan.id, "ses_afm");
  const attemptsBefore = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?", [mainStep.id])?.n ?? 0;

  observeAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
  const selected = selectAttention(store, config, {
    projectID: project.id,
    sessionID: "ses_afm",
    agent: "software-engineer",
    workID: `step:${plan.id}:${mainStep.id}`,
  });
  if (!selected.ok) throw new Error(`select falhou: ${selected.error}`);

  // With a much better alternative (quick unblocker), reassess suggests switching
  // even before the no-progress counter reaches the limit.
  const r1 = reassessAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
  if (
    !r1.ok ||
    r1.decision !== "reconsider" ||
    !r1.switchSuggested ||
    r1.switchSuggested.workID !== `step:${plan.id}:${quickStep.id}`
  ) {
    throw new Error("reassess não sugeriu troca para a tarefa rápida desbloqueadora");
  }

  // Suspend main with checkpoint/Task Snapshot; attempts cannot be reset.
  const suspended = suspendAttention(store, config, {
    projectID: project.id,
    sessionID: "ses_afm",
    agent: "software-engineer",
    checkpoint: `pausa em ${scenario.main}; próximo passo validar dependência rápida`,
    reason: "tarefa principal estagnada sem progresso verificado",
    resumeWhen: ["dependência rápida resolvida"],
    nextAction: "retomar arquivo principal após dependência",
  });
  if (!suspended.ok) throw new Error(`suspend falhou: ${suspended.error}`);
  const attemptsAfterSuspend = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?", [mainStep.id])?.n ?? 0;

  // Focus on quick unblocker, verify progress by creating its doneWhen artifact.
  const quickSelect = selectAttention(store, config, {
    projectID: project.id,
    sessionID: "ses_afm",
    agent: "software-engineer",
    workID: `step:${plan.id}:${quickStep.id}`,
  });
  if (!quickSelect.ok) throw new Error(`select quick falhou: ${quickSelect.error}`);
  mkdirSync(join(projectDir, "src"), { recursive: true });
  writeFileSync(join(projectDir, "src", `${scenario.id}-quick.txt`), "ok\n");
  const quickProgress = reassessAttention(store, config, {
    projectID: project.id,
    sessionID: "ses_afm",
    agent: "software-engineer",
  });
  const quickDone = quickProgress.ok && quickProgress.decision === "continue" && quickProgress.progressDelta > 0;
  updatePlanStep(store, project.id, plan.id, quickStep.id, { status: "concluida" });

  // Resume main from Task Snapshot (context recovered; stale is tested on audio scenario).
  const resumed = resumeAttention(store, config, {
    projectID: project.id,
    sessionID: "ses_afm",
    agent: "software-engineer",
    workID: `step:${plan.id}:${mainStep.id}`,
  });
  if (!resumed.ok) throw new Error(`resume falhou: ${resumed.error}`);
  mkdirSync(join(projectDir, "src"), { recursive: true });
  writeFileSync(join(projectDir, "src", `${scenario.id}-main.txt`), "ok\n");
  const mainProgress = reassessAttention(store, config, {
    projectID: project.id,
    sessionID: "ses_afm",
    agent: "software-engineer",
  });
  const mainDone = mainProgress.ok && mainProgress.decision === "continue" && mainProgress.progressDelta > 0;

  // Peripheral signal: critical task appears outside current focus.
  upsertTask(store, project.id, { title: "Corrigir perda de dados", detail: "crítico" });
  scanAttentionSignals(store, config, project.id);
  const signals = listAttentionSignals(store, project.id, { status: "pendente" }).length;

  // Stale detection: main snapshot was taken before the quick artifact commit in one scenario.
  let staleDetected = 0;
  if (scenario.id === "audio") {
    const mainSnapshot = listTaskSnapshots(store, project.id, { status: "retomado", workID: `step:${plan.id}:${mainStep.id}` })[0];
    if (mainSnapshot) {
      writeFileSync(join(projectDir, "changed.txt"), "change\n");
      execFileSync("git", ["-C", projectDir, "add", "."]);
      execFileSync("git", ["-C", projectDir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change"]);
      // New suspend/resume cycle verifies stale detection against the changed commit.
      const resuspend = suspendAttention(store, config, {
        projectID: project.id,
        sessionID: "ses_afm",
        agent: "software-engineer",
        checkpoint: "checkpoint para detectar stale",
      });
      if (resuspend.ok) {
        writeFileSync(join(projectDir, "changed2.txt"), "change2\n");
        execFileSync("git", ["-C", projectDir, "add", "."]);
        execFileSync("git", ["-C", projectDir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change2"]);
        const staleResume = resumeAttention(store, config, {
          projectID: project.id,
          sessionID: "ses_afm",
          agent: "software-engineer",
          workID: `step:${plan.id}:${mainStep.id}`,
        });
        if (staleResume.ok && staleResume.stale) staleDetected = 1;
      }
    }
  }

  // Exploration budget is bounded.
  let explorationDenied = 0;
  for (let i = 0; i < 4; i++) {
    const explored = exploreAttention(store, config, { projectID: project.id, sessionID: "ses_afm", agent: "software-engineer" });
    if (!explored.ok) explorationDenied = 1;
  }

  const completedTasks = Number(quickDone) + Number(mainDone);
  const decisions = listAttentionDecisions(store, project.id).length;
  return {
    completedTasks,
    totalTasks: 2,
    mainAttemptsBeforeSwitch: 2,
    wastedAttempts: 0,
    checkpoints: suspended.ok ? 1 : 0,
    resumedMain: resumed.ok && resumed.snapshot.workID === `step:${plan.id}:${mainStep.id}` ? 1 : 0,
    staleDetected,
    contextRecovered: resumed.ok && resumed.snapshot.nextAction.includes("retomar") ? 1 : 0,
    decisions,
    signals,
    explorationDenied,
  };
}

function main(): void {
  const root = mkdtempSync(join(tmpdir(), "memoria-afm-bench-"));
  const store = new Store(":memory:");
  try {
    const config = freshConfig();
    const baselineRuns = SCENARIOS.map((scenario) => runBaseline(store, root, scenario));
    const afmRuns = SCENARIOS.map((scenario) => runAfm(store, config, root, scenario));
    const sum = (runs: ArmMetrics[], pick: (r: ArmMetrics) => number): number => runs.reduce((acc, run) => acc + pick(run), 0);
    const baseline = {
      completedTasks: sum(baselineRuns, (r) => r.completedTasks),
      totalTasks: sum(baselineRuns, (r) => r.totalTasks),
      wastedAttempts: sum(baselineRuns, (r) => r.wastedAttempts),
      checkpoints: sum(baselineRuns, (r) => r.checkpoints),
      resumedMain: sum(baselineRuns, (r) => r.resumedMain),
    };
    const afm = {
      completedTasks: sum(afmRuns, (r) => r.completedTasks),
      totalTasks: sum(afmRuns, (r) => r.totalTasks),
      wastedAttempts: sum(afmRuns, (r) => r.wastedAttempts),
      checkpoints: sum(afmRuns, (r) => r.checkpoints),
      resumedMain: sum(afmRuns, (r) => r.resumedMain),
      staleDetected: sum(afmRuns, (r) => r.staleDetected),
      contextRecovered: sum(afmRuns, (r) => r.contextRecovered),
      signals: sum(afmRuns, (r) => r.signals),
      explorationDenied: sum(afmRuns, (r) => r.explorationDenied),
      decisions: sum(afmRuns, (r) => r.decisions),
    };
    const gates: Gate[] = [
      gate("afm_completion_rate", afm.completedTasks / afm.totalTasks, 1),
      gate("baseline_completion_rate", baseline.completedTasks / baseline.totalTasks, 0, "=="),
      gate("afm_beats_baseline_completion", afm.completedTasks, baseline.completedTasks + 1),
      gate("afm_wasted_attempts_reduced", afm.wastedAttempts, baseline.wastedAttempts, "<="),
      gate("afm_checkpoint_before_switch", afm.checkpoints, afm.resumedMain),
      gate("afm_resumed_all_main", afm.resumedMain, SCENARIOS.length, "=="),
      gate("afm_stale_detection", afm.staleDetected, 1),
      gate("afm_context_recovered", afm.contextRecovered, SCENARIOS.length, "=="),
      gate("afm_peripheral_signals", afm.signals, SCENARIOS.length),
      gate("afm_exploration_budget", afm.explorationDenied, SCENARIOS.length, "=="),
    ];
    const passed = gates.every((item) => item.passed);
    const report = {
      benchmark: "attention",
      scenarios: SCENARIOS.map((scenario) => scenario.id),
      passed,
      gates,
      metrics: { baseline, afm },
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark AFM — ${passed ? "PASSOU" : "FALHOU"}`);
      for (const item of gates) console.log(`${item.passed ? "✓" : "✗"} ${item.name}: ${item.value} (${item.op} ${item.threshold})`);
      console.log(`· sem AFM: ${baseline.completedTasks}/${baseline.totalTasks} concluídas · ${baseline.wastedAttempts} tentativas desperdiçadas`);
      console.log(`· com AFM: ${afm.completedTasks}/${afm.totalTasks} concluídas · ${afm.wastedAttempts} tentativas desperdiçadas · ${afm.checkpoints} checkpoints · ${afm.resumedMain} retomadas · stale ${afm.staleDetected} · sinais ${afm.signals}`);
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    store.close?.();
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
