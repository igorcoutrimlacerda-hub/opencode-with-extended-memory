import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "./config.ts";
import type { NoteRow, Store } from "./db.ts";
import { currentPlan, nextPlanStep } from "./core/plans.ts";
import { recordLedgerEvent } from "./ledger-events.ts";
import { estimateTokens, normalizeWs, now, sha1 } from "./util.ts";

export type AgentRole = "software-engineer" | "planner" | "builder";

const CANONICAL_FILES: Record<AgentRole, string> = {
  "software-engineer": "software-engineer.md",
  planner: "planner.md",
  builder: "builder.md",
};

const ROLE_NOTES: Record<AgentRole, string[]> = {
  "software-engineer": ["decisao", "restricao", "preferencia", "fato", "licao"],
  planner: ["decisao", "restricao", "preferencia", "fato", "licao"],
  builder: ["comando", "preferencia", "restricao", "fato"],
};

export function normalizeAgentRole(name?: string): AgentRole {
  const value = (name ?? "").trim().toLowerCase();
  if (value === "planner" || value === "plan") return "planner";
  if (value === "builder" || value === "build") return "builder";
  return "software-engineer";
}

export function canonicalAgentVersion(role: AgentRole): { role: AgentRole; version: string; file: string } {
  const file = CANONICAL_FILES[role];
  const candidates = [
    resolve(import.meta.dir ?? ".", "../..", "agents", file),
    resolve(process.cwd(), "agents", file),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      return { role, version: sha1(readFileSync(path, "utf8")).slice(0, 12), file: path };
    } catch {
      // fallback
    }
  }
  return { role, version: "unknown", file };
}

export function inferFocus(role: AgentRole, query: string, currentStepTitle = ""): string {
  const text = `${query} ${currentStepTitle}`.toLowerCase();
  if (/\b(teste|testes|testar|testing|validar|criterio de aceite)\b/.test(text)) return "testing";
  if (/\b(erro|bug|falha|corrig|debug|stack|exception)\b/.test(text)) return "debugging";
  if (/\b(revis|review|auditoria)\b/.test(text)) return "review";
  if (/\b(seguranca|security|permiss|vulnerab)\b/.test(text)) return "security";
  if (/\b(arquitet|design|planej|plano|estrutura|decompor)\b/.test(text)) return "planning";
  if (role === "planner") return "planning";
  if (role === "builder") return "implementation";
  return "orchestration";
}

export function parseAgentRoles(raw: string | null | undefined): AgentRole[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (role): role is AgentRole => role === "software-engineer" || role === "planner" || role === "builder",
    );
  } catch {
    return [];
  }
}

export function noteAppliesToRole(note: Pick<NoteRow, "type" | "agent_roles">, role: AgentRole): boolean {
  const roles = parseAgentRoles(note.agent_roles);
  if (roles.length > 0) return roles.includes(role);
  // Backward compatibility: notes created before agent_roles existed fall back to type-based routing.
  return ROLE_NOTES[role].includes(note.type);
}

export function buildSpecializationContext(store: Store, role: AgentRole, tokensBudget = 180): string {
  const ts = now();
  const promoted = store.all<NoteRow>(
    `SELECT n.* FROM notes n
       JOIN agent_specializations s ON s.note_id = n.id
      WHERE n.valid = 1 AND n.status = 'confirmada'
        AND (n.valid_until IS NULL OR n.valid_until = 0 OR n.valid_until > ?)
        AND (s.role = ? OR s.role = 'global')
      ORDER BY n.importance DESC, n.updated_at DESC LIMIT 100`,
    [ts, role],
  );
  const legacyGlobal = store
    .all<NoteRow>(
      `SELECT * FROM notes
        WHERE scope = 'global' AND valid = 1 AND status = 'confirmada'
          AND (valid_until IS NULL OR valid_until = 0 OR valid_until > ?)
        ORDER BY importance DESC, updated_at DESC LIMIT 100`,
      [ts],
    )
    .filter((note) => noteAppliesToRole(note, role));
  const seen = new Set<string>();
  const notes = [...promoted, ...legacyGlobal]
    .filter((note) => (seen.has(note.id) ? false : (seen.add(note.id), true)))
    .sort((a, b) => b.importance - a.importance || b.updated_at - a.updated_at);
  const lines: string[] = [];
  for (const note of notes) {
    lines.push(`- [${note.type}] ${normalizeWs(note.statement).slice(0, 180)}`);
    if (lines.length >= 8) break;
  }
  if (lines.length === 0) return "Sem especialização validada para este agente.";
  const maxChars = Math.max(120, tokensBudget * 4);
  let text = lines.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  return text;
}

