import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { NoteRow, ProjectRow, Store, TaskRow } from "./db.ts";
import { currentPlan } from "./core/plans.ts";
import { getProjectMap, listModuleMaps, type ModuleMapView } from "./maps.ts";
import { openTasks } from "./core/tasks.ts";
import { ensureWorkspace } from "./core/projects.ts";
import { clip, estimateTokens, gitInfo, now, sha1 } from "./util.ts";
import { recordLedgerEvent } from "./ledger-events.ts";

export interface SnapshotSectionMeta {
  hash: string;
  sourceVersion: string;
  updatedAt: number;
  reused: boolean;
  status: "fresh" | "stale";
}

export interface ProjectSnapshot {
  snapshotId: string;
  version: number;
  projectId: string;
  generatedAt: number;
  hash: string;
  source: { branch: string; commit: string; dirty: boolean };
  identity: Record<string, unknown>;
  health: Record<string, unknown>;
  progress: Record<string, unknown>;
  work: Record<string, unknown>;
  memory: Record<string, unknown>;
  agents: Record<string, unknown>;
  focus: Record<string, unknown>;
  modules: Record<string, unknown>;
  pointers: Record<string, unknown>;
  sections: Record<string, SnapshotSectionMeta>;
}

export interface ModuleSnapshot {
  moduleId: string;
  projectId: string;
  modulePath: string;
  title: string;
  summary: string;
  source: { branch: string; commit: string; dirty: boolean; mapSourceCommitSha: string };
  dependencies: { imports: string[]; external: string[]; dependents: string[] };
  interfaces: { symbols: Array<{ name: string; kind: string }>; files: Array<{ path: string; lines: number; language: string }> };
  tests: string[];
  commands: string[];
  knownIssues: string[];
  pointers: { ledger: string; mapFile?: string };
  hash: string;
  updatedAt: number;
  sections: Record<string, SnapshotSectionMeta>;
}

export interface SnapshotBuildResult {
  snapshot: ProjectSnapshot;
  markdown: string;
  moduleSnapshots: ModuleSnapshot[];
  moduleCount: number;
  changed: boolean;
}

interface ProjectSnapshotRow {
  id: string;
  project_id: string;
  version: number;
  snapshot_json: string;
  sections_json: string;
  hash: string;
  source_commit: string;
  source_branch: string;
  source_dirty: number;
  generated_at: number;
  updated_at: number;
}

