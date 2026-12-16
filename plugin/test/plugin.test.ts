import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.ts";
import { projectFor } from "../src/identity.ts";

type Any = Record<string, any>;

interface FakeCtx {
  ctx: Any;
  hooks: Map<string, Any>;
  tools: Map<string, Any>;
  commands: Map<string, Any>;
  synthetic: Array<{ sessionID: string; text: string }>;
  stored: Any[];
  session: Any;
}

function makeCtx(options: Record<string, unknown>, session: Any): FakeCtx {
  const hooks = new Map<string, Any>();
  const tools = new Map<string, Any>();
  const commands = new Map<string, Any>();
  const synthetic: Array<{ sessionID: string; text: string }> = [];
  const stored: Any[] = [];

  const registration = { dispose: async () => undefined };

  const toolEditor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: () => undefined,
    add: (tool: Any) => {
      tools.set(tool.name, tool);
    },
    update: () => undefined,
    remove: (id: string) => {
      tools.delete(id);
    },
  };

  const commandEditor = {
    add: (definition: Any) => {
      commands.set(definition.name, definition);
    },
    list: () => [...commands.values()],
  };

  const ctx: Any = {
    app: { name: "test", version: "0.0.0", channel: "test" },
    location: { directory: session.location.directory },
    options,
    session: {
      get: async () => session,
      hook: async (name: string, callback: Any) => {
        hooks.set(name, callback);
        return registration;
      },
      context: async () => stored,
      synthetic: async (input: { sessionID: string; text: string }) => {
        synthetic.push({ sessionID: String(input.sessionID), text: String(input.text) });
      },
    },
    event: {
      subscribe: async function* (opts?: { signal?: AbortSignal }) {
        while (!opts?.signal?.aborted) {
          await new Promise((done) => setTimeout(done, 25));
          yield* [];
        }
      },
    },
    tool: {
      transform: async (callback: (editor: Any) => void) => {
        callback(toolEditor);
        return registration;
      },
      hook: async (name: string, callback: Any) => {
        hooks.set(`tool.${name}`, callback);
        return registration;
      },
    },
    command: {
      transform: async (callback: (editor: Any) => void) => {
        callback(commandEditor);
        return registration;
      },
    },
  };

  return { ctx, hooks, tools, commands, synthetic, stored, session };
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 8000, stepMs = 120): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(stepMs);
  }
  return undefined;
}

