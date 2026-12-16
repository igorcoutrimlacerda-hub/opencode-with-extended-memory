import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { createApi } from "./http.ts";
import { reembedNotes } from "./core/embeddings.ts";
import { resetLLMStateIfChanged } from "./llm.ts";
import { Worker } from "./jobs.ts";
import { ensureDir, memdHome, now, writeJsonAtomic } from "./util.ts";
import { sleepProject } from "./guide.ts";

const VERSION = "0.3.0";

function serviceFile(): string {
  return join(memdHome(), "service.json");
}

function readService(): { pid?: number; port?: number } | undefined {
  try {
    return JSON.parse(readFileSync(serviceFile(), "utf8")) as { pid?: number; port?: number };
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv: string[]): { sleep: boolean; check: boolean; port?: number; noWorker: boolean } {
  const out = { sleep: false, check: false, noWorker: false } as { sleep: boolean; check: boolean; port?: number; noWorker: boolean };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--sleep") out.sleep = true;
    else if (arg === "--check") out.check = true;
    else if (arg === "--no-worker") out.noWorker = true;
    else if (arg === "--port") out.port = Number(argv[++i]);
    else if (arg === "--version") {
      console.log(VERSION);
      process.exit(0);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (args.port && Number.isFinite(args.port)) config.port = args.port;
  ensureDir(memdHome());

  const store = openDb(config.db);
  reembedNotes(store, config.embeddings.mode, config.embeddings.dim);
  resetLLMStateIfChanged(store, config);

  if (args.check) {
    const service = readService();
    const pending = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE state = 'pendente'")?.n ?? 0;
    console.log(
      JSON.stringify({
        version: VERSION,
        pid: process.pid,
        service,
        serviceAlive: pidAlive(service?.pid),
        db: config.db,
        pendingJobs: pending,
        lastSleep: Number(store.metaGet("last_sleep") ?? 0) || null,
      }),
    );
    store.close();
    return;
  }

  if (args.sleep) {
    const projects = store.all<{ id: string }>("SELECT id FROM projects WHERE excluded = 0");
    const results: unknown[] = [];
    for (const project of projects) results.push({ projectID: project.id, ...sleepProject(store, config, project.id) });
    console.log(JSON.stringify({ ok: true, results }));
    store.close();
    return;
  }

  const existing = readService();
  if (existing?.pid && existing.pid !== process.pid && pidAlive(existing.pid)) {
    console.error(`memd já está rodando (pid ${existing.pid}, porta ${existing.port})`);
    store.close();
    process.exit(3);
  }
  if (existsSync(serviceFile()) && !pidAlive(readService()?.pid)) rmSync(serviceFile(), { force: true });

  store.run("UPDATE jobs SET state = 'pendente', run_after = ?, updated_at = ? WHERE state = 'rodando'", [now(), now()]);

  const worker = args.noWorker ? undefined : new Worker(store, config);
  worker?.start();
  const server = createApi({ store, config, worker });

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(`EADDRINUSE ${config.host}:${config.port}`);
      process.exit(3);
    }
    console.error(error);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    writeJsonAtomic(serviceFile(), {
      url: `http://${config.host}:${config.port}`,
      host: config.host,
      port: config.port,
      pid: process.pid,
      version: VERSION,
      startedAt: now(),
      db: config.db,
    });
    console.log(JSON.stringify({ ok: true, url: `http://${config.host}:${config.port}`, pid: process.pid }));
  });

  const shutdown = () => {
    worker?.stop();
    server.close(() => {
      const current = readService();
      if (current?.pid === process.pid) rmSync(serviceFile(), { force: true });
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
