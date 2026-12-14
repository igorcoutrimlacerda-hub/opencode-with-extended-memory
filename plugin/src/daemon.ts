import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MemdClient, MemdError } from "./client.ts";
import type { PluginConfig } from "./config.ts";
import { memdHome, readService } from "./config.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function defaultEntry(): string {
  // plugin/src -> plugin -> repo root (resolve symlinks installed under ~/.config/opencode/plugins)
  try {
    return resolve(realpathSync(import.meta.dir), "../../memd/src/main.ts");
  } catch {
    return resolve(import.meta.dir, "../../memd/src/main.ts");
  }
}

export class MemdManager {
  private inflight?: Promise<MemdClient | undefined>;
  private client?: MemdClient;
  private spawnLogged = false;

  constructor(readonly config: PluginConfig) {}

  current(): MemdClient | undefined {
    return this.client;
  }

  async ensure(): Promise<MemdClient | undefined> {
    if (!this.config.enabled) return undefined;
    if (this.inflight) return this.inflight;
    this.inflight = this.resolve().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async probe(client: MemdClient): Promise<boolean> {
    try {
      await client.health(500);
    } catch {
      return false;
    }
    try {
      await client.status();
      return true;
    } catch {
      return false;
    }
  }

  private async resolve(): Promise<MemdClient | undefined> {
    const urls = new Set<string>();
    urls.add(this.config.url);
    const service = readService();
    if (service?.url) urls.add(service.url);
    for (const url of urls) {
      const client = new MemdClient(url, this.config.tokenFile, this.config.timeoutMs);
      if (await this.probe(client)) {
        this.client = client;
        return client;
      }
    }

    const servicePID = service?.pid;
    if (servicePID) {
      try {
        process.kill(servicePID, 0);
        // Process exists but does not answer yet: give it a moment instead of spawning a twin.
        const started = Date.now();
        while (Date.now() - started < 3000) {
          await sleep(200);
          const url = readService()?.url ?? this.config.url;
          const client = new MemdClient(url, this.config.tokenFile, this.config.timeoutMs);
          if (await this.probe(client)) {
            this.client = client;
            return client;
          }
        }
      } catch {
        // stale pid, continue to spawn
      }
    }

    if (!this.config.autostart) return undefined;
    if (!this.spawn()) return undefined;

    const deadline = Date.now() + this.config.startTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(200);
      const url = readService()?.url ?? this.config.url;
      const client = new MemdClient(url, this.config.tokenFile, this.config.timeoutMs);
      if (await this.probe(client)) {
        this.client = client;
        return client;
      }
    }
    console.error("[memoria] memd não respondeu; a memória fica desativada nesta execução");
    return undefined;
  }

  private spawn(): boolean {
    const entry = this.config.memdEntry ?? defaultEntry();
    if (!existsSync(entry)) {
      if (!this.spawnLogged) {
        this.spawnLogged = true;
        console.error(`[memoria] memd não encontrado em ${entry}`);
      }
      return false;
    }
    try {
      const child = spawn(process.execPath, [entry, "--port", String(this.config.port)], {
        cwd: dirname(dirname(entry)),
        env: {
          ...process.env,
          BUN_BE_BUN: "1",
          MEMD_HOME: memdHome(),
        },
        detached: true,
        stdio: "ignore",
      });
      child.on("error", (error) => {
        if (!this.spawnLogged) {
          this.spawnLogged = true;
          console.error(`[memoria] falha ao iniciar memd: ${error.message}`);
        }
      });
      child.unref();
      return true;
    } catch (error) {
      if (!this.spawnLogged) {
        this.spawnLogged = true;
        console.error(`[memoria] falha ao iniciar memd: ${(error as Error).message}`);
      }
      return false;
    }
  }
}

export function isUnavailable(error: unknown): boolean {
  return error instanceof MemdError && (error.status === 0 || error.status >= 500);
}