describe("plugin memoria-estendida", () => {
  const home = mkdtempSync(join(tmpdir(), "memoria-plugin-"));
  const projectDir = join(home, "projeto");
  const port = 7800 + Math.floor(Math.random() * 100);
  const tokenFile = join(home, "token");
  const session = { id: "ses_plugin_test", title: "teste", agent: "software-engineer", location: { directory: projectDir } };
  let fake: FakeCtx;
  let cleanup: (() => Promise<void> | void) | undefined;
  let base: string;

  const api = async (path: string, body?: unknown): Promise<Any> => {
    const token = readFileSync(tokenFile, "utf8").trim();
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} -> ${response.status}`);
    return (await response.json()) as Any;
  };

  const notes = async (): Promise<Any[]> => {
    const result = await api(`/v1/notes?projectID=${encodeURIComponent(projectId())}`);
    return (result.notes ?? []) as Any[];
  };

  const projectId = (): string => projectFor(projectDir).id;

  beforeAll(async () => {
    mkdirSync(projectDir, { recursive: true });
    process.env.MEMD_HOME = home;
    process.env.MEMORIA_CONFIG = join(home, "memoria.json");
    process.env.MEMORIA_ENABLED = "true";
    fake = makeCtx(
      {
        enabled: true,
        autostart: true,
        url: `http://127.0.0.1:${port}`,
        port,
        tokenFile,
        memdEntry: join(import.meta.dir, "..", "..", "memd", "src", "main.ts"),
        telemetry: false,
        commands: true,
        tools: true,
        timeoutMs: 4000,
        startTimeoutMs: 15_000,
      },
      session,
    );
    cleanup = (await plugin.setup(fake.ctx as never)) as never;
    base = `http://127.0.0.1:${port}`;
    const bootstrap = fake.hooks.get("context") as (event: Any) => Promise<void>;
    await bootstrap({
      sessionID: session.id,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "inicialização de teste" }] }],
    } as never);
    const ready = await waitFor(async () => {
      try {
        await api("/healthz");
        return true;
      } catch {
        return undefined;
      }
    }, 20_000, 200);
    expect(ready).toBe(true);
  }, 40_000);

  afterAll(async () => {
    try {
      const service = JSON.parse(readFileSync(join(home, "service.json"), "utf8")) as { pid?: number };
      if (service.pid) {
        try {
          process.kill(service.pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    } catch {
      // no service file
    }
    await cleanup?.();
    rmSync(home, { recursive: true, force: true });
  });

  test("registra hooks, ferramentas e comandos", () => {
    expect(fake.hooks.has("context")).toBe(true);
    expect(fake.hooks.has("experimental.idle")).toBe(true);
    expect(fake.hooks.has("compaction")).toBe(true);
    expect(fake.hooks.has("tool.execute.after")).toBe(true);
    expect([...fake.tools.keys()].sort()).toEqual([
      "memory_board",
      "memory_focus",
      "memory_forget",
      "memory_map",
      "memory_metacognition",
      "memory_plan",
      "memory_remember",
      "memory_search",
      "memory_snapshot",
      "memory_specialization",
      "memory_status",
      "memory_strategy",
      "memory_task",
    ]);
    expect(fake.commands.has("memoria")).toBe(true);
    expect(fake.commands.has("mem")).toBe(true);
  });

  test("injeta bloco estável e congela por sessão", async () => {
    const first = {
      system: [] as Any[],
      messages: [{ role: "user", content: [{ type: "text", text: "Sempre use bun test; prefiro TypeScript." }] }],
    };
    const hook = fake.hooks.get("context") as (event: Any) => Promise<void>;
    const started = performance.now();
    await hook({ sessionID: session.id, ...first } as never);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(first.system.length).toBe(1);
    expect(first.system[0]?.text).toContain("Memória do projeto");
    expect(first.system[0]?.metadata?.hash).toBeTruthy();

    const second = {
      system: [] as Any[],
      messages: [{ role: "user", content: [{ type: "text", text: "outra pergunta qualquer" }] }],
    };
    await hook({ sessionID: session.id, ...second } as never);
    expect(second.system.length).toBe(1);
    expect(second.system[0]?.text).toBe(first.system[0]?.text);
  }, 20_000);

  test("consolida o turno no idle e produz notas duráveis", async () => {
    await (fake.hooks.get("context") as (event: Any) => Promise<void>)({
      sessionID: session.id,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Sempre use bun test; prefiro TypeScript." }] }],
    } as never);
    fake.stored.push(
      { type: "user", text: "Sempre use bun test; prefiro TypeScript.", time: { created: Date.now() - 1000 } },
      {
        type: "assistant",
        time: { created: Date.now() },
        content: [
          { type: "text", text: "Combinado." },
          {
            type: "tool",
            name: "bash",
            state: { status: "error", input: { command: "npm test" }, error: { message: "npm proibido" } },
          },
        ],
      },
    );
    await (fake.hooks.get("experimental.idle") as (event: Any) => Promise<void>)({
      sessionID: session.id,
      background: [],
    } as never);
    const found = await waitFor(async () => {
      try {
        const list = await notes();
        return list.length > 0 ? list : undefined;
      } catch {
        return undefined;
      }
    });
    expect(found).toBeTruthy();
    expect(found?.some((note) => /bun test|TypeScript/i.test(String(note.statement)))).toBe(true);
  }, 25_000);

  test("comando /memoria lembrar grava nota via synthetic", async () => {
    const command = fake.commands.get("memoria");
    expect(command).toBeTruthy();
    await command!.execute({
      sessionID: session.id,
      prompt: { text: "/memoria lembrar Sempre rode bun test antes de commitar" },
      delivery: {},
    });
    const output = fake.synthetic.at(-1)?.text ?? "";
    expect(output).toContain("Nota registrada");
    expect(output).toContain("bun test");
  }, 20_000);

  test("ferramentas funcionam com o daemon real", async () => {
    const context = { sessionID: session.id, agent: "software-engineer", messageID: "msg", id: "call" };
    const remember = fake.tools.get("memory_remember")!;
    const saved = await remember.execute({ text: "Nunca comite node_modules nem .memd" }, context);
    expect(String(saved.content)).toContain("Nota registrada");
    const denied = await remember.execute(
      { text: "Tentativa de escrita por subagente" },
      { ...context, agent: "builder" },
    );
    expect(String(denied.content)).toContain("Software Engineer");
    expect(String(denied.content)).not.toContain("Nota registrada");

    const search = fake.tools.get("memory_search")!;
    const found = await search.execute({ query: "node_modules" }, context);
    expect(String(found.content)).toContain("node_modules");

    const forget = fake.tools.get("memory_forget")!;
    const preview = await forget.execute({ query: "node_modules" }, context);
    expect(String(preview.content)).toContain("Candidatos");

    const task = fake.tools.get("memory_task")!;
    const created = await task.execute({ action: "add", title: "Cobrir plugin com testes", next_steps: "bun test" }, context);
    expect(String(created.content)).toContain("Tarefa criada");
    const listed = await task.execute({ action: "list" }, context);
    expect(String(listed.content)).toContain("Cobrir plugin com testes");

    const board = fake.tools.get("memory_board")!;
    await board.execute({ action: "write", content: "foco: validar injeção" }, context);
    const read = await board.execute({ action: "read" }, context);
    expect(String(read.content)).toContain("foco: validar injeção");

    const status = fake.tools.get("memory_status")!;
    const info = await status.execute({ verbose: true }, context);
    expect(String(info.content)).toContain("Notas:");

    const plan = fake.tools.get("memory_plan")!;
    const createdPlan = await plan.execute(
      {
        action: "create",
        title: "Plano de teste do plugin",
        goal: "Validar memory_plan via daemon",
        acceptance: "plano criado e listado",
        steps: [{ title: "Primeira etapa", acceptance: "ok" }, { title: "Segunda etapa" }],
      },
      context,
    );
    expect(String(createdPlan.content)).toContain("Plano criado");
    const listedPlans = await plan.execute({ action: "list" }, context);
    expect(String(listedPlans.content)).toContain("Plano de teste do plugin");

    const map = fake.tools.get("memory_map")!;
    const refreshed = await map.execute({ action: "refresh" }, context);
    expect(String(refreshed.content)).toContain("Mapa atualizado");
    const mapInfo = await map.execute({ action: "get" }, context);
    expect(String(mapInfo.content)).toContain("Mapa do projeto");
  }, 25_000);
});
