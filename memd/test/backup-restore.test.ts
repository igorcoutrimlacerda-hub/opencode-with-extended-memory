import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { backupDatabase, verifyBackup } from "../src/core/backup.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan } from "../src/core/plans.ts";
import { upsertTask } from "../src/core/tasks.ts";
import { flushProjectLedger } from "../src/ledger.ts";
import { now, sha1 } from "../src/util.ts";

function baseConfig(root: string) {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.git = { ...config.git, enabled: true, repoDir: join(root, "repos") };
  config.tokenFile = join(root, "token");
  config.backupDir = join(root, "backups");
  return config;
}

describe("P1-04 S3/04D — backup consistente SQLite+WAL e verificação isolada", () => {
  test("gera backup de arquivo, verifica em cópia isolada e preserva DB ativo", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-backup-04d-"));
    const dbPath = join(root, "memoria.db");
    const config = baseConfig(root);
    config.db = dbPath;
    const store = new Store(dbPath);
    try {
      const project = ensureProject(store, { id: "prj_backup", directory: join(root, "project") });
      const plan = createPlan(store, {
        projectID: project.id,
        title: "Plano backup",
        goal: "Validar backup consistente",
        scope: "backup",
        acceptance: "verify isolado ok",
        steps: [
          { title: "Preparar backup", acceptance: "backup gerado" },
          { title: "Verificar cópia", acceptance: "integridade ok" },
        ],
      });
      const currentStep = plan.steps.find((s) => s.id === plan.currentStepID)!;
      expect(currentStep).toBeDefined();

      const task = upsertTask(store, project.id, { title: "Tarefa aberta do backup", state: "aberta" });
      expect(task.state).toBe("aberta");

      const statement = "Nota esquecida para teste de backup";
      store.run(
        "INSERT INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)",
        [project.id, sha1(statement), statement, now()],
      );

      const flushed = flushProjectLedger(store, config, project.id);
      expect(flushed.committed).toBe(true);
      expect(flushed.sha).toBeTruthy();
      const commitSha = flushed.sha!;

      // Snapshot do DB ativo antes do backup para comprovar intocabilidade.
      const activeIno = statSync(dbPath).ino;
      const activeSizeBefore = statSync(dbPath).size;

      const backup = backupDatabase(store, config, { destinationDir: join(root, "backups") });
      expect(backup.ok).toBe(true);
      expect(backup.backupPath).not.toBe(dbPath);
      expect(backup.sourceDb).toBe(dbPath);
      expect(backup.bytes).toBeGreaterThan(0);
      expect(backup.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(backup.walMode).toBe(true);
      expect(existsSync(backup.backupPath)).toBe(true);

      const verified = verifyBackup({
        backupPath: backup.backupPath,
        sourceDb: dbPath,
        projectID: project.id,
        config,
      });

      expect(verified.ok).toBe(true);
      expect(verified.integrity).toBe("ok");
      expect(verified.checks.latestPlanStep).toEqual({
        planId: plan.id,
        stepId: currentStep.id,
        status: currentStep.status,
        title: currentStep.title,
      });
      expect(verified.checks.pendingTasks).toBe(1);
      expect(verified.checks.forgottenNotes).toBe(1);
      expect(verified.checks.ledgerCompatibility.checked).toBe(true);
      expect(verified.checks.ledgerCompatibility.ok).toBe(true);
      expect(verified.checks.ledgerCompatibility.missingCommitShas).toEqual([]);
      expect(verified.checks.ledgerCompatibility.details.some((d) => d.includes(commitSha))).toBe(true);
      // Cópia isolada temporária é limpa ao final.
      expect(existsSync(verified.isolatedPath)).toBe(false);

      // DB ativo permanece o mesmo arquivo e operacional.
      expect(statSync(dbPath).ino).toBe(activeIno);
      expect(statSync(dbPath).size).toBeGreaterThanOrEqual(activeSizeBefore);
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", [project.id])?.n).toBe(1);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("WAL ativo: dado confirmado recente aparece no backup", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-backup-wal-"));
    const dbPath = join(root, "memoria.db");
    const config = baseConfig(root);
    config.db = dbPath;
    const store = new Store(dbPath);
    try {
      const project = ensureProject(store, { id: "prj_wal", directory: join(root, "project") });
      const statement = "Decisão recente confirmada no WAL";
      const ts = now();
      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, source, created_at, updated_at)
         VALUES('note_wal_1', ?, 'projeto', 'decisao', ?, 'confirmada', 'evidencia', 'usuario', 'usuario', ?, ?)`,
        [project.id, statement, ts, ts],
      );

      const wal = store.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode;
      expect(wal).toBe("wal");

      const backup = backupDatabase(store, config, { destinationDir: join(root, "backups") });
      expect(backup.walMode).toBe(true);

      const verified = verifyBackup({ backupPath: backup.backupPath, sourceDb: dbPath, projectID: project.id, config });
      expect(verified.ok).toBe(true);
      expect(verified.integrity).toBe("ok");

      // Confirma diretamente na cópia isolada que o dado do WAL foi preservado.
      // (verifyBackup apaga a cópia temporária; reabre uma cópia manual só para checagem.)
      const checkDir = mkdtempSync(join(tmpdir(), "memoria-backup-wal-check-"));
      try {
        const copyPath = join(checkDir, "copy.db");
        copyFileSync(backup.backupPath, copyPath);
        const copy = new Database(copyPath);
        const row = copy.query("SELECT statement FROM notes WHERE id = 'note_wal_1'").get() as { statement: string } | null;
        copy.close();
        expect(row?.statement).toBe(statement);
      } finally {
        rmSync(checkDir, { recursive: true, force: true });
      }
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
