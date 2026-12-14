import type { Config } from "./config.ts";
import { type JobRow, type ProjectRow, type SessionRow, type Store } from "./db.ts";
import { clip, now, randomId } from "./util.ts";
import { reflex } from "./core/search.ts";
import { putBoard } from "./core/whiteboard.ts";
import { revalidateProject } from "./core/revalidate.ts";
import { extractEpisode, extractTurn } from "./extraction.ts";
import { generateGuide, sleepProject } from "./guide.ts";
import { generateText, LLMError, llmBlocked, markLLMBlocked, reflectPrompt } from "./llm.ts";
import { gitInfo } from "./util.ts";

const MAX_ATTEMPTS = 6;
const BASE_DELAY = 30_000;

interface Payload {
  slotID?: string;
  episodeID?: string;
  projectID?: string;
  sessionID?: string;
  focus?: string;
}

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
      for (let i = 0; i < 4; i++) {
        const job = this.store.get<JobRow>(
          "SELECT * FROM jobs WHERE state = 'pendente' AND run_after <= ? ORDER BY run_after LIMIT 1",
          [now()],
        );
        if (!job) break;
        this.store.run("UPDATE jobs SET state = 'rodando', updated_at = ? WHERE id = ?", [now(), job.id]);
        await this.runJob(job);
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
      this.store.run("UPDATE jobs SET state = 'concluido', updated_at = ? WHERE id = ?", [now(), job.id]);
    } catch (error) {
      const failure = error as Error;
      const attempts = job.attempts + 1;
      let delay = backoff(attempts);
      if (failure instanceof LLMError) {
        if (failure.rateLimited) {
          delay = Math.max(delay, failure.retryAfterMs ?? 30 * 60_000);
          markLLMBlocked(this.store, now() + delay, failure.message);
        }
        if (!failure.rateLimited && attempts >= MAX_ATTEMPTS) {
          this.store.run(
            "UPDATE jobs SET state = 'falhou', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?",
            [attempts, clip(failure.message, 500), now(), job.id],
          );
          this.store.run(
            "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'job_falhou', ?)",
            [randomId("disc"), job.project_id, job.session_id, now(), JSON.stringify({ kind: job.kind, error: failure.message })],
          );
          return;
        }
      }
      this.store.run(
        "UPDATE jobs SET state = 'pendente', attempts = ?, run_after = ?, last_error = ?, updated_at = ? WHERE id = ?",
        [attempts, now() + delay, clip(failure.message, 500), now(), job.id],
      );
    }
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
    const blocked = llmBlocked(this.store);
    if (blocked.blocked) throw new LLMError("llm_bloqueado", { rateLimited: true, retryAfterMs: blocked.until - now() });
    const hits = reflex(this.store, project.id, focus || "estado atual do trabalho").notes.map((hit) => hit.note);
    const board = this.store.get<{ content: string }>(
      "SELECT content FROM whiteboard WHERE project_id = ? AND session_id = ?",
      [project.id, sessionID],
    );
    const { text } = await generateText(this.config, reflectPrompt(focus, hits, board?.content ?? ""));
    const parsed = (() => {
      try {
        return JSON.parse(text) as { whiteboard?: string };
      } catch {
        return undefined;
      }
    })();
    if (!parsed?.whiteboard || typeof parsed.whiteboard !== "string") throw new LLMError("resposta_invalida");
    putBoard(this.store, project.id, sessionID, parsed.whiteboard.slice(0, 2000));
  }
}
