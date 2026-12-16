import type { NoteRow, Store } from "../db.ts";
import { type AgentRole, noteAppliesToRole, normalizeAgentRole, parseAgentRoles } from "../agents.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { invalidateStable } from "./projects.ts";
import { sensitiveContentReason } from "./confidentiality.ts";
import { normalizeWs, now, randomId } from "../util.ts";

export interface SpecializationRow {
  id: string;
  project_id: string;
  note_id: string;
  role: string;
  scope: string;
  reason: string;
  origin_project_ids: string;
  promoted_at: number;
  updated_at: number;
}

export interface SpecializationView {
  id: string;
  noteID: string;
  projectID: string;
  role: string;
  scope: string;
  reason: string;
  originProjectIDs: string[];
  promotedAt: number;
  updatedAt: number;
  statement: string;
  type: string;
  status: string;
  roles: string[];
}

const ALL_ROLES: AgentRole[] = ["software-engineer", "planner", "builder"];

function parseStrictRole(raw: string | undefined): AgentRole | "global" | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return undefined;
  if (value === "global") return "global";
  if (value === "planner" || value === "plan") return "planner";
  if (value === "builder" || value === "build") return "builder";
  if (value === "software-engineer") return "software-engineer";
  return undefined;
}

export function suggestedRolesForNote(note: Pick<NoteRow, "type" | "agent_roles">): AgentRole[] {
  const explicit = parseAgentRoles(note.agent_roles);
  if (explicit.length > 0) return explicit;
  if (note.type === "comando") return ["builder"];
  if (note.type === "decisao" || note.type === "licao") return ["software-engineer", "planner"];
  return [];
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function listSpecializations(
  store: Store,
  options: { role?: AgentRole | "global"; noteID?: string } = {},
): SpecializationView[] {
  const rows = store.all<SpecializationRow & Pick<NoteRow, "statement" | "type" | "status" | "agent_roles" | "project_id">>(
    `SELECT s.*, n.statement AS statement, n.type AS type, n.status AS status,
            n.agent_roles AS agent_roles, n.project_id AS project_id
       FROM agent_specializations s JOIN notes n ON n.id = s.note_id
      WHERE n.valid = 1 ${options.role ? "AND s.role = ?" : ""} ${options.noteID ? "AND s.note_id = ?" : ""}
      ORDER BY s.promoted_at DESC, n.importance DESC LIMIT 200`,
    [...(options.role ? [options.role] : []), ...(options.noteID ? [options.noteID] : [])],
  );
  return rows.map((row) => ({
    id: row.id,
    noteID: row.note_id,
    projectID: row.project_id,
    role: row.role,
    scope: row.scope,
    reason: row.reason,
    originProjectIDs: parseStringArray(row.origin_project_ids),
    promotedAt: row.promoted_at,
    updatedAt: row.updated_at,
    statement: row.statement,
    type: row.type,
    status: row.status,
    roles: parseAgentRoles(row.agent_roles),
  }));
}

export function promoteSpecialization(
  store: Store,
  input: { projectID: string; noteID: string; role?: string; scope?: string; reason?: string; confirm?: boolean },
): { ok: true; note: NoteRow; specializations: SpecializationView[] } | { ok: false; error: string } {
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [input.noteID]);
  if (!note) return { ok: false, error: "nota_inexistente" };
  const sensitive = sensitiveContentReason([note.statement, note.evidence, note.conditions].filter(Boolean).join("\n"));
  if (sensitive) {
    recordLedgerEvent(store, {
      projectID: note.project_id,
      kind: "note.specialization.blocked",
      entityType: "note",
      entityID: note.id,
      payload: { noteID: note.id, reason: "conteudo_sensivel", pattern: sensitive },
    });
    return { ok: false, error: "conteudo_sensivel_na_especializacao" };
  }
  if (note.status !== "confirmada" && input.confirm !== true) return { ok: false, error: "nota_nao_confirmada" };

  const requestedRole = parseStrictRole(input.role);
  if (input.role && !requestedRole) return { ok: false, error: "role_invalido" };
  const targetScope = input.scope === "global" ? "global" : "agente";
  if (targetScope === "global" && requestedRole && requestedRole !== "global") {
    return { ok: false, error: "global_nao_aceita_role_especifico" };
  }
  if (targetScope === "agente" && requestedRole === "global") return { ok: false, error: "global_exige_scope_global" };

  const existing = store.all<SpecializationRow>("SELECT * FROM agent_specializations WHERE note_id = ?", [note.id]);
  const origins = new Set<string>([note.project_id, input.projectID, ...existing.flatMap((row) => parseStringArray(row.origin_project_ids))].filter(Boolean));
  const peers = store.all<{ project_id: string }>(
    "SELECT DISTINCT project_id FROM notes WHERE valid = 1 AND status = 'confirmada' AND lower(trim(statement)) = lower(trim(?))",
    [note.statement],
  );
  for (const peer of peers) origins.add(peer.project_id);
  const originList = [...origins];

  if (targetScope === "global" && originList.length < 2 && input.confirm !== true) {
    return { ok: false, error: "global_exige_confirmacao_ou_dois_projetos" };
  }

  const roles: Array<AgentRole | "global"> =
    targetScope === "global"
      ? ["global"]
      : requestedRole && requestedRole !== "global"
        ? [requestedRole]
        : (() => {
            const suggested = suggestedRolesForNote(note);
            return suggested.length > 0 ? suggested : ALL_ROLES;
          })();

  const ts = now();
  const reason = normalizeWs(input.reason ?? "").slice(0, 300);
  store.tx(() => {
    if (targetScope === "global") {
      store.run("DELETE FROM agent_specializations WHERE note_id = ?", [note.id]);
    }
    for (const role of roles) {
      const current = store.get<SpecializationRow>("SELECT * FROM agent_specializations WHERE note_id = ? AND role = ?", [
        note.id,
        role,
      ]);
      if (current) {
        store.run(
          `UPDATE agent_specializations
              SET scope = ?, reason = ?, origin_project_ids = ?, updated_at = ?
            WHERE id = ?`,
          [targetScope, reason, JSON.stringify(originList), ts, current.id],
        );
      } else {
        store.run(
          `INSERT INTO agent_specializations(id, project_id, note_id, role, scope, reason, origin_project_ids, promoted_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [randomId("spec"), input.projectID || note.project_id, note.id, role, targetScope, reason, JSON.stringify(originList), ts, ts],
        );
      }
    }
  });

  recordLedgerEvent(store, {
    projectID: note.project_id,
    kind: "note.specialization.promoted",
    entityType: "note",
    entityID: note.id,
    payload: {
      noteID: note.id,
      roles,
      scope: targetScope,
      reason,
      originProjectIDs: originList,
      statement: note.statement,
    },
  });
  invalidateStable(store, note.project_id);
  if (input.projectID && input.projectID !== note.project_id) invalidateStable(store, input.projectID);
  return { ok: true, note, specializations: listSpecializations(store, { noteID: note.id }) };
}

export function demoteSpecialization(
  store: Store,
  input: { projectID: string; noteID: string; role?: string; reason?: string },
): { ok: true; removed: number } | { ok: false; error: string } {
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [input.noteID]);
  if (!note) return { ok: false, error: "nota_inexistente" };
  const requestedRole = parseStrictRole(input.role);
  if (input.role && !requestedRole) return { ok: false, error: "role_invalido" };
  const before = store.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM agent_specializations WHERE note_id = ? ${requestedRole ? "AND role = ?" : ""}`,
    requestedRole ? [note.id, requestedRole] : [note.id],
  )?.n ?? 0;
  if (before === 0) return { ok: false, error: "especializacao_inexistente" };
  if (requestedRole) {
    store.run("DELETE FROM agent_specializations WHERE note_id = ? AND role = ?", [note.id, requestedRole]);
  } else {
    store.run("DELETE FROM agent_specializations WHERE note_id = ?", [note.id]);
  }
  recordLedgerEvent(store, {
    projectID: note.project_id,
    kind: "note.specialization.demoted",
    entityType: "note",
    entityID: note.id,
    payload: {
      noteID: note.id,
      role: requestedRole ?? "all",
      reason: normalizeWs(input.reason ?? "").slice(0, 300),
    },
  });
  invalidateStable(store, note.project_id);
  if (input.projectID && input.projectID !== note.project_id) invalidateStable(store, input.projectID);
  return { ok: true, removed: before };
}

export interface SpecializationCandidate {
  note: NoteRow;
  suggestedRoles: AgentRole[];
  eligible: boolean;
}

export function specializationCandidates(
  store: Store,
  input: { projectID: string; role?: string; limit?: number; eligibleOnly?: boolean },
): { candidates: SpecializationCandidate[] } | { error: string } {
  const requestedRole = parseStrictRole(input.role);
  if (input.role && (!requestedRole || requestedRole === "global")) return { error: "role_invalido" };
  const role = requestedRole as AgentRole | undefined;
  const ts = now();
  const notes = store.all<NoteRow>(
    `SELECT * FROM notes
      WHERE project_id = ? AND scope = 'projeto' AND valid = 1 AND status = 'confirmada'
        AND (valid_until IS NULL OR valid_until = 0 OR valid_until > ?)
      ORDER BY (confirmations > 0) DESC, importance DESC, confirmations DESC, times_seen DESC, updated_at DESC
      LIMIT 200`,
    [input.projectID, ts],
  );
  const existing = new Set(
    store
      .all<{ note_id: string; role: string }>("SELECT note_id, role FROM agent_specializations")
      .map((row) => `${row.note_id}|${row.role}`),
  );
  const candidates: SpecializationCandidate[] = [];
  for (const note of notes) {
    if (sensitiveContentReason([note.statement, note.evidence, note.conditions].filter(Boolean).join("\n"))) continue;
    const suggestedRoles = role ? [role] : suggestedRolesForNote(note);
    const roles = suggestedRoles.length > 0 ? suggestedRoles : ALL_ROLES;
    if (role && !noteAppliesToRole(note, role) && parseAgentRoles(note.agent_roles).length > 0) continue;
    const already = existing.has(`${note.id}|global`) || roles.every((item) => existing.has(`${note.id}|${item}`));
    if (already) continue;
    const eligible = note.confirmations >= 1 || note.times_seen >= 2;
    if (input.eligibleOnly && !eligible) continue;
    candidates.push({ note, suggestedRoles: roles, eligible });
    if (candidates.length >= (input.limit ?? 30)) break;
  }
  return { candidates };
}

export function scanSpecializations(store: Store, projectID: string): { candidates: number; eligible: number; recorded: boolean } {
  const result = specializationCandidates(store, { projectID, limit: 100 });
  const list = "error" in result ? [] : result.candidates;
  const eligible = list.filter((item) => item.eligible);
  if (eligible.length === 0) return { candidates: list.length, eligible: 0, recorded: false };
  recordLedgerEvent(store, {
    projectID,
    kind: "agent.specialization.candidates",
    entityType: "project",
    entityID: projectID,
    payload: {
      eligible: eligible.length,
      noteIDs: eligible.slice(0, 20).map((item) => item.note.id),
      roles: [...new Set(eligible.flatMap((item) => item.suggestedRoles))],
    },
  });
  return { candidates: list.length, eligible: eligible.length, recorded: true };
}

export function maybeEnqueueSpecializationScan(store: Store, projectID: string, delayMs = 1500): void {
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'specialization_scan' AND project_id = ? AND state IN ('pendente','rodando') LIMIT 1",
    [projectID],
  );
  if (pending) return;
  store.enqueue({ kind: "specialization_scan", projectID, payload: {}, runAfter: now() + Math.max(0, delayMs) });
}