export function buildAdaptiveContext(store: Store, projectID: string, role: AgentRole, tokensBudget = 220): string {
  const ts = now();
  const notes = store.all<NoteRow>(
    `SELECT * FROM notes
      WHERE project_id = ? AND scope = 'projeto' AND valid = 1 AND status = 'confirmada'
        AND (valid_until IS NULL OR valid_until = 0 OR valid_until > ?)
      ORDER BY importance DESC, updated_at DESC LIMIT 200`,
    [projectID, ts],
  ).filter((note) => noteAppliesToRole(note, role));
  const lines: string[] = [];
  for (const note of notes) {
    lines.push(`- [${note.type}] ${normalizeWs(note.statement).slice(0, 180)}`);
    if (lines.length >= 8) break;
  }
  if (lines.length === 0) return "Sem memória adaptativa validada relevante para este agente.";
  const maxChars = Math.max(120, tokensBudget * 4);
  let text = lines.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  return text;
}

export interface DynamicAgentState {
  agent: AgentRole;
  focus: string;
  canonicalVersion: string;
  planID: string | null;
  planTitle: string | null;
  planStatus: string | null;
  stepID: string | null;
  stepTitle: string | null;
  stepStatus: string | null;
  acceptance: string | null;
  checkpoint: string | null;
  nextReadyStep: string | null;
  blockedSteps: string[];
  modulePaths: string[];
  files: string[];
}

export interface DynamicAgentContext {
  text: string;
  focus: string;
  canonicalVersion: string;
  state: DynamicAgentState;
}

export function buildDynamicAgentContext(
  store: Store,
  projectID: string,
  role: AgentRole,
  query: string,
  tokensBudget = 180,
): DynamicAgentContext {
  const canonical = canonicalAgentVersion(role);
  const plan = currentPlan(store, projectID);
  const next = plan ? nextPlanStep(store, projectID, plan.id) : undefined;
  const currentStep = next?.currentStep ?? null;
  const focus = inferFocus(role, query, currentStep?.title ?? "");
  const lines: string[] = [`Agente: ${role} · foco: ${focus} · canônico: v${canonical.version}`];
  if (plan) {
    lines.push(`Plano: ${plan.title} (${plan.status})`);
    if (currentStep) {
      lines.push(`Etapa atual: [${currentStep.status}] ${currentStep.title}`);
      if (currentStep.acceptance) lines.push(`Aceite: ${currentStep.acceptance.slice(0, 200)}`);
      const pointers: string[] = [];
      if (currentStep.modulePaths.length) pointers.push(`módulos: ${currentStep.modulePaths.join(", ")}`);
      if (currentStep.files.length) pointers.push(`arquivos: ${currentStep.files.slice(0, 4).join(", ")}`);
      if (pointers.length) lines.push(`Ponteiros: ${pointers.join(" | ")}`);
    }
    if (plan.checkpoint) lines.push(`Checkpoint: ${plan.checkpoint.slice(0, 260)}`);
    const nextReady = next?.nextReadyStep;
    if (nextReady && nextReady.id !== currentStep?.id) lines.push(`Próxima pronta: ${nextReady.title}`);
    const blocked = next?.blockedSteps ?? [];
    if (blocked.length) lines.push(`Bloqueadas: ${blocked.map((step) => step.title).join("; ")}`);
  }
  if (role === "planner") lines.push("Foco: analisar/planejar; não editar arquivos nem memória.");
  if (role === "builder") lines.push("Foco: implementar/validar a etapa designada; devolver evidências; não escrever memória.");
  if (role === "software-engineer") lines.push("Foco: orquestrar, validar evidências, registrar checkpoint/memória.");
  let text = lines.join("\n");
  const maxChars = Math.max(160, tokensBudget * 4);
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  const nextReady = next?.nextReadyStep;
  const blocked = next?.blockedSteps ?? [];
  const state: DynamicAgentState = {
    agent: role,
    focus,
    canonicalVersion: canonical.version,
    planID: plan?.id ?? null,
    planTitle: plan?.title ?? null,
    planStatus: plan?.status ?? null,
    stepID: currentStep?.id ?? null,
    stepTitle: currentStep?.title ?? null,
    stepStatus: currentStep?.status ?? null,
    acceptance: currentStep?.acceptance ?? null,
    checkpoint: plan?.checkpoint ?? null,
    nextReadyStep: nextReady && nextReady.id !== currentStep?.id ? nextReady.title : null,
    blockedSteps: blocked.map((step) => step.title),
    modulePaths: currentStep?.modulePaths ?? [],
    files: currentStep?.files ?? [],
  };
  return { text, focus, canonicalVersion: canonical.version, state };
}

