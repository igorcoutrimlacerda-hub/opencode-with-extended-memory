import { join } from "node:path";
import { ensureDir, expandHome, memdHome, readJson, writeJsonAtomic } from "./util.ts";

export interface Config {
  host: string;
  port: number;
  db: string;
  tokenFile: string;
  locale: "pt" | "en";
  llm: {
    enabled: boolean;
    providerID: string;
    modelID: string;
    serviceFile: string;
    timeoutMs: number;
    maxNotesPerTurn: number;
    maxInputChars: number;
  };
  sleep: {
    idleMinutes: number;
    checkEveryMinutes: number;
    maxSlotsPerRun: number;
  };
  injection: {
    stableTokens: number;
    dynamicTokens: number;
    preferenceTokens: number;
    projectTokens: number;
    taskTokens: number;
    whiteboardTokens: number;
  };
  embeddings: { mode: "off" | "hash"; dim: number };
  reflection: { enabled: boolean };
  guide: { mode: "off" | "file" | "instructions" };
  triggers: { repeatError: number; editsWithoutTest: number };
  exclude: string[];
}

export function defaultConfig(): Config {
  const home = memdHome();
  return {
    host: "127.0.0.1",
    port: 7099,
    db: join(home, "memoria.db"),
    tokenFile: join(home, "token"),
    locale: "pt",
    llm: {
      enabled: true,
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      serviceFile: "~/.local/state/opencode/service.json",
      timeoutMs: 60_000,
      maxNotesPerTurn: 3,
      maxInputChars: 48_000,
    },
    sleep: { idleMinutes: 30, checkEveryMinutes: 5, maxSlotsPerRun: 200 },
    injection: {
      stableTokens: 1100,
      dynamicTokens: 2000,
      preferenceTokens: 300,
      projectTokens: 600,
      taskTokens: 200,
      whiteboardTokens: 1500,
    },
    embeddings: { mode: "hash", dim: 512 },
    reflection: { enabled: false },
    guide: { mode: "off" },
    triggers: { repeatError: 2, editsWithoutTest: 3 },
    exclude: [],
  };
}

export function configPath(): string {
  return expandHome(process.env.MEMD_CONFIG ?? join(memdHome(), "config.json"));
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function merge<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (!patch || typeof patch !== "object") return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) continue;
    const current = out[key];
    if (value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)) {
      out[key] = merge(current, value as DeepPartial<unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export function loadConfig(): Config {
  const path = configPath();
  const existing = readJson<DeepPartial<Config>>(path);
  const config = merge(defaultConfig(), existing);
  if (!existing) {
    ensureDir(expandHome("~/.memd"));
    writeJsonAtomic(path, config);
  }
  return config;
}
