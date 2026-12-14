import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "./identity.ts";

export interface PluginConfig {
  enabled: boolean;
  autostart: boolean;
  url: string;
  tokenFile: string;
  memdEntry?: string;
  port: number;
  timeoutMs: number;
  startTimeoutMs: number;
  inject: boolean;
  commands: boolean;
  tools: boolean;
  telemetry: boolean;
  debug: boolean;
}

interface FileConfig {
  enabled?: boolean;
  autostart?: boolean;
  url?: string;
  tokenFile?: string;
  memdEntry?: string;
  port?: number;
  timeoutMs?: number;
  startTimeoutMs?: number;
  inject?: boolean;
  commands?: boolean;
  tools?: boolean;
  telemetry?: boolean;
  debug?: boolean;
}

export function configPath(): string {
  return expandHome(process.env.MEMORIA_CONFIG ?? "~/.config/opencode/memoria.json");
}

function readFileConfig(): FileConfig {
  const path = configPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as FileConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value !== "false" && value !== "0";
  return fallback;
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function loadPluginConfig(options: Record<string, unknown> = {}): PluginConfig {
  const file = readFileConfig();
  return {
    enabled: bool(process.env.MEMORIA_ENABLED ?? options.enabled ?? file.enabled, true),
    autostart: bool(options.autostart ?? file.autostart, true),
    url: String(process.env.MEMORIA_URL ?? options.url ?? file.url ?? "http://127.0.0.1:7099"),
    tokenFile: expandHome(String(options.tokenFile ?? file.tokenFile ?? "~/.memd/token")),
    memdEntry: String(process.env.MEMORIA_MEMD_ENTRY ?? options.memdEntry ?? file.memdEntry ?? "") || undefined,
    port: num(options.port ?? file.port, 7099),
    timeoutMs: num(options.timeoutMs ?? file.timeoutMs, 1500),
    startTimeoutMs: num(options.startTimeoutMs ?? file.startTimeoutMs, 6000),
    inject: bool(options.inject ?? file.inject, true),
    commands: bool(options.commands ?? file.commands, true),
    tools: bool(options.tools ?? file.tools, true),
    telemetry: bool(options.telemetry ?? file.telemetry, true),
    debug: bool(options.debug ?? file.debug, true),
  };
}

export function memdHome(): string {
  return expandHome(process.env.MEMD_HOME ?? "~/.memd");
}

export function serviceFile(): string {
  return join(memdHome(), "service.json");
}

export function readToken(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export function readService(): { url?: string; port?: number; pid?: number } | undefined {
  try {
    return JSON.parse(readFileSync(serviceFile(), "utf8")) as { url?: string; port?: number; pid?: number };
  } catch {
    return undefined;
  }
}
