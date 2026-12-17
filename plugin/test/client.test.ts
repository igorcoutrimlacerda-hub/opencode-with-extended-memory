import { describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemdClient, MemdError } from "../src/client.ts";

interface MockState {
  issueCount: number;
  tokens: Map<string, { sessionID: string; projectID: string }>;
  issued: Array<{ token: string; sessionID: string; projectID: string }>;
  rememberCapabilities: Array<string>;
  rejectNextScoped: boolean;
  rejectAllScoped: boolean;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

async function startMock(state: MockState): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/v1/capability/issue") {
      const body = await readBody(req);
      state.issueCount += 1;
      const token = `cap_${state.issueCount}`;
      const sessionID = String(body.sessionID ?? "");
      const projectID = String(body.projectID ?? "");
      state.tokens.set(token, { sessionID, projectID });
      state.issued.push({ token, sessionID, projectID });
      send(res, 200, { ok: true, capability: token, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/remember") {
      const body = await readBody(req);
      const capability = String(req.headers["x-memd-capability"] ?? "");
      state.rememberCapabilities.push(capability);
      const project = (body.project ?? {}) as Record<string, unknown>;
      const projectID = String(project.id ?? body.projectID ?? "");
      const sessionID = String(body.sessionID ?? "");
      const entry = state.tokens.get(capability);
      if (state.rejectAllScoped) {
        send(res, 403, { error: "capability_escopo_invalido" });
        return;
      }
      if (state.rejectNextScoped) {
        state.rejectNextScoped = false;
        state.tokens.delete(capability);
        send(res, 403, { error: "capability_escopo_invalido" });
        return;
      }
      if (!entry || entry.sessionID !== sessionID || entry.projectID !== projectID) {
        send(res, 403, { error: "capability_escopo_invalido" });
        return;
      }
      send(res, 200, { ok: true, note: { statement: body.text } });
      return;
    }
    send(res, 404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function newState(): MockState {
  return {
    issueCount: 0,
    tokens: new Map(),
    issued: [],
    rememberCapabilities: [],
    rejectNextScoped: false,
    rejectAllScoped: false,
  };
}

describe("MemdClient — cache de capability e retry em 401/403", () => {
  test("403 inicial em rota scoped reemite capability e repete a requisição uma vez", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-client-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const state = newState();
    const mock = await startMock(state);
    try {
      const client = new MemdClient(mock.baseUrl, tokenFile, 2000);
      const ok = await client.ensureWriterCapability({
        sessionID: "ses_1",
        agent: "software-engineer",
        projectID: "prj_A",
      });
      expect(ok).toBe(true);
      expect(state.issueCount).toBe(1);

      state.rejectNextScoped = true;
      const result = await client.remember({
        project: { id: "prj_A", directory: join(tmp, "a") },
        sessionID: "ses_1",
        text: "Nota após reemissão",
      });
      expect(result.ok).toBe(true);
      expect(state.issueCount).toBe(2);
      expect(state.rememberCapabilities).toEqual(["cap_1", "cap_2"]);

      // Se a segunda tentativa também falhar, o erro é claro (não silencioso).
      state.rejectAllScoped = true;
      await expect(
        client.remember({
          project: { id: "prj_A", directory: join(tmp, "a") },
          sessionID: "ses_1",
          text: "Falha na segunda tentativa",
        }),
      ).rejects.toBeInstanceOf(MemdError);
    } finally {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("cache é separado por sessionID+projectID e não reutiliza capability de outro projeto", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-client-cache-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const state = newState();
    const mock = await startMock(state);
    try {
      const client = new MemdClient(mock.baseUrl, tokenFile, 2000);
      expect(
        await client.ensureWriterCapability({
          sessionID: "ses_1",
          agent: "software-engineer",
          projectID: "prj_A",
        }),
      ).toBe(true);
      expect(
        await client.ensureWriterCapability({
          sessionID: "ses_1",
          agent: "software-engineer",
          projectID: "prj_B",
        }),
      ).toBe(true);
      expect(state.issueCount).toBe(2);
      expect(state.issued.map((item) => item.projectID)).toEqual(["prj_A", "prj_B"]);

      // Reutilização de cache no mesmo projeto não reemite.
      expect(
        await client.ensureWriterCapability({
          sessionID: "ses_1",
          agent: "software-engineer",
          projectID: "prj_A",
        }),
      ).toBe(true);
      expect(state.issueCount).toBe(2);

      await client.remember({
        project: { id: "prj_A", directory: join(tmp, "a") },
        sessionID: "ses_1",
        text: "Nota A",
      });
      await client.remember({
        project: { id: "prj_B", directory: join(tmp, "b") },
        sessionID: "ses_1",
        text: "Nota B",
      });
      expect(state.issueCount).toBe(2);
      expect(state.rememberCapabilities).toEqual(["cap_1", "cap_2"]);
    } finally {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
