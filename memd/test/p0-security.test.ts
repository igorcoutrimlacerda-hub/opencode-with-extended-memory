import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type NoteRow } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject } from "../src/core/projects.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { promoteSpecialization, specializationCandidates, listSpecializations } from "../src/core/specializations.ts";
import { projectRepoDir, syncFromGit } from "../src/ledger.ts";
import { normalizeWs, now, randomId, sha1 } from "../src/util.ts";

describe("P0 — fronteiras de escrita, syncFromGit validado e confidencialidade", () => {
  test("rotas de escrita exigem capability emitida apenas para o Software Engineer primário", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-http-p0-"));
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
      const project = { id: "prj_http_p0", directory: join(tmp, "projeto") };

      const denied = await post("/v1/remember", {
        project,
        sessionID: "s1",
        text: "Nota sem capability não deve gravar",
      });
      expect(denied.status).toBe(403);

      const issueBuilder = await post("/v1/capability/issue", { sessionID: "s1", agent: "builder" });
      expect(issueBuilder.status).toBe(403);
      const issueUnknown = await post("/v1/capability/issue", { sessionID: "s1", agent: "build" });
      expect(issueUnknown.status).toBe(403);
      const issueSubagent = await post("/v1/capability/issue", {
        sessionID: "s1",
        agent: "software-engineer",
        parentID: "ses_parent",
      });
      expect(issueSubagent.status).toBe(403);

      const issued = await post("/v1/capability/issue", {
        sessionID: "s1",
        agent: "software-engineer",
        projectID: project.id,
      });
      expect(issued.status).toBe(200);
      const { capability } = (await issued.json()) as { capability: string };
      expect(capability).toContain("cap_");

      const allowed = await post(
        "/v1/remember",
        { project, sessionID: "s1", text: "Sempre rodar bun test neste projeto" },
        { "x-memd-capability": capability },
      );
      expect(allowed.status).toBe(200);
      const body = (await allowed.json()) as { note?: { statement?: string } };
      expect(body.note?.statement).toContain("bun test");

      expect(existsSync(join(tmp, "security.log"))).toBe(true);
      const log = readFileSync(join(tmp, "security.log"), "utf8");
      expect(log).toContain("write_denied");
      expect(log).toContain("capability_denied");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("syncFromGit rejeita snapshots que contornam validação e preserva esquecidas/arquivadas", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-sync-p0-"));
    const config = defaultConfig();
    config.git = { ...config.git, enabled: true, repoDir: join(tmp, "repos") };
    config.embeddings = { ...config.embeddings, mode: "off" };
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_sync_p0", directory: join(tmp, "projeto") });
      const dir = projectRepoDir(config, project.id);
      mkdirSync(join(dir, ".git"), { recursive: true });
      mkdirSync(join(dir, "notes"), { recursive: true });
      const ts = now();
      const base = {
        project_id: project.id,
        scope: "projeto",
        type: "fato",
        status: "confirmada",
        evidence_type: "usuario",
        valid: 1,
        confirmations: 0,
        times_seen: 1,
        importance: 0.5,
        source: "sync_manual",
        created_at: ts,
        updated_at: ts,
      };
      const writeNote = (id: string, patch: Record<string, unknown>) =>
        writeFileSync(join(dir, "notes", `${id}.json`), JSON.stringify({ ...base, ...patch }, null, 2));

      writeNote("note_global", {
        statement: "Nota global forjada no arquivo",
        evidence: "Nota global forjada no arquivo",
        scope: "global",
      });
      const forgottenStmt = "Nota esquecida que não deve voltar";
      store.run(
        "INSERT INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)",
        [project.id, sha1(normalizeWs(forgottenStmt).toLowerCase()), forgottenStmt, ts],
      );
      writeNote("note_forgot", { statement: forgottenStmt, evidence: forgottenStmt });

      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, valid, archived, source, created_at, updated_at)
         VALUES('note_arch', ?, 'projeto', 'fato', 'Nota arquivada existente', 'confirmada', 'Nota arquivada existente', 'usuario', 0, 1, 'teste', ?, ?)`,
        [project.id, ts, ts],
      );
      writeNote("note_arch", { statement: "Tentativa de desarquivar", evidence: "Tentativa de desarquivar" });

      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, valid, archived, source, created_at, updated_at)
         VALUES('note_ok', ?, 'projeto', 'fato', 'Original', 'confirmada', 'Original', 'usuario', 1, 0, 'teste', ?, ?)`,
        [project.id, ts, ts],
      );
      writeNote("note_ok", {
        statement: "Nota manual válida editada",
        evidence: "Nota manual válida editada",
        status: "confirmada",
      });

      writeNote("note_type", { statement: "Tipo inválido", evidence: "Tipo inválido", type: "hack" });

      const result = syncFromGit(store, config, project.id);
      const errors = result.errors.join(" | ");
      expect(errors).toContain("scope_proibido_em_sync");
      expect(errors).toContain("nota_esquecida");
      expect(errors).toContain("nota_arquivada");
      expect(errors).toContain("tipo_invalido");

      expect(store.get("SELECT * FROM notes WHERE id = 'note_global'")).toBeUndefined();
      expect(store.get("SELECT * FROM notes WHERE id = 'note_forgot'")).toBeUndefined();
      const archived = store.get<NoteRow>("SELECT * FROM notes WHERE id = 'note_arch'")!;
      expect(archived.valid).toBe(0);
      expect(archived.archived).toBe(1);
      expect(archived.statement).toBe("Nota arquivada existente");

      const updated = store.get<NoteRow>("SELECT * FROM notes WHERE id = 'note_ok'")!;
      expect(updated.statement).toBe("Nota manual válida editada");
      expect(updated.source).toBe("sync");
      expect(updated.scope).toBe("projeto");

      const rejected = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM discard_log WHERE project_id = ? AND reason = 'sync_rejected'",
        [project.id],
      )!.n;
      expect(rejected).toBeGreaterThanOrEqual(4);
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("promoção e memória global bloqueiam conteúdo sensível", () => {
    const store = new Store(":memory:");
    try {
      const project = ensureProject(store, { id: "prj_secret_p0", directory: "/tmp/prj_secret_p0" });
      const ts = now();
      const secret = "api_key=sk-abcdefghijklmnop123456";
      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, valid, source, agent_roles, created_at, updated_at)
         VALUES('note_secret', ?, 'projeto', 'fato', ?, 'confirmada', ?, 'usuario', 1, 'teste', '["builder"]', ?, ?)`,
        [project.id, `Configuração local: ${secret}`, `Configuração local: ${secret}`, ts, ts],
      );

      const blocked = promoteSpecialization(store, {
        projectID: project.id,
        noteID: "note_secret",
        role: "builder",
        confirm: true,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error).toBe("conteudo_sensivel_na_especializacao");
      expect(listSpecializations(store, { role: "builder" })).toHaveLength(0);
      const candidates = specializationCandidates(store, { projectID: project.id, role: "builder" });
      expect("candidates" in candidates && candidates.candidates.length).toBe(0);
      const blockedEvent = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.specialization.blocked'",
        [project.id],
      );
      expect(blockedEvent?.n).toBe(1);

      const slotID = randomId("slot");
      store.run(
        "INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)",
        [slotID, project.id, "ses_secret", ts, `Senha local: ${secret}`, ts],
      );
      const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const saved = saveVerifiedNote(
        store,
        project,
        slot,
        { statement: `Senha local: ${secret}`, type: "fato", scope: "global", evidence: secret },
        { source: "usuario", allowScopeGlobal: true },
        { mode: "off", dim: 512 },
      );
      expect(saved.note).toBeUndefined();
      expect(saved.rejected).toBe("conteudo_sensivel_global");
    } finally {
      store.close();
    }
  });
});
