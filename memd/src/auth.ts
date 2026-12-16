import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import { now } from "./util.ts";

const CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000;

export interface WriteCapability {
  token: string;
  sessionID: string;
  projectID: string;
  agent: string;
  createdAt: number;
  expiresAt: number;
}

const capabilities = new Map<string, WriteCapability>();

/** Only the exact canonical primary agent may write; unknown/alias names never gain write authority. */
export function isWriterAgent(agent?: string | null): boolean {
  return (agent ?? "") === "software-engineer";
}

export function issueWriteCapability(input: {
  sessionID?: string;
  agent?: string;
  projectID?: string;
  parentID?: string | null;
}): { ok: true; capability: string; expiresAt: number } | { ok: false; error: string } {
  if (input.parentID) return { ok: false, error: "subagente_sem_escrita" };
  if (!isWriterAgent(input.agent)) return { ok: false, error: "agente_sem_permissao_escrita" };
  const sessionID = (input.sessionID ?? "").trim();
  if (!sessionID) return { ok: false, error: "sessionID_obrigatorio" };
  const ts = now();
  for (const [token, item] of capabilities) {
    if (item.expiresAt <= ts) capabilities.delete(token);
  }
  const token = `cap_${randomBytes(24).toString("hex")}`;
  const expiresAt = ts + CAPABILITY_TTL_MS;
  capabilities.set(token, {
    token,
    sessionID,
    projectID: input.projectID ?? "",
    agent: "software-engineer",
    createdAt: ts,
    expiresAt,
  });
  return { ok: true, capability: token, expiresAt };
}

export function verifyWriteCapability(token?: string | null): WriteCapability | undefined {
  if (!token) return undefined;
  const capability = capabilities.get(token);
  if (!capability) return undefined;
  if (capability.expiresAt <= now()) {
    capabilities.delete(token);
    return undefined;
  }
  return capability;
}

export function invalidateWriteCapability(token?: string | null): void {
  if (token) capabilities.delete(token);
}

export function auditSecurity(config: Config, event: Record<string, unknown>): void {
  try {
    const file = join(dirname(config.tokenFile), "security.log");
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ts: now(), ...event })}\n`);
  } catch {
    // auditoria nunca deve derrubar a requisição
  }
}
