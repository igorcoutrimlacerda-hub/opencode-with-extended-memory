import type { Config } from "./config.ts";
import { type JobRow, type ProjectRow, type SessionRow, type Store } from "./db.ts";
import { clip, now, randomId } from "./util.ts";
import { reflex } from "./core/search.ts";
import { putBoard } from "./core/whiteboard.ts";
import { revalidateProject } from "./core/revalidate.ts";
import { extractEpisode, extractTurn } from "./extraction.ts";
import { generateGuide, sleepProject } from "./guide.ts";
import { auxUsageToday, generateText, LLMError, llmBlocked, llmProviderName, markLLMBlocked, reflectPrompt } from "./llm.ts";
import { flushProjectLedger, syncFromGit } from "./ledger.ts";
import { indexProjectRag } from "./indexing/indexer.ts";
import { embedNotesSemantic } from "./core/embeddings.ts";
import { rebuildProjectGraph } from "./graph.ts";
import { refreshProjectMap } from "./maps.ts";
import { enrichAliases } from "./semantic.ts";
import { gitInfo } from "./util.ts";
import { scanSpecializations } from "./core/specializations.ts";
import { buildProjectSnapshot } from "./snapshot.ts";
import { scanAttentionSignals } from "./core/attention.ts";
import { isExternalProcessingAllowed } from "./core/privacy.ts";

export const MAX_ATTEMPTS = 6;
const BASE_DELAY = 30_000;

/** COR-06: claim atômico; só vence quem transitar 'pendente' -> 'rodando'. */
export function claimJob(store: Store, jobID: string, ts = now()): boolean {
  const result = store.run(
    "UPDATE jobs SET state = 'rodando', attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'pendente'",
    [ts, jobID],
  );
  return result.changes === 1;
}

/** COR-06: recupera jobs órfãos de 'rodando' incrementando attempts e envenenando no limite. */
export function recoverInterruptedJobs(store: Store, ts = now()): { requeued: number; failed: number } {
  return store.tx(() => {
    const interrupted = store.all<JobRow>("SELECT * FROM jobs WHERE state = 'rodando'");
    let requeued = 0;
    let failed = 0;
    for (const job of interrupted) {
      const attempts = job.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        const changes = store.run(
          "UPDATE jobs SET state = 'falhou', attempts = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'rodando'",
          [attempts, clip(job.last_error ?? "job_interrompido_no_boot", 500), ts, job.id],
        ).changes;
        if (changes === 1) {
          store.run(
            "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'job_falhou', ?)",
            [
              randomId("disc"),
              job.project_id,
              job.session_id,
              ts,
              JSON.stringify({ kind: job.kind, error: "job_interrompido_no_boot", attempts }),
            ],
          );
          failed++;
        }
      } else {
        const changes = store.run(
          "UPDATE jobs SET state = 'pendente', attempts = ?, run_after = ?, updated_at = ? WHERE id = ? AND state = 'rodando'",
          [attempts, ts, ts, job.id],
        ).changes;
        if (changes === 1) requeued++;
      }
    }
    return { requeued, failed };
  });
}

interface Payload {
  slotID?: string;
  episodeID?: string;
  projectID?: string;
  sessionID?: string;
  focus?: string;
  force?: boolean;
}
// map_refresh uses force when manually triggered even if autoRefresh is off.

function parsePayload(job: JobRow): Payload {
  try {
    return JSON.parse(job.payload) as Payload;
  } catch {
    return {};
  }
}

function backoff(attempts: number): number {
  return Math.min(3_600_000, BASE_DELAY * 2 ** Math.max(0, attempts - 1));
}

export class Worker {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(
    readonly store: Store,
    readonly config: Config,
  ) {}

  start(): void {
    if (this.timer) return;
    const configured = this.config.sleep.checkEveryMinutes * 60_000 / 6;
    this.timer = setInterval(() => void this.tick(), Math.max(2000, Math.min(15_000, configured)));
    setTimeout(() => void this.tick(), 1500);
  }

