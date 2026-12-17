import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { invalidateWriteCapability } from "../src/auth.ts";

describe("v0.4.0 COR-02/SEC-09 — capabilities persistentes e hardening", () => {
  test("capability sobrevive a reinício do daemon e expirada/invalidada é rejeitada", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-cap-restart-"));
    const dbPath = join(tmp, "memoria.db");
    const config = defaultConfig();
    config.db = dbPath;
    config.tokenFile = join(tmp, "token");
    config.embeddings = { ...config.embeddings, mode: "off" };
    const project = { id: "prj_restart", directory: join(tmp, "projeto") };

    const listen = async (server: ReturnType<typeof createApi>): Promise<string> => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      return `http://127.0.0.1:${port}`;
    };
    const post = (base: string, path: string, body: unknown, extra: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${readFileSync(config.tokenFile, "utf8").trim()}`,
          ...extra,
        },
        body: JSON.stringify(body),
      });

    let store1: Store | undefined;
    let server1: ReturnType<typeof createApi> | undefined;
    let store2: Store | undefined;
    let server2: ReturnType<typeof createApi> | undefined;
    try {
      // Primeira "execução" do daemon: emite capability persistida no SQLite.
      store1 = new Store(dbPath);
      server1 = createApi({ store: store1, config });
      const base1 = await listen(server1);
      const issued = await post(base1, "/v1/capability/issue", {
        sessionID: "ses_restart",
        agent: "software-engineer",
        projectID: project.id,
      });
      expect(issued.status).toBe(200);
      const { capability } = (await issued.json()) as { capability: string };
      expect(capability).toContain("cap_");

      // Token não é armazenado em claro.
      const rows = store1.all<{ token_hash: string }>("SELECT token_hash FROM capabilities");
      expect(rows.length).toBe(1);
      expect(rows[0]?.token_hash).toBe(createHash("sha256").update(capability).digest("hex"));
      expect(rows[0]?.token_hash).not.toContain(capability);

      // Arquivo do DB (e sidecar WAL) com permissão 0600.
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      const walPath = `${dbPath}-wal`;
      try {
        expect(statSync(walPath).mode & 0o777).toBe(0o600);
      } catch {
        // WAL pode não existir se já houve checkpoint
      }

      await new Promise<void>((resolve) => server1!.close(() => resolve()));
      store1.close();
      server1 = undefined;
      store1 = undefined;

      // Segunda "execução": nova Store no mesmo arquivo + nova API.
      store2 = new Store(dbPath);
      server2 = createApi({ store: store2, config });
      const base2 = await listen(server2);

      const allowed = await post(
        base2,
        "/v1/remember",
        { project, sessionID: "ses_restart", text: "Nota após reinício com capability persistida" },
        { "x-memd-capability": capability },
      );
      expect(allowed.status).toBe(200);

      // Capability expirada é rejeitada.
      const issuedExp = await post(base2, "/v1/capability/issue", {
        sessionID: "ses_restart_exp",
        agent: "software-engineer",
        projectID: project.id,
      });
      expect(issuedExp.status).toBe(200);
      const { capability: expiredCap } = (await issuedExp.json()) as { capability: string };
      store2.run("UPDATE capabilities SET expires_at = 0 WHERE session_id = ?", ["ses_restart_exp"]);
      const expired = await post(
        base2,
        "/v1/remember",
        { project, sessionID: "ses_restart_exp", text: "Nota com capability expirada" },
        { "x-memd-capability": expiredCap },
      );
      expect(expired.status).toBe(403);
      expect(((await expired.json()) as { error?: string }).error).toBe("escrita_nao_autorizada");

      // Capability invalidada é removida do banco e rejeitada.
      const issuedInv = await post(base2, "/v1/capability/issue", {
        sessionID: "ses_restart_inv",
        agent: "software-engineer",
        projectID: project.id,
      });
      expect(issuedInv.status).toBe(200);
      const { capability: invalidatedCap } = (await issuedInv.json()) as { capability: string };
      invalidateWriteCapability(invalidatedCap, store2);
      const remaining = store2.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM capabilities WHERE session_id = ?",
        ["ses_restart_inv"],
      )?.n;
      expect(remaining).toBe(0);
      const invalidated = await post(
        base2,
        "/v1/remember",
        { project, sessionID: "ses_restart_inv", text: "Nota com capability invalidada" },
        { "x-memd-capability": invalidatedCap },
      );
      expect(invalidated.status).toBe(403);

      // Token inválido → 401 (comparação com timingSafeEqual).
      const unauthorized = await fetch(`${base2}/v1/status`, {
        headers: { authorization: "Bearer token-completamente-errado" },
      });
      expect(unauthorized.status).toBe(401);

      // security.log criado com permissão 0600.
      const logPath = join(tmp, "security.log");
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
    } finally {
      if (server1) await new Promise<void>((resolve) => server1!.close(() => resolve()));
      if (server2) await new Promise<void>((resolve) => server2!.close(() => resolve()));
      store1?.close();
      store2?.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rate limit em POST /v1/capability/issue retorna 429 capability_rate_limited", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-cap-ratelimit-"));
    const config = defaultConfig();
    config.tokenFile = join(tmp, "token");
    config.embeddings = { ...config.embeddings, mode: "off" };
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const token = readFileSync(config.tokenFile, "utf8").trim();
      const issue = () =>
        fetch(`${base}/v1/capability/issue`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            sessionID: "ses_rate_limit",
            agent: "software-engineer",
            projectID: "prj_rate_limit",
          }),
        });
      for (let attempt = 1; attempt <= 20; attempt++) {
        const response = await issue();
        expect(response.status).toBe(200);
      }
      const limited = await issue();
      expect(limited.status).toBe(429);
      expect(((await limited.json()) as { error?: string }).error).toBe("capability_rate_limited");
      const log = readFileSync(join(tmp, "security.log"), "utf8");
      expect(log).toContain("capability_rate_limited");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
