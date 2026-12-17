import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ALL_WRITE_PERMISSIONS, issueWriteCapability, verifyWriteCapability } from "../src/auth.ts";
import { ensureProject, ensureSession, getSession } from "../src/core/projects.ts";
import { backupDatabase, verifyBackup } from "../src/core/backup.ts";
import { generateGuide } from "../src/guide.ts";
import { projectRepoDir, resetProjectLedger, safeProjectDir } from "../src/ledger.ts";
import { indexProjectRag } from "../src/indexing/indexer.ts";

describe("v0.4.0 SEC-01 — capability vinculada a projeto/sessão e permissões", () => {
  test("capability só grava no projeto/sessão de origem e emissão exige projectID e sessionID", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-http-v040-"));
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
      const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
          body: JSON.stringify(body),
        });
      const projectA = { id: "prj_A", directory: join(tmp, "projeto_a") };
      const projectB = { id: "prj_B", directory: join(tmp, "projeto_b") };

      // (d) emissão sem projectID e/ou sem sessionID é rejeitada
      const missingProject = await post("/v1/capability/issue", {
        sessionID: "ses_1",
        agent: "software-engineer",
      });
      expect(missingProject.status).toBe(403);
      const missingSession = await post("/v1/capability/issue", {
        projectID: projectA.id,
        agent: "software-engineer",
      });
      expect(missingSession.status).toBe(403);
      const missingBoth = await post("/v1/capability/issue", { agent: "software-engineer" });
      expect(missingBoth.status).toBe(403);

      const issued = await post("/v1/capability/issue", {
        sessionID: "ses_1",
        agent: "software-engineer",
        projectID: projectA.id,
      });
      expect(issued.status).toBe(200);
      const { capability } = (await issued.json()) as { capability: string };
      expect(capability).toContain("cap_");

      // (a) capability prj_A/ses_1 é aceita em /v1/remember prj_A/ses_1
      const allowed = await post(
        "/v1/remember",
        { project: projectA, sessionID: "ses_1", text: "Nota válida do projeto A" },
        { "x-memd-capability": capability },
      );
      expect(allowed.status).toBe(200);
      const allowedBody = (await allowed.json()) as { note?: { statement?: string } };
      expect(allowedBody.note?.statement).toContain("projeto A");

      // (b) mesma capability rejeitada ao gravar em prj_B
      const crossProject = await post(
        "/v1/remember",
        { project: projectB, sessionID: "ses_1", text: "Tentativa de cross-project" },
        { "x-memd-capability": capability },
      );
      expect(crossProject.status).toBe(403);
      expect(((await crossProject.json()) as { error?: string }).error).toBe("capability_escopo_invalido");

      // (c) mesma capability rejeitada com sessionID divergente
      const crossSession = await post(
        "/v1/remember",
        { project: projectA, sessionID: "ses_OTHER", text: "Tentativa de cross-session" },
        { "x-memd-capability": capability },
      );
      expect(crossSession.status).toBe(403);
      expect(((await crossSession.json()) as { error?: string }).error).toBe("capability_escopo_invalido");

      // (e) sessão existente vinculada a outro projeto não pode emitir capability para prj_B
      const diverged = await post("/v1/capability/issue", {
        sessionID: "ses_1",
        agent: "software-engineer",
        projectID: projectB.id,
      });
      expect(diverged.status).toBe(403);
      expect(((await diverged.json()) as { error?: string }).error).toBe("session_projeto_divergente");

      const log = readFileSync(join(tmp, "security.log"), "utf8");
      expect(log).toContain("capability_escopo_invalido");
      expect(log).toContain("session_projeto_divergente");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-02: matriz de rotas POST com default-deny e permissões por rota", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-http-v040-sec02-"));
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
      const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
          body: JSON.stringify(body),
        });
      const projectA = { id: "prj_A", directory: join(tmp, "projeto_a") };
      const projectB = { id: "prj_B", directory: join(tmp, "projeto_b") };

      // (a) rotas mutantes sem capability são negadas (default-deny), inclusive as que antes eram "read-only".
      const mutatingWithoutCapability: Array<[string, Record<string, unknown>]> = [
        ["/v1/evidence", { project: projectA, sessionID: "ses_1", tool: "bash", status: "completed", input: {}, output: {} }],
        ["/v1/backup", {}],
        ["/v1/backup/verify", { backupPath: join(tmp, "backup.db") }],
        ["/v1/telemetry", { projectID: "prj_A", sessionID: "ses_1", tokens: {} }],
        ["/v1/compact", { projectID: "prj_A", sessionID: "ses_1" }],
        ["/v1/rag/retrieve", { projectID: "prj_A", query: "teste" }],
        ["/v1/plans/verify", { projectID: "prj_A", planID: "plan_x", stepID: "step_x" }],
        ["/v1/notes/purge", { projectID: "prj_A", noteIDs: ["note_x"], confirm: true }],
        ["/v1/ledger/commit", { projectID: "prj_A" }],
        ["/v1/turn/start", { project: projectA, sessionID: "ses_1", text: "oi" }],
        ["/v1/remember", { project: projectA, sessionID: "ses_1", text: "sem capability" }],
      ];
      for (const [path, body] of mutatingWithoutCapability) {
        const response = await post(path, body);
        expect(response.status).toBe(403);
        expect(((await response.json()) as { error?: string }).error).toBe("escrita_nao_autorizada");
      }

      // (b) POST desconhecido é negado por padrão, sem executar escrita nem cair em 404 aberto.
      const unknown = await post("/v1/nao-existe", { project: projectA, text: "x" });
      expect(unknown.status).toBe(403);
      expect(((await unknown.json()) as { error?: string }).error).toBe("rota_post_nao_permitida");

      // (c) rotas classificadas como read continuam aceitando somente bearer token.
      const search = await post("/v1/search", { projectID: projectA.id, query: "teste" });
      expect(search.status).toBe(200);
      const inject = await post("/v1/inject", { project: projectA, sessionID: "ses_read", query: "teste" });
      expect(inject.status).toBe(200);

      const issued = await post("/v1/capability/issue", {
        sessionID: "ses_1",
        agent: "software-engineer",
        projectID: projectA.id,
      });
      expect(issued.status).toBe(200);
      const { capability } = (await issued.json()) as { capability: string };
      const capHeader = { "x-memd-capability": capability };

      // (d) com capability válida prj_A/ses_1, lembrar e evidência continuam funcionando.
      const allowed = await post(
        "/v1/remember",
        { project: projectA, sessionID: "ses_1", text: "Nota válida SEC-02" },
        capHeader,
      );
      expect(allowed.status).toBe(200);
      const evidence = await post(
        "/v1/evidence",
        {
          project: projectA,
          sessionID: "ses_1",
          tool: "bash",
          status: "completed",
          input: { command: "bun test" },
          output: { output: "ok" },
        },
        capHeader,
      );
      expect(evidence.status).toBe(200);

      // Validação trivial de evidência: tool vazio e status inválido são rejeitados.
      const emptyTool = await post(
        "/v1/evidence",
        { project: projectA, sessionID: "ses_1", tool: "", status: "completed" },
        capHeader,
      );
      expect(emptyTool.status).toBe(400);
      const badStatus = await post(
        "/v1/evidence",
        { project: projectA, sessionID: "ses_1", tool: "bash", status: "forjado" },
        capHeader,
      );
      expect(badStatus.status).toBe(400);

      // (e) capability prj_A não grava evidência/turno em prj_B.
      const crossEvidence = await post(
        "/v1/evidence",
        { project: projectB, sessionID: "ses_1", tool: "bash", status: "completed" },
        capHeader,
      );
      expect(crossEvidence.status).toBe(403);
      expect(((await crossEvidence.json()) as { error?: string }).error).toBe("capability_escopo_invalido");
      const crossTurn = await post(
        "/v1/turn/start",
        { project: projectB, sessionID: "ses_1", text: "tentativa cross-project" },
        capHeader,
      );
      expect(crossTurn.status).toBe(403);
      expect(((await crossTurn.json()) as { error?: string }).error).toBe("capability_escopo_invalido");

      // (f) permissão ausente na capability é negada com código específico e auditada.
      const limited = issueWriteCapability({
        sessionID: "ses_1",
        agent: "software-engineer",
        projectID: projectA.id,
      });
      expect(limited.ok).toBe(true);
      if (!limited.ok) return;
      const limitedCap = verifyWriteCapability(limited.capability);
      expect(limitedCap).toBeDefined();
      limitedCap!.permissions = limitedCap!.permissions.filter((permission) => permission !== "notes:purge");
      const purgeDenied = await post(
        "/v1/notes/purge",
        { projectID: projectA.id, noteIDs: ["note_x"], confirm: true },
        { "x-memd-capability": limited.capability },
      );
      expect(purgeDenied.status).toBe(403);
      expect(((await purgeDenied.json()) as { error?: string }).error).toBe("capability_permissao_negada");

      const log = readFileSync(join(tmp, "security.log"), "utf8");
      expect(log).toContain("rota_post_nao_permitida");
      expect(log).toContain("capability_permissao_negada");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("permissões estáticas e validação de permission/projectID/sessionID em verifyWriteCapability", () => {
    const issued = issueWriteCapability({
      sessionID: "ses_perm_1",
      agent: "software-engineer",
      projectID: "prj_perm_a",
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const capability = verifyWriteCapability(issued.capability);
    expect(capability).toBeDefined();
    expect(capability!.permissions.slice().sort()).toEqual([...ALL_WRITE_PERMISSIONS].slice().sort());
    expect(capability!.permissions).toContain("memory:write");
    expect(capability!.permissions).toContain("backup:create");

    // compatibilidade: chamada apenas com token continua funcionando
    expect(verifyWriteCapability(issued.capability, {})).toBeDefined();
    expect(
      verifyWriteCapability(issued.capability, {
        projectID: "prj_perm_a",
        sessionID: "ses_perm_1",
        permission: "backup:create",
      }),
    ).toBeDefined();
    expect(verifyWriteCapability(issued.capability, { projectID: "prj_perm_b" })).toBeUndefined();
    expect(verifyWriteCapability(issued.capability, { sessionID: "ses_perm_OTHER" })).toBeUndefined();

    // capability sem 'backup:create' não passa quando a permissão é exigida
    capability!.permissions = capability!.permissions.filter((permission) => permission !== "backup:create");
    expect(verifyWriteCapability(issued.capability, { permission: "backup:create" })).toBeUndefined();
    expect(verifyWriteCapability(issued.capability, { permission: "memory:write" })).toBeDefined();

    // agente não canônico continua sem receber capability
    const denied = issueWriteCapability({
      sessionID: "ses_perm_2",
      agent: "builder",
      projectID: "prj_perm_a",
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toBe("agente_sem_permissao_escrita");
  });

  test("SEC-03: ensureSession não cruza projeto e não altera sessão existente", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-session-v040-"));
    const store = new Store(":memory:");
    try {
      const prjA = ensureProject(store, { id: "prj_A", directory: join(tmp, "a") });
      const prjB = ensureProject(store, { id: "prj_B", directory: join(tmp, "b") });
      const created = ensureSession(store, {
        sessionID: "ses_shared",
        projectID: prjA.id,
        directory: prjA.directory,
      });
      expect(created.project_id).toBe("prj_A");

      expect(() =>
        ensureSession(store, { sessionID: "ses_shared", projectID: prjB.id, directory: prjB.directory }),
      ).toThrow("session_projeto_divergente");

      const after = getSession(store, "ses_shared");
      expect(after?.project_id).toBe("prj_A");
      expect(after?.workspace_id).toBe(created.workspace_id);
      expect(after?.directory).toBe(prjA.directory);

      // Mesmo projeto continua permitido (inclusive reaproveitando a sessão).
      const same = ensureSession(store, {
        sessionID: "ses_shared",
        projectID: prjA.id,
        directory: prjA.directory,
      });
      expect(same.project_id).toBe("prj_A");
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-03: HTTP rejeita sessionID de outro projeto (403) sem gravar no projeto alvo", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-http-v040-sec03-"));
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
      const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
          body: JSON.stringify(body),
        });
      const projectA = { id: "prj_A", directory: join(tmp, "projeto_a") };
      const projectB = { id: "prj_B", directory: join(tmp, "projeto_b") };

      // Capabilities emitidas ANTES de ses_shared existir, para simular capability legítima do projeto B.
      const capB = issueWriteCapability({
        sessionID: "ses_shared",
        agent: "software-engineer",
        projectID: projectB.id,
      });
      expect(capB.ok).toBe(true);
      if (!capB.ok) return;
      const capA = issueWriteCapability({
        sessionID: "ses_shared",
        agent: "software-engineer",
        projectID: projectA.id,
      });
      expect(capA.ok).toBe(true);
      if (!capA.ok) return;

      // Sessão nasce no projeto A.
      const created = await post(
        "/v1/remember",
        { project: projectA, sessionID: "ses_shared", text: "Nota do projeto A (sessão compartilhada)" },
        { "x-memd-capability": capA.capability },
      );
      expect(created.status).toBe(200);
      expect((getSession(store, "ses_shared") as { project_id?: string } | undefined)?.project_id).toBe("prj_A");

      // Reuso da mesma sessão no projeto B é rejeitado e não grava nota.
      const crossRemember = await post(
        "/v1/remember",
        { project: projectB, sessionID: "ses_shared", text: "Tentativa de cruzamento de sessão" },
        { "x-memd-capability": capB.capability },
      );
      expect(crossRemember.status).toBe(403);
      expect(((await crossRemember.json()) as { error?: string }).error).toBe("session_projeto_divergente");
      const notesB = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ?", [projectB.id])?.n ?? 0;
      expect(notesB).toBe(0);
      const slotsB = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM slots WHERE project_id = ?", [projectB.id])?.n ?? 0;
      expect(slotsB).toBe(0);
      expect(store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", ["ses_shared"])?.project_id).toBe(
        "prj_A",
      );

      // /v1/turn/start com sessão de outro projeto também é rejeitado sem criar turno/slot.
      const crossTurn = await post(
        "/v1/turn/start",
        { project: projectB, sessionID: "ses_shared", text: "turno cross-project" },
        { "x-memd-capability": capB.capability },
      );
      expect(crossTurn.status).toBe(403);
      expect(((await crossTurn.json()) as { error?: string }).error).toBe("session_projeto_divergente");
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM slots WHERE project_id = ?", [projectB.id])?.n ?? 0).toBe(0);

      // /v1/inject (rota read) com sessionID de outro projeto é rejeitado sem criar sessão no projeto B.
      const crossInject = await post("/v1/inject", { project: projectB, sessionID: "ses_shared", query: "teste" });
      expect(crossInject.status).toBe(403);
      expect(((await crossInject.json()) as { error?: string }).error).toBe("session_projeto_divergente");
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE project_id = ?", [projectB.id])?.n ?? 0).toBe(0);

      // Fluxo legítimo no mesmo projeto continua funcionando.
      const sameProjectTurn = await post(
        "/v1/turn/start",
        { project: projectA, sessionID: "ses_shared", text: "turno legítimo no projeto A" },
        { "x-memd-capability": capA.capability },
      );
      expect(sameProjectTurn.status).toBe(200);

      const log = readFileSync(join(tmp, "security.log"), "utf8");
      expect(log).toContain("session_projeto_divergente");

      // /v1/notes/purge: capability + projeto inexistente → 404; sem capability → 403.
      const noCapPurge = await post("/v1/notes/purge", {
        projectID: projectA.id,
        noteIDs: ["note_x"],
        confirm: true,
      });
      expect(noCapPurge.status).toBe(403);

      const capMissingProject = issueWriteCapability({
        sessionID: "ses_purge",
        agent: "software-engineer",
        projectID: "prj_inexistente",
      });
      expect(capMissingProject.ok).toBe(true);
      if (!capMissingProject.ok) return;
      const missingProjectPurge = await post(
        "/v1/notes/purge",
        { projectID: "prj_inexistente", noteIDs: ["note_x"], confirm: true },
        { "x-memd-capability": capMissingProject.capability },
      );
      expect(missingProjectPurge.status).toBe(404);
      expect(((await missingProjectPurge.json()) as { error?: string }).error).toBe("projeto_inexistente");

      // purge de projeto existente com capability válida e permissões completas continua funcionando.
      const capPurgeA = issueWriteCapability({
        sessionID: "ses_shared",
        agent: "software-engineer",
        projectID: projectA.id,
      });
      expect(capPurgeA.ok).toBe(true);
      if (!capPurgeA.ok) return;
      const purgeExisting = await post(
        "/v1/notes/purge",
        { projectID: projectA.id, noteIDs: ["note_x"], confirm: true },
        { "x-memd-capability": capPurgeA.capability },
      );
      expect(purgeExisting.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-05: ledger confina projectID (., .., symlink) e resetProjectLedger não apaga fora de repoDir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-ledger-sec05-"));
    const config = defaultConfig();
    config.tokenFile = join(tmp, "token");
    config.git = { ...config.git, repoDir: join(tmp, "repos") };
    const store = new Store(":memory:");
    try {
      const sentinelDir = join(tmp, "sentinela");
      mkdirSync(sentinelDir, { recursive: true });
      const sentinelFile = join(sentinelDir, "marker.txt");
      writeFileSync(sentinelFile, "preservar");

      expect(() => projectRepoDir(config, "..")).toThrow("caminho_fora_do_repositorio");
      expect(() => projectRepoDir(config, ".")).toThrow("caminho_fora_do_repositorio");
      expect(() => safeProjectDir("..")).toThrow("caminho_fora_do_repositorio");
      expect(() => safeProjectDir(".")).toThrow("caminho_fora_do_repositorio");
      expect(() => safeProjectDir("")).toThrow();
      expect(() => resetProjectLedger(store, config, "..")).toThrow("caminho_fora_do_repositorio");
      expect(() => resetProjectLedger(store, config, ".")).toThrow("caminho_fora_do_repositorio");
      expect(existsSync(sentinelFile)).toBe(true);
      expect(existsSync(tmp)).toBe(true);

      // symlink dentro de repoDir apontando para fora é rejeitado via realpath
      mkdirSync(join(tmp, "repos"), { recursive: true });
      symlinkSync(sentinelDir, join(tmp, "repos", "prj_link"), "dir");
      expect(() => projectRepoDir(config, "prj_link")).toThrow("caminho_fora_do_repositorio");

      // projectID legítimo continua dentro de repoDir
      const legit = projectRepoDir(config, "prj_existente_123");
      expect(legit.startsWith(join(tmp, "repos"))).toBe(true);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-08: backup confinado à base, VACUUM INTO 0600 e verify rejeita caminho externo", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-backup-sec08-"));
    const config = defaultConfig();
    config.db = join(tmp, "memoria.db");
    config.tokenFile = join(tmp, "token");
    config.backupDir = join(tmp, "backups");
    config.git = { ...config.git, repoDir: join(tmp, "repos") };
    config.llm = { ...config.llm, enabled: false };
    config.embeddings = { ...config.embeddings, mode: "off" };
    const store = new Store(config.db);
    try {
      const outsideDir = join(tmp, "fora");
      mkdirSync(outsideDir, { recursive: true });

      expect(() => backupDatabase(store, config, { destinationDir: outsideDir })).toThrow("backup_destino_invalido");
      expect(() =>
        backupDatabase(store, config, { destinationDir: join(tmp, "backups", "..", "fora") }),
      ).toThrow("backup_destino_invalido");

      const backup = backupDatabase(store, config, { destinationDir: join(tmp, "backups", "manual") });
      expect(backup.ok).toBe(true);
      expect(existsSync(backup.backupPath)).toBe(true);
      expect(statSync(backup.backupPath).mode & 0o777).toBe(0o600);
      expect(backup.backupPath.startsWith(join(tmp, "backups"))).toBe(true);

      // symlink dentro da base apontando para fora é rejeitado
      symlinkSync(outsideDir, join(tmp, "backups", "link_fora"), "dir");
      expect(() => backupDatabase(store, config, { destinationDir: join(tmp, "backups", "link_fora") })).toThrow(
        "backup_destino_invalido",
      );

      const verified = verifyBackup({ backupPath: backup.backupPath, sourceDb: config.db, config });
      expect(verified.ok).toBe(true);
      expect(verified.integrity).toBe("ok");

      const foreign = join(outsideDir, "estranho.db");
      writeFileSync(foreign, "nao-e-backup");
      const rejected = verifyBackup({ backupPath: foreign, sourceDb: config.db, config });
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toBe("backup_caminho_invalido");
      const traversal = verifyBackup({
        backupPath: join(tmp, "backups", "..", "fora", "estranho.db"),
        sourceDb: config.db,
        config,
      });
      expect(traversal.ok).toBe(false);
      expect(traversal.error).toBe("backup_caminho_invalido");
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-05: guide.refresh escreve AGENTS.md dentro de project.directory e rejeita escape por symlink", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-guide-sec05-"));
    const config = defaultConfig();
    config.guide = { ...config.guide, mode: "file" };
    config.embeddings = { ...config.embeddings, mode: "off" };
    const store = new Store(":memory:");
    try {
      const projectDir = join(tmp, "projeto_ok");
      mkdirSync(projectDir, { recursive: true });
      const project = ensureProject(store, { id: "prj_guide_ok", directory: projectDir });
      const result = generateGuide(store, config, project.id);
      expect(result.written).toBe(join(projectDir, "AGENTS.md"));
      expect(existsSync(join(projectDir, "AGENTS.md"))).toBe(true);

      const outsideDir = join(tmp, "fora_do_projeto");
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = join(outsideDir, "AGENTS.md");
      writeFileSync(outsideFile, "conteudo externo intacto");
      const linkedDir = join(tmp, "projeto_link");
      mkdirSync(linkedDir, { recursive: true });
      symlinkSync(outsideFile, join(linkedDir, "AGENTS.md"));
      const projectLink = ensureProject(store, { id: "prj_guide_link", directory: linkedDir });
      expect(() => generateGuide(store, config, projectLink.id)).toThrow("guide_caminho_invalido");
      expect(readFileSync(outsideFile, "utf8")).toBe("conteudo externo intacto");
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-05/SEC-08: rotas HTTP convertem erros de validação de caminho em 400 com código", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-http-v040-paths-"));
    const config = defaultConfig();
    config.tokenFile = join(tmp, "token");
    config.embeddings = { ...config.embeddings, mode: "off" };
    config.git = { ...config.git, repoDir: join(tmp, "repos") };
    config.backupDir = join(tmp, "backups");
    config.guide = { ...config.guide, mode: "file" };
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const token = readFileSync(config.tokenFile, "utf8").trim();
      const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
          body: JSON.stringify(body),
        });

      const sentinelDir = join(tmp, "sentinela");
      mkdirSync(sentinelDir, { recursive: true });
      const sentinelFile = join(sentinelDir, "marker.txt");
      writeFileSync(sentinelFile, "preservar");

      const capDotDot = issueWriteCapability({
        sessionID: "ses_dotdot",
        agent: "software-engineer",
        projectID: "..",
      });
      expect(capDotDot.ok).toBe(true);
      if (!capDotDot.ok) return;
      const purgeDotDot = await post(
        "/v1/notes/purge",
        { projectID: "..", noteIDs: ["note_x"], confirm: true },
        { "x-memd-capability": capDotDot.capability },
      );
      expect(purgeDotDot.status).toBe(400);
      expect(((await purgeDotDot.json()) as { error?: string }).error).toBe("caminho_fora_do_repositorio");
      expect(existsSync(sentinelFile)).toBe(true);

      // /v1/ledger com projectID '..' retorna 400, não 500.
      const ledgerDotDot = await fetch(`${base}/v1/ledger?projectID=..`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(ledgerDotDot.status).toBe(400);
      expect(((await ledgerDotDot.json()) as { error?: string }).error).toBe("caminho_fora_do_repositorio");

      // /v1/backup com destino fora da base retorna 400 com código.
      const capBackup = issueWriteCapability({
        sessionID: "ses_backup",
        agent: "software-engineer",
        projectID: "prj_backup_http",
      });
      expect(capBackup.ok).toBe(true);
      if (!capBackup.ok) return;
      const backupOutside = await post(
        "/v1/backup",
        { destinationDir: join(tmp, "fora") },
        { "x-memd-capability": capBackup.capability },
      );
      expect(backupOutside.status).toBe(400);
      expect(((await backupOutside.json()) as { error?: string }).error).toBe("backup_destino_invalido");

      // /v1/guide/refresh com AGENTS.md symlinkado para fora retorna 400.
      const outsideDir = join(tmp, "fora_guide");
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = join(outsideDir, "AGENTS.md");
      writeFileSync(outsideFile, "intacto");
      const linkedDir = join(tmp, "projeto_link");
      mkdirSync(linkedDir, { recursive: true });
      symlinkSync(outsideFile, join(linkedDir, "AGENTS.md"));
      const linkedProject = ensureProject(store, { id: "prj_guide_link_http", directory: linkedDir });
      const capGuide = issueWriteCapability({
        sessionID: "ses_guide",
        agent: "software-engineer",
        projectID: linkedProject.id,
      });
      expect(capGuide.ok).toBe(true);
      if (!capGuide.ok) return;
      const guideEscape = await post(
        "/v1/guide/refresh",
        { projectID: linkedProject.id },
        { "x-memd-capability": capGuide.capability },
      );
      expect(guideEscape.status).toBe(400);
      expect(((await guideEscape.json()) as { error?: string }).error).toBe("guide_caminho_invalido");
      expect(readFileSync(outsideFile, "utf8")).toBe("intacto");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("v0.4.0 SEC-04 — indexador respeita ignore e não persiste segredos", () => {
  test("SEC-04: .gitignore/.memdignore e bloqueio de segredos em document_chunks/code_chunks e FTS", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-index-sec04-"));
    const store = new Store(":memory:");
    const config = defaultConfig();
    const apiKey = "sk-FICTICIO1234567890abcdefXYZ";
    const password = "SuperSenhaFicticia123";
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(join(tmp, ".gitignore"), "# comentário\nignored.md\nignored.ts\nbuild/\n");
      writeFileSync(join(tmp, ".memdignore"), "secret.md\n*.secret.ts\n");
      writeFileSync(join(tmp, "docs/runbook.md"), `# Runbook\n\napi_key=${apiKey}\npassword=${password}\n`);
      writeFileSync(join(tmp, "src/leak.ts"), `export const cfg = { api_key: "${apiKey}", password: "${password}" };\n`);
      writeFileSync(join(tmp, "README.md"), "# Projeto\n\nDocumentação normal do projeto com instruções de uso.\n");
      writeFileSync(join(tmp, "ignored.md"), "# Ignorado pelo gitignore\n\nConteúdo que não deve ser indexado.\n");
      writeFileSync(join(tmp, "secret.md"), "# Ignorado pelo memdignore\n\nConteúdo secreto de teste.\n");
      writeFileSync(join(tmp, "ignored.ts"), "export const ignoredByGitignore = 1;\n");
      writeFileSync(join(tmp, "src/hidden.secret.ts"), "export const hiddenSecret = 1;\n");
      writeFileSync(join(tmp, "src/app.ts"), "export function saudacao() {\n  return 'olá';\n}\n");

      const project = ensureProject(store, { id: "prj_sec04", directory: tmp });
      const result = indexProjectRag(store, config, project.id);
      // README.md é indexado normalmente.
      expect(result.documents.documents).toBe(1);
      expect(result.documents.chunks).toBeGreaterThanOrEqual(1);
      expect(result.documents.skippedSensitive).toBe(1); // docs/runbook.md bloqueado
      expect(result.code.files).toBe(1); // src/app.ts
      expect(result.code.skippedSensitive).toBe(1); // src/leak.ts bloqueado

      // Nenhuma linha (inclusive FTS) contém os segredos literais.
      const tableChecks: Array<[string, string]> = [
        ["document_chunks", "SELECT content, heading, path FROM document_chunks"],
        ["document_chunks_fts", "SELECT content, heading, path FROM document_chunks_fts"],
        ["code_chunks", "SELECT content, symbol, path FROM code_chunks"],
        ["code_chunks_fts", "SELECT content, symbol, path FROM code_chunks_fts"],
      ];
      for (const [table, sql] of tableChecks) {
        const rows = store.all<Record<string, unknown>>(sql);
        const serialized = JSON.stringify(rows);
        expect(serialized).not.toContain(apiKey);
        expect(serialized).not.toContain(password);
        expect(serialized, table).not.toContain("runbook.md");
      }

      // Ignorados não geram documents/code_chunks.
      const docPaths = new Set(store.all<{ path: string }>("SELECT path FROM documents").map((row) => row.path));
      const chunkPaths = new Set(store.all<{ path: string }>("SELECT path FROM document_chunks").map((row) => row.path));
      const codePaths = new Set(store.all<{ path: string }>("SELECT path FROM code_chunks").map((row) => row.path));
      expect(docPaths.has("README.md")).toBe(true);
      expect(chunkPaths.has("README.md")).toBe(true);
      for (const ignored of ["ignored.md", "secret.md", "docs/runbook.md"]) {
        expect(docPaths.has(ignored)).toBe(false);
        expect(chunkPaths.has(ignored)).toBe(false);
      }
      for (const ignored of ["ignored.ts", "src/hidden.secret.ts", "src/leak.ts"]) {
        expect(codePaths.has(ignored)).toBe(false);
      }
      expect(codePaths.has("src/app.ts")).toBe(true);

      // Reindexação: arquivo que passa a ser ignorado tem chunks antigos removidos.
      const reindex = indexProjectRag(store, config, project.id);
      expect(reindex.documents.skipped).toBe(1);
      expect(reindex.documents.skippedSensitive).toBe(1);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SEC-04: reindexação remove chunks de arquivo que passou a ser ignorado ou a conter segredo", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-index-sec04-reindex-"));
    const store = new Store(":memory:");
    const config = defaultConfig();
    const apiKey = "sk-FICTICIO1234567890abcdefXYZ";
    try {
      writeFileSync(join(tmp, "nota.md"), "# Nota\n\nConteúdo normal inicial.\n");
      writeFileSync(join(tmp, "credencial.md"), "# Credencial\n\nConteúdo normal inicial.\n");
      const project = ensureProject(store, { id: "prj_sec04_reindex", directory: tmp });

      const first = indexProjectRag(store, config, project.id);
      expect(first.documents.documents).toBe(2);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_chunks WHERE path = 'nota.md'")?.n).toBeGreaterThan(0);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_chunks WHERE path = 'credencial.md'")?.n).toBeGreaterThan(0);

      // nota.md passa a ser ignorada pelo .gitignore.
      writeFileSync(join(tmp, ".gitignore"), "nota.md\n");
      // credencial.md passa a conter segredo.
      writeFileSync(join(tmp, "credencial.md"), `# Credencial\n\napi_key=${apiKey}\n`);
      const second = indexProjectRag(store, config, project.id);
      expect(second.documents.removed).toBe(1);
      expect(second.documents.skippedSensitive).toBe(1);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE path IN ('nota.md','credencial.md')")?.n).toBe(0);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_chunks WHERE path IN ('nota.md','credencial.md')")?.n).toBe(0);
      expect(
        store.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_chunks_fts WHERE path IN ('nota.md','credencial.md')")?.n,
      ).toBe(0);
      expect(JSON.stringify(store.all("SELECT * FROM document_chunks_fts"))).not.toContain(apiKey);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