interface ModuleSnapshotRow {
  project_id: string;
  module_path: string;
  snapshot_json: string;
  hash: string;
  source_commit: string;
  source_dirty: number;
  generated_at: number;
  updated_at: number;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function gitDirty(dir: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  try {
    const out = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=normal"], {
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

export function moduleSnapshotSlug(modulePath: string): string {
  return modulePath.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "module";
}

function evidenceCommand(inputJson: string): string {
  try {
    const parsed = JSON.parse(inputJson) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (typeof record.command === "string") return record.command;
      if (typeof record.cmd === "string") return record.cmd;
    }
  } catch {
    // ignore
  }
  return "";
}

const TEST_COMMAND_RE = /(bun test|npm test|pnpm test|yarn test|pytest|jest|vitest|cargo test|go test|typecheck|tsc\b)/i;
const BUILD_COMMAND_RE = /(build|compile|tsc\b|typecheck|bun run build)/i;

function buildHealth(
  store: Store,
  projectID: string,
  directory: string,
  source: { branch: string; commit: string; dirty: boolean },
  blockers: string[],
): Record<string, unknown> {
  const workspace = ensureWorkspace(store, projectID, directory);
  const rows = store.all<{
    id: string;
    tool: string;
    status: string;
    input_json: string;
    commit_sha: string;
    branch: string;
    created_at: number;
    workspace_id: string;
  }>(
    "SELECT id, tool, status, input_json, commit_sha, branch, created_at, workspace_id FROM tool_evidence WHERE project_id = ? AND workspace_id = ? ORDER BY created_at DESC LIMIT 300",
    [projectID, workspace.id],
  );
  const execution = rows.filter((row) => /(bash|shell|run|test|exec|terminal|command)/i.test(row.tool));
  const testRow = execution.find((row) => TEST_COMMAND_RE.test(evidenceCommand(row.input_json)));
  const buildRow = execution.find((row) => BUILD_COMMAND_RE.test(evidenceCommand(row.input_json)));

  const evaluate = (row: typeof rows[number] | undefined): { status: string; command: string; commit: string; at: number | null } => {
    if (!row) return { status: "unknown", command: "", commit: "", at: null };
    const raw = row.status === "completed" ? "passed" : row.status === "error" ? "failed" : "unknown";
    const command = evidenceCommand(row.input_json);
    let status = raw;
    if (raw === "passed" || raw === "failed") {
      if (source.dirty) status = "stale";
      else if (source.commit && row.commit_sha && row.commit_sha !== source.commit) status = "stale";
      else if (source.commit && !row.commit_sha) status = "unverified";
    }
    return { status, command, commit: row.commit_sha, at: row.created_at };
  };

  const tests = evaluate(testRow);
  const build = evaluate(buildRow);
  const effectiveBlockers = [...blockers];
  if (tests.status === "failed") effectiveBlockers.push("testes_falhando");
  const status =
    effectiveBlockers.length > 0 ? "degraded" : tests.status === "passed" ? "ok" : "unknown";
  return {
    status,
    build: build.status,
    tests: tests.status,
    blockers: effectiveBlockers,
    lastTest: testRow
      ? { command: clip(tests.command, 160), status: tests.status, commit: tests.commit, at: tests.at }
      : null,
    lastBuild: buildRow ? { command: clip(build.command, 160), status: build.status, commit: build.commit, at: build.at } : null,
  };
}

function buildProgress(
  store: Store,
  projectID: string,
): { data: Record<string, unknown>; blockedTitles: string[] } {
  const plan = currentPlan(store, projectID);
  if (!plan) {
    return {
      blockedTitles: [],
      data: {
        activePlan: null,
        currentStep: null,
        checkpoint: "",
        nextAction: "definir plano com o Planner",
        steps: { total: 0, done: 0, blocked: 0, pending: 0 },
        run: null,
      },
    };
  }
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "concluida").length;
  const blocked = plan.steps.filter((step) => step.status === "bloqueada");
  const byID = new Map(plan.steps.map((step) => [step.id, step]));
  const ready = plan.steps.find(
    (step) =>
      step.status === "pendente" &&
      step.dependsOn.every((dep) => byID.get(dep)?.status === "concluida"),
  );
  const currentStep =
    plan.steps.find((step) => step.id === plan.currentStepID) ??
    plan.steps.find((step) => step.status === "fazendo") ??
    ready ??
    null;
  const runRow = store.get<{
    state: string;
    current_step_id: string | null;
    no_progress_cycles: number;
    lease_session_id: string | null;
    lease_expires_at: number | null;
    last_progress_at: number;
    updated_at: number;
  }>("SELECT * FROM plan_runs WHERE project_id = ? AND plan_id = ?", [projectID, plan.id]);
  const failedAttempts = currentStep
    ? store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM plan_step_attempts WHERE plan_id = ? AND step_id = ? AND status = 'failed'",
        [plan.id, currentStep.id],
      )?.n ?? 0
    : 0;
  let nextAction = "validar resultado da etapa atual";
  if (runRow?.state === "blocked" || blocked.length > 0) nextAction = "revisar bloqueio e replanejar";
  else if (!currentStep && done === total && total > 0) nextAction = "consolidar experiência e concluir";
  else if (ready) nextAction = `executar etapa: ${ready.title}`;
  else if (currentStep) nextAction = `executar/validar etapa: ${currentStep.title}`;

  return {
    blockedTitles: blocked.map((step) => `step_blocked:${step.title}`),
    data: {
      activePlan: {
        id: plan.id,
        title: plan.title,
        status: plan.status,
        goal: clip(plan.goal, 300),
        acceptance: clip(plan.acceptance, 240),
        risks: plan.risks.slice(0, 5).map((risk) => clip(risk, 160)),
      },
      currentStep: currentStep
        ? {
            id: currentStep.id,
            title: currentStep.title,
            status: currentStep.status,
            acceptance: clip(currentStep.acceptance, 240),
            files: currentStep.files.slice(0, 8),
            modulePaths: currentStep.modulePaths.slice(0, 6),
          }
        : null,
      checkpoint: clip(plan.checkpoint, 400),
      nextAction,
      steps: {
        total,
        done,
        blocked: blocked.length,
        pending: plan.steps.filter((step) => step.status === "pendente").length,
      },
      run: runRow
        ? {
            state: runRow.state,
            noProgressCycles: runRow.no_progress_cycles,
            failedAttemptsCurrentStep: failedAttempts,
            leaseActive: Boolean(runRow.lease_session_id && (runRow.lease_expires_at ?? 0) > now()),
            leaseSessionID: runRow.lease_session_id,
            lastProgressAt: runRow.last_progress_at,
          }
        : null,
    },
  };
}

function buildWork(store: Store, projectID: string): Record<string, unknown> {
  const tasks = openTasks(store, projectID, 8);
  const errorRows = store.all<{ errors_json: string; ts: number }>(
    "SELECT errors_json, ts FROM slots WHERE project_id = ? AND errors_json != '[]' ORDER BY ts DESC LIMIT 5",
    [projectID],
  );
  const recentErrors: string[] = [];
  for (const row of errorRows) {
    try {
      const parsed = JSON.parse(row.errors_json) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed.slice(0, 2)) {
        if (typeof item === "string" && item.trim()) recentErrors.push(clip(item, 180));
      }
    } catch {
      // ignore invalid row
    }
    if (recentErrors.length >= 5) break;
  }
  return {
    openTasks: tasks.map((task: TaskRow) => ({
      id: task.id,
      title: clip(task.title, 160),
      nextSteps: task.next_steps ? clip(task.next_steps, 160) : null,
      updatedAt: task.updated_at,
    })),
    recentErrors,
  };
}