export function persistAgentContext(
  store: Store,
  input: {
    projectID: string;
    sessionID?: string;
    role: AgentRole;
    canonical: ReturnType<typeof canonicalAgentVersion>;
    specialization: string;
    adaptive: string;
    dynamic: DynamicAgentContext;
  },
): { canonicalRecorded: boolean } {
  const ts = now();
  const sessionID = input.sessionID ?? "";
  store.run(
    `INSERT INTO agent_states(project_id, session_id, role, canonical_version, specialization_text, adaptive_text, dynamic_json, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, session_id, role) DO UPDATE SET
       canonical_version = excluded.canonical_version,
       specialization_text = excluded.specialization_text,
       adaptive_text = excluded.adaptive_text,
       dynamic_json = excluded.dynamic_json,
       updated_at = excluded.updated_at`,
    [
      input.projectID,
      sessionID,
      input.role,
      input.canonical.version,
      input.specialization,
      input.adaptive,
      JSON.stringify(input.dynamic.state),
      ts,
    ],
  );
  const inserted = store.run(
    `INSERT OR IGNORE INTO agent_canonical_versions(project_id, role, version, agent_file, first_seen_at)
     VALUES(?, ?, ?, ?, ?)`,
    [input.projectID, input.role, input.canonical.version, input.canonical.file, ts],
  );
  const canonicalRecorded = inserted.changes > 0;
  if (canonicalRecorded && store.get<{ id: string }>("SELECT id FROM projects WHERE id = ?", [input.projectID])) {
    recordLedgerEvent(store, {
      projectID: input.projectID,
      sessionID: sessionID || undefined,
      kind: "agent.canonical.version",
      entityType: "agent",
      entityID: input.role,
      payload: {
        role: input.role,
        version: input.canonical.version,
        file: input.canonical.file,
      },
    });
  }
  return { canonicalRecorded };
}

export function agentContext(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string; query?: string },
): {
  agent: AgentRole;
  canonical: ReturnType<typeof canonicalAgentVersion>;
  specialization: string;
  adaptive: string;
  dynamic: DynamicAgentContext;
  specializationTokens: number;
  adaptiveTokens: number;
  dynamicTokens: number;
} {
  const role = normalizeAgentRole(input.agent);
  const canonical = canonicalAgentVersion(role);
  const specialization = buildSpecializationContext(store, role, config.agents?.specializationTokens ?? 180);
  const adaptive = buildAdaptiveContext(store, input.projectID, role, config.agents?.adaptiveTokens ?? 220);
  const dynamic = buildDynamicAgentContext(store, input.projectID, role, input.query ?? "", config.agents?.dynamicTokens ?? 180);
  persistAgentContext(store, {
    projectID: input.projectID,
    sessionID: input.sessionID,
    role,
    canonical,
    specialization,
    adaptive,
    dynamic,
  });
  return {
    agent: role,
    canonical,
    specialization,
    adaptive,
    dynamic,
    specializationTokens: estimateTokens(specialization),
    adaptiveTokens: estimateTokens(adaptive),
    dynamicTokens: estimateTokens(dynamic.text),
  };
}