  /** Runs a tick out of band, e.g. right after a turn is queued. */
  poke(): void {
    void this.tick().catch(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<{ processed: number }> {
    if (this.running || this.stopped) return { processed: 0 };
    this.running = true;
    let processed = 0;
    try {
      this.scheduleSleep();
      try {
        scanAttentionSignals(this.store, this.config);
      } catch {
        // atenção periférica é acessória e nunca deve bloquear jobs
      }
      if (this.config.git.enabled && this.config.git.syncFromGit !== false) {
        for (const project of this.store.all<{ id: string }>("SELECT id FROM projects WHERE excluded = 0")) {
          try {
            syncFromGit(this.store, this.config, project.id);
          } catch {
            // sync errors must not block jobs
          }
        }
      }
      for (let i = 0; i < 4; i++) {
        const job = this.store.get<JobRow>(
          "SELECT * FROM jobs WHERE state = 'pendente' AND run_after <= ? ORDER BY run_after LIMIT 1",
          [now()],
        );
        if (!job) break;
        const claimed = claimJob(this.store, job.id, now());
        if (!claimed) continue;
        const runningJob: JobRow = { ...job, state: "rodando", attempts: job.attempts + 1 };
        await this.runJob(runningJob);
        processed++;
      }
    } finally {
      this.running = false;
    }
    return { processed };
  }

  private scheduleSleep(): void {
    const idleMs = Math.max(1, this.config.sleep.idleMinutes) * 60_000;
    const projects = this.store.all<ProjectRow & { last_turn_at: number | null }>(
      `SELECT p.*, MAX(s.last_turn_at) AS last_turn_at
         FROM projects p LEFT JOIN sessions s ON s.project_id = p.id
        WHERE p.excluded = 0
        GROUP BY p.id`,
    );
    for (const project of projects) {
      if (!project.last_turn_at) continue;
      if (now() - project.last_turn_at < idleMs) continue;
      const pending = this.store.get<{ id: string }>(
        "SELECT id FROM jobs WHERE kind IN ('sleep', 'extract_turn', 'extract_episode') AND project_id = ? AND state IN ('pendente', 'rodando') LIMIT 1",
        [project.id],
      );
      if (pending) continue;
      const unconsolidated = this.store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM slots WHERE project_id = ? AND consolidated = 0",
        [project.id],
      );
      if ((unconsolidated?.n ?? 0) === 0) continue;
      this.store.enqueue({ kind: "sleep", projectID: project.id, payload: {} });
    }
  }

  private async runJob(job: JobRow): Promise<void> {
    const payload = parsePayload(job);
    try {
      await this.dispatch(job, payload);
      this.store.run("UPDATE jobs SET state = 'concluido', updated_at = ? WHERE id = ? AND state = 'rodando'", [now(), job.id]);
    } catch (error) {
      const failure = error as Error;
      // attempts já foi incrementado no claim atômico
      const attempts = job.attempts;
      let delay = backoff(attempts);
      const rateLimited = failure instanceof LLMError && failure.rateLimited;
      if (failure instanceof LLMError) {
        if (failure.rateLimited) {
          delay = Math.max(delay, failure.retryAfterMs ?? 30 * 60_000);
          markLLMBlocked(this.store, now() + delay, failure.message, this.config);
        }
        if (failure.permanent) {
          this.markJobFailed(job, attempts, failure.message);
          return;
        }
      }
      if (attempts >= MAX_ATTEMPTS && !rateLimited) {
        this.markJobFailed(job, attempts, failure.message);
        return;
      }
      this.store.run(
        "UPDATE jobs SET state = 'pendente', attempts = ?, run_after = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'rodando'",
        [attempts, now() + delay, clip(failure.message, 500), now(), job.id],
      );
    }
  }

  private markJobFailed(job: JobRow, attempts: number, message: string): void {
    const changes = this.store.run(
      "UPDATE jobs SET state = 'falhou', attempts = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'rodando'",
      [attempts, clip(message, 500), now(), job.id],
    ).changes;
    if (changes !== 1) return;
    this.store.run(
      "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'job_falhou', ?)",
      [randomId("disc"), job.project_id, job.session_id, now(), JSON.stringify({ kind: job.kind, error: message })],
    );
  }

  private async dispatch(job: JobRow, payload: Payload): Promise<void> {
    switch (job.kind) {
      case "extract_turn": {
        if (!payload.slotID) return;
        await extractTurn(this.store, this.config, payload.slotID);
        return;
      }
      case "extract_episode": {
        if (!payload.episodeID) return;
        await extractEpisode(this.store, this.config, payload.episodeID);
        return;
      }
      case "sleep": {
        if (!job.project_id) return;
        sleepProject(this.store, this.config, job.project_id);
        return;
      }
      case "guide": {
        if (!job.project_id) return;
        generateGuide(this.store, this.config, job.project_id);
        return;
      }
      case "revalidate": {
        if (!job.project_id) return;
        const project = this.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [job.project_id]);
        if (!project) return;
        const info = gitInfo(project.directory);
        if (info.commit) revalidateProject(this.store, project.id, project.directory, info.commit);
        return;
      }
      case "alias_notes": {
        if (!job.project_id) return;
        await enrichAliases(this.store, this.config, job.project_id, Boolean(payload.force));
        return;
      }
      case "ledger_commit": {
        if (!job.project_id) return;
        flushProjectLedger(this.store, this.config, job.project_id);
        return;
      }
      case "map_refresh": {
        if (!job.project_id) return;
        if (!this.config.map?.enabled) return;
        if (!this.config.map.autoRefresh && !payload.force) return;
        refreshProjectMap(this.store, this.config, job.project_id, Boolean(payload.force));
        return;
      }
      case "rag_index": {
        if (!job.project_id) return;
        indexProjectRag(this.store, this.config, job.project_id);
        return;
      }
      case "graph_rebuild": {
        if (!job.project_id) return;
        if (this.config.rag?.enabled === false || this.config.rag?.indexGraph === false) return;
        rebuildProjectGraph(this.store, this.config, job.project_id);
        return;
      }
      case "semantic_embed": {
        if (!job.project_id) return;
        if (this.config.embeddings.mode !== "semantic-local") return;
        const result = await embedNotesSemantic(this.store, this.config, job.project_id, 8);
        if (result.embedded === 0 && result.failed > 0) throw new Error(result.error ?? "falha_embeddings_semanticos");
        if (result.remaining > 0) this.store.enqueue({ kind: "semantic_embed", projectID: job.project_id, payload: {}, runAfter: now() + 200 });
        return;
      }
      case "specialization_scan": {
        if (!job.project_id) return;
        scanSpecializations(this.store, job.project_id);
        return;
      }
      case "snapshot_refresh": {
        if (!job.project_id) return;
        if (!this.config.snapshot?.enabled) return;
        buildProjectSnapshot(this.store, job.project_id);
        // COR-07: rerun solicitado durante a execução fica imediatamente disponível ao término.
        const ts = now();
        this.store.run(
          `UPDATE jobs SET run_after = CASE WHEN run_after > ? THEN ? ELSE run_after END, updated_at = ?
            WHERE kind = 'snapshot_refresh' AND project_id = ? AND state = 'pendente'`,
          [ts, ts, ts, job.project_id],
        );
        return;
      }
      case "reflect": {
        if (!job.session_id) return;
        await this.reflect(job.session_id, payload.focus ?? "");
        return;
      }
      default:
        throw new Error(`job_desconhecido:${job.kind}`);
    }
  }