function buildMemory(store: Store, projectID: string): Record<string, unknown> {
  const ts = now();
  const counts = {
    notes: store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectID])?.n ?? 0,
    confirmed:
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1 AND status = 'confirmada'",
        [projectID],
      )?.n ?? 0,
    hypotheses:
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1 AND status = 'hipotese'",
        [projectID],
      )?.n ?? 0,
    episodes: store.get<{ n: number }>("SELECT COUNT(*) AS n FROM episodes WHERE project_id = ?", [projectID])?.n ?? 0,
    checklist:
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM checklist WHERE project_id = ? AND status = 'ativa'",
        [projectID],
      )?.n ?? 0,
    specializations:
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM agent_specializations s JOIN notes n ON n.id = s.note_id WHERE n.project_id = ? AND n.valid = 1",
        [projectID],
      )?.n ?? 0,
  };
  const recent = store.all<NoteRow>(
    `SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND status = 'confirmada'
       AND type IN ('decisao', 'restricao', 'preferencia')
       AND (valid_until IS NULL OR valid_until = 0 OR valid_until > ?)
     ORDER BY importance DESC, updated_at DESC LIMIT 3`,
    [projectID, ts],
  );
  return {
    counts,
    recentDecisions: recent.map((note) => ({
      id: note.id,
      type: note.type,
      statement: clip(note.statement, 180),
      updatedAt: note.updated_at,
    })),
  };
}

function buildAgents(store: Store, projectID: string): Record<string, unknown> {
  const rows = store.all<{ role: string; version: string; agent_file: string; first_seen_at: number }>(
    "SELECT role, version, agent_file, first_seen_at FROM agent_canonical_versions WHERE project_id = ? ORDER BY role, first_seen_at DESC",
    [projectID],
  );
  const byRole: Record<string, { version: string; file: string; firstSeenAt: number }> = {};
  for (const row of rows) {
    if (!byRole[row.role]) {
      byRole[row.role] = { version: row.version, file: row.agent_file, firstSeenAt: row.first_seen_at };
    }
  }
  return { canonical: byRole };
}

function buildModuleSnapshot(
  module: ModuleMapView,
  source: { branch: string; commit: string; dirty: boolean },
  tasks: TaskRow[],
  ts: number,
): ModuleSnapshot {
  const slug = moduleSnapshotSlug(module.modulePath);
  const segment = module.modulePath.split("/").pop() ?? module.modulePath;
  const knownIssues = tasks
    .filter((task) => {
      const text = `${task.title} ${task.detail ?? ""} ${task.next_steps ?? ""}`.toLowerCase();
      return text.includes(module.modulePath.toLowerCase()) || text.includes(segment.toLowerCase());
    })
    .map((task) => clip(task.title, 160))
    .slice(0, 5);
  const data = {
    moduleId: module.id,
    projectId: module.projectID,
    modulePath: module.modulePath,
    title: module.title,
    summary: module.summary,
    source: {
      branch: source.branch,
      commit: source.commit,
      dirty: source.dirty,
      mapSourceCommitSha: module.sourceCommitSha,
    },
    dependencies: {
      imports: module.imports,
      external: module.external,
      dependents: module.dependents,
    },
    interfaces: {
      symbols: module.symbols.slice(0, 60).map((symbol) => ({ name: symbol.name, kind: symbol.kind })),
      files: module.files.map((file) => ({ path: file.path, lines: file.lines, language: file.language })),
    },
    tests: module.tests,
    commands: module.commands,
    knownIssues,
    pointers: {
      ledger: `snapshot/modules/${slug}.snapshot.json`,
      ...(module.gitPath ? { mapFile: module.gitPath } : {}),
    },
  };
  const sourceVersion = `${module.sourceCommitSha}:${module.updatedAt}`;
  const hash = sha1(JSON.stringify({ data, sourceVersion }));
  return {
    ...data,
    hash,
    updatedAt: ts,
    sections: {
      module: { hash, sourceVersion, updatedAt: ts, reused: false, status: "fresh" },
    },
  };
}

export function getLatestSnapshot(store: Store, projectID: string): ProjectSnapshot | undefined {
  const row = store.get<ProjectSnapshotRow>(
    "SELECT * FROM project_snapshots WHERE project_id = ? ORDER BY version DESC LIMIT 1",
    [projectID],
  );
  if (!row) return undefined;
  return parseJson<ProjectSnapshot | undefined>(row.snapshot_json, undefined);
}

