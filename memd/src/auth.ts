import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { now } from "./util.ts";

const CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000;

export type Permission =
  | "memory:write"
  | "evidence:append"
  | "backup:create"
  | "ledger:admin"
  | "notes:purge";

export const ALL_WRITE_PERMISSIONS: readonly Permission[] = [
  "memory:write",
  "evidence:append",
  "backup:create",
  "ledger:admin",
  "notes:purge",
];

export interface WriteCapability {
  token: string;
  sessionID: string;
  projectID: string;
  agent: string;
  permissions: Permission[];
  createdAt: number;
  expiresAt: number;
}

export interface VerifyWriteCapabilityOptions {
  projectID?: string;
  sessionID?: string;
  permission?: Permission;
  /** Quando presente, capabilities persistidas no SQLite são consultadas (fallback em memória). */
  store?: Store;
}

interface CapabilityRow {
  token_hash: string;
  session_id: string;
  project_id: string;
  agent: string;
  permissions_json: string;
  created_at: number;
  expires_at: number;
}

const capabilities = new Map<string, WriteCapability>();

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function parsePermissions(raw: string): Permission[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Permission =>
      typeof item === "string" && (ALL_WRITE_PERMISSIONS as readonly string[]).includes(item),
    );
  } catch {
    return [];
  }
}

/** Only the exact canonical primary agent may write; unknown/alias names never gain write authority. */
export function isWriterAgent(agent?: string | null): boolean {
  return (agent ?? "") === "software-engineer";
}

export function issueWriteCapability(input: {
  sessionID?: string;
  agent?: string;
  projectID?: string;
  parentID?: string | null;
  store?: Store;
}): { ok: true; capability: string; expiresAt: number } | { ok: false; error: string } {
  if (input.parentID) return { ok: false, error: "subagente_sem_escrita" };
  if (!isWriterAgent(input.agent)) return { ok: false, error: "agente_sem_permissao_escrita" };
  const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : "";
  if (!sessionID) return { ok: false, error: "sessionID_obrigatorio" };
  const projectID = typeof input.projectID === "string" ? input.projectID.trim() : "";
  if (!projectID) return { ok: false, error: "projectID_obrigatorio" };
  if (input.store) {
    const existing = input.store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", [sessionID]);
    if (existing && existing.project_id !== projectID) {
      return { ok: false, error: "session_projeto_divergente" };
    }
  }
  const ts = now();
  const expiresAt = ts + CAPABILITY_TTL_MS;
  const token = `cap_${randomBytes(24).toString("hex")}`;
  const capability: WriteCapability = {
    token,
    sessionID,
    projectID,
    agent: "software-engineer",
    permissions: [...ALL_WRITE_PERMISSIONS],
    createdAt: ts,
    expiresAt,
  };
  if (input.store) {
    input.store.run("DELETE FROM capabilities WHERE expires_at <= ?", [ts]);
    input.store.run(
      `INSERT INTO capabilities(token_hash, session_id, project_id, agent, permissions_json, created_at, expires_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
      [
        hashToken(token),
        capability.sessionID,
        capability.projectID,
        capability.agent,
        JSON.stringify(capability.permissions),
        capability.createdAt,
        capability.expiresAt,
      ],
    );
    return { ok: true, capability: token, expiresAt };
  }
  for (const [storedToken, item] of capabilities) {
    if (item.expiresAt <= ts) capabilities.delete(storedToken);
  }
  capabilities.set(token, capability);
  return { ok: true, capability: token, expiresAt };
}

function verifyCapabilityObject(capability: WriteCapability, opts?: VerifyWriteCapabilityOptions): WriteCapability | undefined {
  if (opts?.permission && !capability.permissions.includes(opts.permission)) return undefined;
  if (opts?.projectID !== undefined && capability.projectID !== opts.projectID) return undefined;
  if (opts?.sessionID !== undefined && capability.sessionID !== opts.sessionID) return undefined;
  return capability;
}

export function verifyWriteCapability(
  token?: string | null,
  opts?: VerifyWriteCapabilityOptions,
): WriteCapability | undefined {
  if (!token) return undefined;
  const store = opts?.store;
  if (store) {
    const hash = hashToken(token);
    const row = store.get<CapabilityRow>("SELECT * FROM capabilities WHERE token_hash = ?", [hash]);
    if (row) {
      if (row.expires_at <= now()) {
        store.run("DELETE FROM capabilities WHERE token_hash = ?", [hash]);
        return undefined;
      }
      const capability: WriteCapability = {
        token,
        sessionID: row.session_id,
        projectID: row.project_id,
        agent: row.agent,
        permissions: parsePermissions(row.permissions_json),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      };
      return verifyCapabilityObject(capability, opts);
    }
    // fallback para capabilities emitidas sem store (testes/chamadas diretas)
  }
  const capability = capabilities.get(token);
  if (!capability) return undefined;
  if (capability.expiresAt <= now()) {
    capabilities.delete(token);
    return undefined;
  }
  return verifyCapabilityObject(capability, opts);
}

export function invalidateWriteCapability(token?: string | null, store?: Store): void {
  if (!token) return;
  capabilities.delete(token);
  if (store) {
    try {
      store.run("DELETE FROM capabilities WHERE token_hash = ?", [hashToken(token)]);
    } catch {
      // store fechado/indisponível não deve derrubar o encerramento
    }
  }
}

export function auditSecurity(config: Config, event: Record<string, unknown>): void {
  try {
    const file = join(dirname(config.tokenFile), "security.log");
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ts: now(), ...event })}\n`, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // chmod best-effort
    }
  } catch {
    // auditoria nunca deve derrubar a requisição
  }
}
