import { join } from "node:path";
import { ensureDir, expandHome, memdHome, readJson, writeJsonAtomic } from "./util.ts";

export interface Config {
  host: string;
  port: number;
  db: string;
  tokenFile: string;
  backupDir: string;
  locale: "pt" | "en";
  llm: {
    enabled: boolean;
    provider: "opencode" | "deepseek";
    providerID: string;
    modelID: string;
    serviceFile: string;
    timeoutMs: number;
    maxNotesPerTurn: number;
    maxInputChars: number;
    apiBase: string;
    apiKeyEnv: string;
    apiKeyFile: string;
    maxOutputTokens: number;
    semanticAliases: boolean;
    maxAuxTokensPerDay: number;
    maxAuxCallsPerDay: number;
    aliasMinImportance: number;
    aliasBatchSize: number;
    skipTrivialTurns: boolean;
    /** SEC-06: model-proposed global scope is blocked unless explicitly enabled. */
    allowGlobalScope: boolean;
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
    maxHypotheses: number;
    planTokens: number;
  };
  git: {
    enabled: boolean;
    repoDir: string;
    commitDelayMs: number;
    authorName: string;
    authorEmail: string;
    syncFromGit: boolean;
  };
  map: {
    enabled: boolean;
    autoRefresh: boolean;
    maxFiles: number;
    maxFileBytes: number;
    refreshDelayMs: number;
    injectTokens: number;
  };
  rag: {
    enabled: boolean;
    routing: string;
    fusion: string;
    rerank: boolean;
    maxContextTokens: number;
    maxItemsPerChannel: number;
    rrfK: number;
    indexCode: boolean;
    indexDocuments: boolean;
    indexGraph: boolean;
    chunkChars: number;
    maxChunksPerFile: number;
    adaptiveFeedback: boolean;
  };
  agents: {
    adaptiveTokens: number;
    dynamicTokens: number;
    specializationTokens: number;
    strategiesTokens: number;
  };
  snapshot: {
    enabled: boolean;
    executiveTokens: number;
    compactTokens: number;
    refreshDebounceMs: number;
    includeInInject: boolean;
    injectWhenChanged: boolean;
    reinjectAfterTurns: number;
  };
  attention: {
    enabled: boolean;
    candidateWindow: number;
    maxSuspendedPerAgent: number;
    reassessWithoutProgress: number;
    quickTasksBeforeReassess: number;
    hysteresis: number;
    agingPerCycle: number;
    explorationBudget: number;
    peripheralErrorThreshold: number;
    peripheralWindowMinutes: number;
    neural: {
      enabled: boolean;
      modelPath: string;
      shadow: boolean;
      rl: {
        enabled: boolean;
        learningRate: number;
        maxAbsWeight: number;
        maxAdjustment: number;
      };
    };
    weights: {
      importance: number;
      urgency: number;
      impact: number;
      unblock: number;
      effort: number;
      progress: number;
      confidence: number;
      wait: number;
      switchCost: number;
      learning: number;
      neural: number;
    };
  };
  privacy: {
    restricted: boolean;
    restrictedProjects: string[];
  };
  embeddings: {
    mode: "off" | "hash" | "semantic-local";
    dim: number;
    fallback: "hash" | "off";
    provider: "ollama" | "openai-compatible";
    baseURL: string;
    model: string;
    timeoutMs: number;
  };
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
    backupDir: join(home, "backups"),
    locale: "pt",
    llm: {
      enabled: true,
      provider: "opencode",
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      serviceFile: "~/.local/state/opencode/service.json",
      timeoutMs: 60_000,
      maxNotesPerTurn: 3,
      maxInputChars: 12_000,
      apiBase: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      apiKeyFile: join(home, "deepseek.key"),
      maxOutputTokens: 800,
      semanticAliases: true,
      maxAuxTokensPerDay: 200_000,
      maxAuxCallsPerDay: 400,
      aliasMinImportance: 0.45,
      aliasBatchSize: 24,
      skipTrivialTurns: true,
      allowGlobalScope: false,
    },
    sleep: { idleMinutes: 30, checkEveryMinutes: 5, maxSlotsPerRun: 200 },
    injection: {
      stableTokens: 800,
      dynamicTokens: 1400,
      preferenceTokens: 220,
      projectTokens: 420,
      taskTokens: 140,
      whiteboardTokens: 800,
      maxHypotheses: 2,
      planTokens: 180,
    },
    git: {
      enabled: true,
      repoDir: join(home, "repos"),
      commitDelayMs: 2000,
      authorName: "Memória Estendida",
      authorEmail: "memoria@local",
      syncFromGit: true,
    },
    map: {
      enabled: true,
      autoRefresh: true,
      maxFiles: 5000,
      maxFileBytes: 512_000,
      refreshDelayMs: 3000,
      injectTokens: 180,
    },
    rag: {
      enabled: true,
      routing: "deterministic",
      fusion: "rrf",
      rerank: true,
      maxContextTokens: 1400,
      maxItemsPerChannel: 4,
      rrfK: 60,
      indexCode: true,
      indexDocuments: true,
      indexGraph: true,
      chunkChars: 1200,
      maxChunksPerFile: 200,
      adaptiveFeedback: true,
    },
    agents: { adaptiveTokens: 220, dynamicTokens: 180, specializationTokens: 180, strategiesTokens: 140 },
    snapshot: {
      enabled: true,
      executiveTokens: 420,
      compactTokens: 220,
      refreshDebounceMs: 2000,
      includeInInject: true,
      injectWhenChanged: true,
      reinjectAfterTurns: 25,
    },
    attention: {
      enabled: true,
      candidateWindow: 6,
      maxSuspendedPerAgent: 3,
      reassessWithoutProgress: 2,
      quickTasksBeforeReassess: 2,
      hysteresis: 12,
      agingPerCycle: 2,
      explorationBudget: 3,
      peripheralErrorThreshold: 3,
      peripheralWindowMinutes: 15,
      neural: {
        enabled: false,
        modelPath: join(home, "models/attention-nn.json"),
        shadow: true,
        rl: {
          enabled: false,
          learningRate: 0.05,
          maxAbsWeight: 0.5,
          maxAdjustment: 0.25,
        },
      },
      weights: {
        importance: 1.0,
        urgency: 0.8,
        impact: 0.7,
        unblock: 0.8,
        effort: -0.4,
        progress: 0.6,
        confidence: 0.6,
        wait: 0.5,
        switchCost: -0.7,
        learning: 0.4,
        neural: 0.0,
      },
    },
    privacy: {
      restricted: false,
      restrictedProjects: [],
    },
    embeddings: {
      mode: "hash",
      dim: 512,
      fallback: "hash",
      provider: "ollama",
      baseURL: "http://127.0.0.1:11434",
      model: "nomic-embed-text",
      timeoutMs: 15_000,
    },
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