export function getModuleSnapshot(store: Store, projectID: string, modulePath: string): ModuleSnapshot | undefined {
  const row = store.get<ModuleSnapshotRow>(
    "SELECT * FROM module_snapshots WHERE project_id = ? AND module_path = ?",
    [projectID, modulePath],
  );
  if (!row) return undefined;
  return parseJson<ModuleSnapshot | undefined>(row.snapshot_json, undefined);
}

function buildFocus(store: Store, projectID: string, ts: number): Record<string, unknown> {
  const states = store.all<{
    session_id: string;
    agent: string;
    state: string;
    active_work_id: string | null;
    active_progress: number;
    exploration_count: number;
    reassess_without_progress: number;
    last_progress_at: number | null;
    updated_at: number;
  }>(
    `SELECT session_id, agent, state, active_work_id, active_progress, exploration_count, reassess_without_progress, last_progress_at, updated_at
       FROM attention_states WHERE project_id = ? ORDER BY updated_at DESC LIMIT 10`,
    [projectID],
  );
  const suspended = store.all<{
    work_id: string;
    title: string;
    pause_reason: string;
    resume_when_json: string;
    source_commit: string;
    updated_at: number;
  }>(
    `SELECT work_id, title, pause_reason, resume_when_json, source_commit, updated_at
       FROM task_snapshots WHERE project_id = ? AND status = 'suspenso' ORDER BY updated_at DESC LIMIT 10`,
    [projectID],
  );
  const signals = store.all<{ id: string; kind: string; severity: string; work_id: string; message: string; updated_at: number }>(
    `SELECT id, kind, severity, work_id, message, updated_at FROM attention_signals
      WHERE project_id = ? AND status = 'pendente'
      ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, updated_at DESC LIMIT 10`,
    [projectID],
  );
  const parseResume = (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  };
  const decisions = store.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM attention_decisions WHERE project_id = ?",
    [projectID],
  )?.n ?? 0;
  void ts;
  return {
    states: states.map((row) => ({
      sessionID: row.session_id,
      agent: row.agent,
      state: row.state,
      activeWorkID: row.active_work_id,
      activeProgress: row.active_progress,
      explorationCount: row.exploration_count,
      reassessWithoutProgress: row.reassess_without_progress,
      lastProgressAt: row.last_progress_at,
      updatedAt: row.updated_at,
    })),
    suspended: suspended.map((row) => ({
      workID: row.work_id,
      title: row.title,
      pauseReason: row.pause_reason,
      resumeWhen: parseResume(row.resume_when_json),
      sourceCommit: row.source_commit,
      updatedAt: row.updated_at,
    })),
    signals: signals.map((row) => ({
      id: row.id,
      kind: row.kind,
      severity: row.severity,
      workID: row.work_id,
      message: clip(row.message, 220),
      updatedAt: row.updated_at,
    })),
    decisionsCount: decisions,
  };
}