  private async reflect(sessionID: string, focus: string): Promise<void> {
    if (!this.config.reflection.enabled) return;
    const session = this.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [sessionID]);
    if (!session) return;
    const project = this.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [session.project_id]);
    if (!project) return;
    if (!isExternalProcessingAllowed(this.config, project.id)) return;
    const blocked = llmBlocked(this.store, this.config);
    if (blocked.blocked) throw new LLMError("llm_bloqueado", { rateLimited: true, retryAfterMs: blocked.until - now() });
    if (auxUsageToday(this.store, this.config).exceeded) return;
    const hits = reflex(this.store, project.id, focus || "estado atual do trabalho", this.config.embeddings.mode === "hash").notes.map((hit) => hit.note);
    const board = this.store.get<{ content: string }>(
      "SELECT content FROM whiteboard WHERE project_id = ? AND session_id = ?",
      [project.id, sessionID],
    );
    const prompt = reflectPrompt(focus, hits, board?.content ?? "");
    const started = now();
    const { text, usage } = await generateText(this.config, prompt, this.store);
    const parsed = (() => {
      try {
        return JSON.parse(text) as { whiteboard?: string };
      } catch {
        return undefined;
      }
    })();
    this.store.run(
      "INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, latency_ms, finish) VALUES(?, ?, ?, ?, 'aux', 'reflect', ?, ?, ?, ?, ?, ?)",
      [
        randomId("call"),
        project.id,
        sessionID,
        started,
        llmProviderName(this.config),
        this.config.llm.modelID,
        usage?.inputTokens ?? Math.ceil(prompt.length / 4),
        usage?.outputTokens ?? Math.ceil(text.length / 4),
        now() - started,
        parsed?.whiteboard ? "ok" : "invalid",
      ],
    );
    if (!parsed?.whiteboard || typeof parsed.whiteboard !== "string") throw new LLMError("resposta_invalida");
    putBoard(this.store, project.id, sessionID, parsed.whiteboard.slice(0, 2000));
  }
}