export function buildProjectSnapshot(store: Store, projectID: string): SnapshotBuildResult | undefined {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return undefined;
  const ts = now();
  const info = gitInfo(project.directory);
  const source = { branch: info.branch, commit: info.commit, dirty: gitDirty(project.directory) };
  const progress = buildProgress(store, projectID);
  const map = getProjectMap(store, projectID);
  const modules = listModuleMaps(store, projectID);
  const tasks = openTasks(store, projectID, 50);
  const prevRow = store.get<ProjectSnapshotRow>(
    "SELECT * FROM project_snapshots WHERE project_id = ? ORDER BY version DESC LIMIT 1",
    [projectID],
  );
  const prev = prevRow ? parseJson<ProjectSnapshot | undefined>(prevRow.snapshot_json, undefined) : undefined;
  const prevSections = prev?.sections ?? {};

  const identity = {
    name: project.name || projectID,
    type: "OpenCode project",
    projectId: project.id,
    objective: progress.data.activePlan
      ? (progress.data.activePlan as { goal?: string }).goal ?? project.name
      : project.name,
    remote: project.remote || null,
  };
  const health = buildHealth(store, projectID, project.directory, source, progress.blockedTitles);
  const work = buildWork(store, projectID);
  const memory = buildMemory(store, projectID);
  const agents = buildAgents(store, projectID);
  const focus = buildFocus(store, projectID, ts);
  const moduleSummaries = modules.map((module) => ({
    modulePath: module.modulePath,
    title: module.title,
    summary: clip(module.summary, 180),
    files: module.files.length,
    tests: module.tests.length,
    snapshot: `snapshot/modules/${moduleSnapshotSlug(module.modulePath)}.snapshot.json`,
  }));
  const pointers = {
    architecture: map ? "maps/project.md" : null,
    modules: "snapshot/modules/",
    plan: progress.data.activePlan ? `plans/${(progress.data.activePlan as { id: string }).id}/steps.json` : null,
    notes: "notes/",
    episodes: "episodes/",
    decisions: "docs/ADR.md",
    agents: "agents/",
    history: "events/",
    snapshot: "snapshot/project.snapshot.json",
    snapshotMarkdown: "snapshot/project.snapshot.md",
    sqlite: {
      planID: progress.data.activePlan ? (progress.data.activePlan as { id: string }).id : null,
      mapID: map?.id ?? null,
      noteCount: (memory.counts as { notes: number }).notes,
    },
  };

  const rawSections: Record<string, { data: unknown; sourceVersion: string }> = {
    identity: {
      data: identity,
      sourceVersion: sha1(JSON.stringify([project.id, project.name, project.remote, identity.objective])),
    },
    source: {
      data: source,
      sourceVersion: `${source.branch}:${source.commit}:${source.dirty ? 1 : 0}`,
    },
    health: {
      data: health,
      sourceVersion: `${source.commit}:${source.dirty ? 1 : 0}:${JSON.stringify(health)}`,
    },
    progress: {
      data: progress.data,
      sourceVersion: `${progress.data.activePlan ? (progress.data.activePlan as { id: string }).id : "none"}:${
        (progress.data.activePlan as { id?: string; status?: string } | null)?.status ?? ""
      }:${sha1(JSON.stringify(progress.data))}`,
    },
    work: {
      data: work,
      sourceVersion: sha1(JSON.stringify(work)),
    },
    memory: {
      data: memory,
      sourceVersion: sha1(JSON.stringify(memory)),
    },
    agents: {
      data: agents,
      sourceVersion: sha1(JSON.stringify(agents)),
    },
    focus: {
      data: focus,
      sourceVersion: sha1(JSON.stringify(focus)),
    },
    modules: {
      data: {
        summary: map?.summary ?? "Mapa ainda não gerado.",
        mapVersion: map?.version ?? null,
        mapFingerprint: map?.fingerprint ?? null,
        mapSourceCommit: map?.sourceCommitSha ?? null,
        items: moduleSummaries,
      },
      sourceVersion: `${map?.fingerprint ?? "no-map"}:${modules.length}:${modules.map((m) => m.updatedAt).join(",")}`,
    },
    pointers: {
      data: pointers,
      sourceVersion: sha1(JSON.stringify([pointers, identity, progress.data.activePlan])),
    },
  };

  const sections: Record<string, SnapshotSectionMeta> = {};
  for (const [name, section] of Object.entries(rawSections)) {
    const hash = sha1(JSON.stringify({ data: section.data, sourceVersion: section.sourceVersion }));
    const prior = prevSections[name];
    const reused = prior?.hash === hash;
    sections[name] = {
      hash,
      sourceVersion: section.sourceVersion,
      updatedAt: reused ? prior.updatedAt : ts,
      reused,
      status: "fresh",
    };
  }
  const overallHash = sha1(
    JSON.stringify(
      Object.keys(sections)
        .sort()
        .map((name) => [name, sections[name]!.hash]),
    ),
  );

  const moduleSnapshots: ModuleSnapshot[] = [];
  let modulesChanged = false;
  const existingModules = new Map(
    store
      .all<ModuleSnapshotRow>("SELECT * FROM module_snapshots WHERE project_id = ?", [projectID])
      .map((row) => [row.module_path, row]),
  );
  for (const module of modules) {
    const built = buildModuleSnapshot(module, source, tasks, ts);
    const prior = existingModules.get(module.modulePath);
    if (prior?.hash === built.hash) {
      built.updatedAt = prior.updated_at;
      built.sections.module = {
        ...built.sections.module!,
        updatedAt: prior.updated_at,
        reused: true,
      };
    } else {
      modulesChanged = true;
    }
    moduleSnapshots.push(built);
  }

  if (prevRow && prevRow.hash === overallHash && !modulesChanged) {
    const existing = prev ?? parseJson<ProjectSnapshot>(prevRow.snapshot_json, undefined as unknown as ProjectSnapshot);
    return {
      snapshot: existing,
      markdown: renderSnapshotMarkdown(existing),
      moduleSnapshots,
      moduleCount: modules.length,
      changed: false,
    };
  }

  const version = (prevRow?.version ?? 0) + 1;
  const snapshotId = `snap_${sha1(projectID).slice(0, 8)}_${String(version).padStart(4, "0")}`;
  const snapshot: ProjectSnapshot = {
    snapshotId,
    version,
    projectId: projectID,
    generatedAt: ts,
    hash: overallHash,
    source,
    identity,
    health,
    progress: progress.data,
    work,
    memory,
    agents,
    focus,
    modules: rawSections.modules!.data as Record<string, unknown>,
    pointers,
    sections,
  };
  const changedSections = Object.entries(sections)
    .filter(([, meta]) => !meta.reused)
    .map(([name]) => name);
  store.tx(() => {
    store.run(
      `INSERT INTO project_snapshots(id, project_id, version, snapshot_json, sections_json, hash, source_commit, source_branch, source_dirty, generated_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        snapshotId,
        projectID,
        version,
        JSON.stringify(snapshot),
        JSON.stringify(sections),
        overallHash,
        source.commit,
        source.branch,
        source.dirty ? 1 : 0,
        ts,
        ts,
      ],
    );
    for (const mod of moduleSnapshots) {
      const prior = existingModules.get(mod.modulePath);
      if (prior?.hash === mod.hash) continue;
      store.run(
        `INSERT INTO module_snapshots(project_id, module_path, snapshot_json, hash, source_commit, source_dirty, generated_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, module_path) DO UPDATE SET
           snapshot_json = excluded.snapshot_json, hash = excluded.hash, source_commit = excluded.source_commit,
           source_dirty = excluded.source_dirty, generated_at = excluded.generated_at, updated_at = excluded.updated_at`,
        [projectID, mod.modulePath, JSON.stringify(mod), mod.hash, source.commit, source.dirty ? 1 : 0, ts, ts],
      );
    }
    recordLedgerEvent(store, {
      projectID,
      kind: "snapshot.updated",
      entityType: "snapshot",
      entityID: snapshotId,
      payload: {
        version,
        snapshotId,
        hash: overallHash,
        changedSections,
        modulesChanged,
        source,
      },
    });
  });

  return {
    snapshot,
    markdown: renderSnapshotMarkdown(snapshot),
    moduleSnapshots,
    moduleCount: modules.length,
    changed: true,
  };
}

export function renderSnapshotMarkdown(snapshot: ProjectSnapshot): string {
  const identity = snapshot.identity as Record<string, unknown>;
  const health = snapshot.health as Record<string, unknown>;
  const progress = snapshot.progress as Record<string, unknown>;
  const work = snapshot.work as Record<string, unknown>;
  const memory = snapshot.memory as Record<string, unknown>;
  const agents = snapshot.agents as Record<string, unknown>;
  const modules = snapshot.modules as { items?: Array<Record<string, unknown>> };
  const pointers = snapshot.pointers as Record<string, unknown>;
  const lines: string[] = [];
  lines.push(`# Snapshot do projeto — ${String(identity.name ?? snapshot.projectId)}`, "");
  lines.push(`- **Snapshot:** ${snapshot.snapshotId} (v${snapshot.version})`);
  lines.push(`- **Gerado em:** ${new Date(snapshot.generatedAt).toISOString()}`);
  lines.push(
    `- **Fonte:** ${snapshot.source.branch || "(sem branch)"}@${snapshot.source.commit ? snapshot.source.commit.slice(0, 12) : "(sem commit)"} ${snapshot.source.dirty ? "· working tree sujo" : "· limpo"}`,
  );
  lines.push(`- **Objetivo:** ${String(identity.objective ?? "")}`, "");

  lines.push("## Saúde", "");
  lines.push(`- **Status:** ${String(health.status ?? "unknown")}`);
  lines.push(`- **Testes:** ${String(health.tests ?? "unknown")} · **Build:** ${String(health.build ?? "unknown")}`);
  const blockers = Array.isArray(health.blockers) ? (health.blockers as string[]) : [];
  lines.push(`- **Bloqueios:** ${blockers.length ? blockers.join("; ") : "nenhum"}`);
  lines.push("");

  lines.push("## Progresso", "");
  const plan = progress.activePlan as Record<string, unknown> | null;
  if (plan) {
    lines.push(`- **Plano ativo:** ${String(plan.title ?? "")} (${String(plan.status ?? "")}) [${String(plan.id ?? "")}]`);
  } else {
    lines.push("- **Plano ativo:** nenhum");
  }
  const step = progress.currentStep as Record<string, unknown> | null;
  lines.push(
    `- **Etapa atual:** ${step ? `[${String(step.status)}] ${String(step.title)}` : "(nenhuma)"}`,
  );
  if (step?.acceptance) lines.push(`- **Aceite:** ${String(step.acceptance)}`);
  lines.push(`- **Checkpoint:** ${String(progress.checkpoint || "(vazio)")}`);
  lines.push(`- **Próxima ação:** ${String(progress.nextAction ?? "")}`);
  const steps = progress.steps as Record<string, number>;
  lines.push(`- **Etapas:** ${String(steps?.done ?? 0)}/${String(steps?.total ?? 0)} concluídas · ${String(steps?.blocked ?? 0)} bloqueadas`);
  lines.push("");

  lines.push("## Trabalho aberto", "");
  const tasks = Array.isArray(work.openTasks) ? (work.openTasks as Array<Record<string, unknown>>) : [];
  lines.push(`- **Tarefas abertas:** ${tasks.length ? tasks.map((task) => String(task.title ?? "")).join("; ") : "nenhuma"}`);
  const errors = Array.isArray(work.recentErrors) ? (work.recentErrors as string[]) : [];
  lines.push(`- **Erros recentes:** ${errors.length ? errors.join(" | ") : "nenhum"}`, "");

  lines.push("## Memória", "");
  const counts = memory.counts as Record<string, number>;
  lines.push(
    `- **Notas:** ${String(counts?.notes ?? 0)} (${String(counts?.confirmed ?? 0)} confirmadas · ${String(counts?.hypotheses ?? 0)} hipóteses) · **Episódios:** ${String(counts?.episodes ?? 0)} · **Checklist:** ${String(counts?.checklist ?? 0)} · **Especializações:** ${String(counts?.specializations ?? 0)}`,
  );
  const recent = Array.isArray(memory.recentDecisions) ? (memory.recentDecisions as Array<Record<string, unknown>>) : [];
  for (const note of recent) {
    lines.push(`- [${String(note.type)}] ${String(note.statement)}`);
  }
  lines.push("");

  lines.push("## Módulos", "");
  const items = modules.items ?? [];
  if (items.length) {
    for (const mod of items) {
      lines.push(`- **${String(mod.modulePath)}** — ${String(mod.summary ?? "")} (${String(mod.files ?? 0)} arquivos, ${String(mod.tests ?? 0)} testes)`);
    }
  } else {
    lines.push("- Mapa ainda não gerado.");
  }
  lines.push("");

  lines.push("## Agentes", "");
  const canonical = (agents.canonical ?? {}) as Record<string, { version?: string }>;
  for (const [role, info] of Object.entries(canonical)) {
    lines.push(`- **${role}:** canônico v${String(info.version ?? "unknown")}`);
  }
  lines.push("");

  const focus = (snapshot.focus ?? {}) as {
    states?: Array<{ agent?: string; state?: string; activeWorkID?: string | null }>;
    suspended?: Array<{ workID?: string; title?: string; pauseReason?: string }>;
    signals?: Array<{ severity?: string; kind?: string; message?: string }>;
  };
  lines.push("## Foco e atenção", "");
  const focusStates = focus.states ?? [];
  lines.push(
    `- **Estados:** ${focusStates.length ? focusStates.map((item) => `${String(item.agent ?? "?")}:${String(item.state ?? "?")}${item.activeWorkID ? ` (${String(item.activeWorkID)})` : ""}`).join("; ") : "nenhum"}`,
  );
  const suspended = focus.suspended ?? [];
  lines.push(
    `- **Suspensas:** ${suspended.length ? suspended.map((item) => `${String(item.title || item.workID)}${item.pauseReason ? ` (${String(item.pauseReason)})` : ""}`).join("; ") : "nenhuma"}`,
  );
  const focusSignals = focus.signals ?? [];
  lines.push(
    `- **Sinais pendentes:** ${focusSignals.length ? focusSignals.map((item) => `[${String(item.severity)}] ${String(item.kind)}: ${String(item.message)}`).join(" | ") : "nenhum"}`,
    "",
  );

  lines.push("## Ponteiros", "");
  for (const [key, value] of Object.entries(pointers)) {
    if (value === null || value === undefined || typeof value === "object") continue;
    lines.push(`- **${key}:** ${String(value)}`);
  }
  return lines.join("\n").trimEnd();
}


export function renderSnapshotCompact(
  snapshot: ProjectSnapshot,
  role: "software-engineer" | "planner" | "builder" | string = "software-engineer",
  tokensBudget = 220,
): string {
  const identity = snapshot.identity as Record<string, unknown>;
  const health = snapshot.health as Record<string, unknown>;
  const progress = snapshot.progress as Record<string, unknown>;
  const work = snapshot.work as Record<string, unknown>;
  const pointers = snapshot.pointers as Record<string, unknown>;
  const plan = progress.activePlan as
    | { id?: string; title?: string; status?: string; goal?: string; acceptance?: string; risks?: string[] }
    | null;
  const step = progress.currentStep as
    | { id?: string; title?: string; status?: string; acceptance?: string; files?: string[]; modulePaths?: string[] }
    | null;
  const steps = progress.steps as Record<string, number>;
  const blockers = Array.isArray(health.blockers) ? (health.blockers as string[]) : [];
  const lastTest = health.lastTest as { command?: string; status?: string } | null | undefined;
  const tasks = Array.isArray(work.openTasks) ? (work.openTasks as Array<{ title?: string }>) : [];
  const modules = (snapshot.modules as { items?: Array<{ modulePath?: string; summary?: string }> }).items ?? [];

  const header = `Snapshot v${snapshot.version} · ${snapshot.source.commit ? snapshot.source.commit.slice(0, 12) : "sem commit"}${snapshot.source.dirty ? " (sujo)" : ""} · saúde ${String(health.status ?? "unknown")} (testes ${String(health.tests ?? "unknown")})`;
  const lines: string[] = [header];
  const add = (line: string): void => {
    if (line.trim()) lines.push(line);
  };

  const focus = (snapshot.focus ?? {}) as {
    states?: Array<{ agent?: string; state?: string; activeWorkID?: string | null }>;
    suspended?: Array<{ title?: string; workID?: string }>;
    signals?: Array<{ severity?: string; kind?: string; message?: string }>;
  };
  const myFocus =
    (focus.states ?? []).find((item) => item.agent === role) ??
    (focus.states ?? []).find((item) => item.agent === "software-engineer");
  if (myFocus) {
    add(
      `Foco: ${String(myFocus.state ?? "?")}${myFocus.activeWorkID ? ` · ${String(myFocus.activeWorkID)}` : ""}${(focus.suspended ?? []).length ? ` · ${(focus.suspended ?? []).length} suspensa(s)` : ""}`,
    );
  }
  if ((focus.signals ?? []).length) {
    add(`Sinais: ${clip((focus.signals ?? []).map((item) => `${String(item.kind)}: ${String(item.message)}`).join(" | "), 180)}`);
  }
  if (role === "builder") {
    if (step) {
      add(`Etapa atual: [${String(step.status)}] ${String(step.title ?? "")}`);
      if (step.acceptance) add(`Aceite: ${clip(step.acceptance, 180)}`);
      if (step.files?.length) add(`Arquivos: ${step.files.slice(0, 5).join(", ")}`);
      if (step.modulePaths?.length) add(`Módulos: ${step.modulePaths.slice(0, 4).join(", ")}`);
    } else if (plan) {
      add(`Plano: ${String(plan.title ?? "")} (${String(plan.status ?? "")})`);
      add(`Próxima ação: ${String(progress.nextAction ?? "")}`);
    } else {
      add("Sem etapa ativa; aguardar plano do Software Engineer/Planner.");
    }
    if (lastTest?.command) add(`Último teste: ${clip(lastTest.command, 120)} (${String(lastTest.status ?? "unknown")})`);
    if (blockers.length) add(`Bloqueios: ${clip(blockers.join("; "), 180)}`);
    if (snapshot.source.dirty) add("Working tree sujo: considere reexecutar os testes antes de concluir.");
  } else if (role === "planner") {
    add(`Objetivo: ${clip(String(identity.objective ?? ""), 200)}`);
    if (plan) {
      add(`Plano: ${String(plan.title ?? "")} (${String(plan.status ?? "")}) · ${String(steps?.done ?? 0)}/${String(steps?.total ?? 0)} etapas`);
      if (plan.goal) add(`Meta: ${clip(plan.goal, 180)}`);
      if (plan.acceptance) add(`Aceite do plano: ${clip(plan.acceptance, 180)}`);
      if (plan.risks?.length) add(`Riscos: ${clip(plan.risks.join("; "), 200)}`);
    } else {
      add("Nenhum plano ativo: definir estratégia, etapas, dependências e critérios de aceite.");
    }
    if (step) add(`Etapa atual: [${String(step.status)}] ${String(step.title ?? "")}${step.acceptance ? ` · aceite: ${clip(step.acceptance, 140)}` : ""}`);
    if (blockers.length) add(`Bloqueios: ${clip(blockers.join("; "), 180)}`);
    if (modules.length) {
      add(`Módulos (${modules.length}): ${modules.slice(0, 8).map((mod) => String(mod.modulePath ?? "")).join(", ")}`);
    }
    add(`Ponteiros: arquitetura=${String(pointers.architecture ?? "—")}; plano=${String(pointers.plan ?? "—")}`);
  } else {
    add(`Objetivo: ${clip(String(identity.objective ?? ""), 200)}`);
    if (plan) {
      add(`Plano: ${String(plan.title ?? "")} (${String(plan.status ?? "")}) · ${String(steps?.done ?? 0)}/${String(steps?.total ?? 0)} concluídas`);
    } else {
      add("Plano: nenhum");
    }
    if (step) add(`Etapa atual: [${String(step.status)}] ${String(step.title ?? "")}`);
    add(`Próxima ação: ${String(progress.nextAction ?? "")}`);
    const run = progress.run as { state?: string; failedAttemptsCurrentStep?: number } | null;
    if (run?.failedAttemptsCurrentStep && run.failedAttemptsCurrentStep > 0) {
      add(`Tentativas falhas na etapa: ${run.failedAttemptsCurrentStep}/3`);
    }
    if (progress.checkpoint) add(`Checkpoint: ${clip(String(progress.checkpoint), 220)}`);
    if (blockers.length) add(`Bloqueios: ${clip(blockers.join("; "), 180)}`);
    if (tasks.length) add(`Tarefas abertas: ${clip(tasks.slice(0, 3).map((task) => String(task.title ?? "")).join("; "), 200)}`);
    add(`Ponteiros: plano=${String(pointers.plan ?? "—")}; mapa=${String(pointers.architecture ?? "—")}; notas=${String(pointers.notes ?? "notes/")}`);
  }

  const maxChars = Math.max(160, Math.round(tokensBudget * 4));
  const out: string[] = [];
  for (const line of lines) {
    const next = [...out, line].join("\n");
    if (out.length > 0 && estimateTokens(next) > tokensBudget && next.length > maxChars) break;
    if (out.length > 0 && estimateTokens(next) > tokensBudget) break;
    out.push(line);
  }
  let text = out.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  return text;
}
