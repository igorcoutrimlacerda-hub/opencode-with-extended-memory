import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Config } from "./config.ts";
import type { NoteRow, ProjectRow, SessionRow, SlotRow, Store } from "./db.ts";
import { ensureToken, gitInfo, now, randomId, redact } from "./util.ts";
import { ensureProject, ensureSession, getProject } from "./core/projects.ts";
import { startTurn, endTurn, attention } from "./core/turn.ts";
import { inject, workingState } from "./core/inject.ts";
import { listEpisodes, applyEpisodeLesson } from "./core/episodes.ts";
import { listChecklist, approveChecklist, retireChecklist } from "./core/checklist.ts";
import { exportMarkdown, findForgetCandidates, forgetNotes, saveExplicit } from "./core/notes.ts";
import { searchNotes, searchSlots } from "./core/search.ts";
import { openTasks, updateTask, upsertTask } from "./core/tasks.ts";
import { getBoard, putBoard, clearBoard } from "./core/whiteboard.ts";
import { revalidateProject } from "./core/revalidate.ts";
import { generateGuide, sleepProject } from "./guide.ts";
import type { Worker } from "./jobs.ts";

export interface ApiContext {
  store: Store;
  config: Config;
  worker?: Worker;
}

interface ProjectBody {
  id?: unknown;
  directory?: unknown;
  remote?: unknown;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function bad(res: ServerResponse, message: string): void {
  send(res, 400, { error: message });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function parseUrl(req: IncomingMessage): URL | undefined {
  const host = req.headers.host ?? "127.0.0.1:7099";
  try {
    return new URL(req.url ?? "/", `http://${host}`);
  } catch {
    return undefined;
  }
}

function authOK(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  return header.slice("Bearer ".length) === token;
}

function projectRef(raw: unknown): { id: string; directory: string; remote?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const body = raw as ProjectBody;
  if (typeof body.id !== "string" || !body.id) return undefined;
  if (typeof body.directory !== "string" || !body.directory) return undefined;
  return {
    id: body.id,
    directory: body.directory,
    remote: typeof body.remote === "string" ? body.remote : undefined,
  };
}

function sessionOf(store: Store, sessionID: string, project: ProjectRow): SessionRow {
  return ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
}

function pseudoSlot(store: Store, project: ProjectRow, sessionID: string, text: string): SlotRow {
  const ts = now();
  const id = randomId("slot");
  store.run(
    `INSERT INTO slots(id, project_id, session_id, message_id, turn_index, ts, branch, commit_sha, user_text, created_at)
     VALUES(?, ?, ?, NULL, 0, ?, '', '', ?, ?)`,
    [id, project.id, sessionID, ts, redact(text), ts],
  );
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id])!;
}

function resolveProject(store: Store, raw: unknown): ProjectRow | undefined {
  const ref = projectRef(raw);
  if (ref) return ensureProject(store, ref);
  return undefined;
}

export function createApi(ctx: ApiContext): ReturnType<typeof createServer> {
  const token = ensureToken(ctx.config.tokenFile);
  return createServer(async (req, res) => {
    try {
      const url = parseUrl(req);
      if (!url) {
        bad(res, "url_invalida");
        return;
      }
      if (url.pathname !== "/healthz" && !authOK(req, token)) {
        send(res, 401, { error: "unauthorized" });
        return;
      }

      const method = req.method ?? "GET";
      const path = url.pathname;

      if (method === "GET" && path === "/healthz") {
        send(res, 200, { ok: true, version: "0.3.0" });
        return;
      }

      if (method === "GET" && path === "/v1/status") {
        const blocked = ctx.store.metaJson<{ until?: number; reason?: string }>("llm_state", {});
        const counts = {
          projects: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM projects")?.n ?? 0,
          sessions: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")?.n ?? 0,
          slots: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM slots")?.n ?? 0,
          notes: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE valid = 1")?.n ?? 0,
          hypotheses:
            ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE valid = 1 AND status = 'hipotese'")?.n ?? 0,
          episodes: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM episodes")?.n ?? 0,
          tasks: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE state = 'aberta'")?.n ?? 0,
          pendingJobs: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('pendente','rodando')")?.n ?? 0,
        };
        send(res, 200, {
          ok: true,
          version: "0.3.0",
          db: ctx.config.db,
          llm: {
            enabled: ctx.config.llm.enabled,
            providerID: ctx.config.llm.providerID,
            modelID: ctx.config.llm.modelID,
            blockedUntil: blocked.until && blocked.until > now() ? blocked.until : 0,
            reason: blocked.reason ?? "",
          },
          workerRunning: Boolean(ctx.worker),
          counts,
          lastSleep: Number(ctx.store.metaGet("last_sleep") ?? 0) || null,
        });
        return;
      }

      if (method === "POST" && path === "/v1/turn/start") {
        const body = await readJson(req);
        const project = projectRef(body.project);
        if (!project) return bad(res, "project_invalido");
        const result = startTurn(ctx.store, ctx.config, {
          project,
          sessionID: String(body.sessionID ?? ""),
          slotID: typeof body.slotID === "string" ? body.slotID : undefined,
          messageID: typeof body.messageID === "string" ? body.messageID : undefined,
          text: String(body.text ?? ""),
          branch: typeof body.branch === "string" ? body.branch : undefined,
          commit: typeof body.commit === "string" ? body.commit : undefined,
          ts: typeof body.ts === "number" ? body.ts : undefined,
        });
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/turn/end") {
        const body = await readJson(req);
        const project = projectRef(body.project);
        if (!project) return bad(res, "project_invalido");
        const result = endTurn(ctx.store, ctx.config, {
          project,
          sessionID: String(body.sessionID ?? ""),
          slotID: typeof body.slotID === "string" ? body.slotID : undefined,
          messageID: typeof body.messageID === "string" ? body.messageID : undefined,
          userText: typeof body.userText === "string" ? body.userText : undefined,
          assistantText: typeof body.assistantText === "string" ? body.assistantText : undefined,
          tools: Array.isArray(body.tools) ? (body.tools as never[]) : [],
          branch: typeof body.branch === "string" ? body.branch : undefined,
          commit: typeof body.commit === "string" ? body.commit : undefined,
          ts: typeof body.ts === "number" ? body.ts : undefined,
          checklistIDs: Array.isArray(body.checklistIDs) ? (body.checklistIDs as string[]) : undefined,
          failed: Boolean(body.failed),
        });
        ctx.worker?.poke();
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/inject") {
        const body = await readJson(req);
        const project = resolveProject(ctx.store, body.project);
        if (!project) return bad(res, "project_invalido");
        const sessionID = String(body.sessionID ?? "");
        if (!sessionID) return bad(res, "session_invalido");
        const session = sessionOf(ctx.store, sessionID, project);
        const slotID = typeof body.slotID === "string" ? body.slotID : "";
        const slot = slotID ? ctx.store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]) : undefined;
        const query = typeof body.query === "string" ? body.query : (slot?.user_text ?? "");
        let reflexNoteIDs: string[] = [];
        if (slot) {
          try {
            const parsed = JSON.parse(slot.reflex_json) as string[];
            if (Array.isArray(parsed)) reflexNoteIDs = parsed;
          } catch {
            reflexNoteIDs = [];
          }
        }
        if (reflexNoteIDs.length === 0 && query) {
          reflexNoteIDs = searchNotes(ctx.store, {
            projectID: project.id,
            query,
            includeHypotheses: true,
            includeGlobal: true,
            limit: 12,
          }).map((hit) => hit.note.id);
        }
        const info = gitInfo(project.directory);
        const result = inject(
          ctx.store,
          {
            project,
            session,
            slot,
            reflexNoteIDs,
            query,
            head: info.commit,
            hybrid: ctx.config.embeddings.mode === "hash" && Boolean(body.hybrid),
            attention: typeof body.attention === "string" ? body.attention : undefined,
          },
          ctx.config,
        );
        send(res, 200, { ...result, slotID, projectID: project.id });
        return;
      }

      if (method === "POST" && path === "/v1/attention") {
        const body = await readJson(req);
        const project = projectRef(body.project);
        if (!project) return bad(res, "project_invalido");
        const result = attention(ctx.store, ctx.config, {
          project,
          sessionID: String(body.sessionID ?? ""),
          signal: String(body.signal ?? "manual"),
          query: String(body.query ?? ""),
        });
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/search") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const query = String(body.query ?? "");
        const hits = searchNotes(ctx.store, {
          projectID,
          query,
          type: typeof body.type === "string" ? (body.type as never) : undefined,
          includeHypotheses: body.includeHypotheses !== false,
          includeGlobal: body.includeGlobal !== false,
          limit: typeof body.limit === "number" ? body.limit : 20,
          hybrid: Boolean(body.hybrid),
        });
        send(res, 200, {
          notes: hits.map((hit) => ({
            id: hit.note.id,
            type: hit.note.type,
            status: hit.note.status,
            statement: hit.note.statement,
            evidence: hit.note.evidence,
            evidence_type: hit.note.evidence_type,
            files: ctx.store.all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ?", [hit.note.id]).map((row) => row.path),
            score: Number(hit.score.toFixed(4)),
          })),
          slots: searchSlots(ctx.store, projectID, query, 10).map((slot) => ({
            id: slot.id,
            session_id: slot.session_id,
            ts: slot.ts,
            user_text: slot.user_text.slice(0, 500),
            assistant_text: slot.assistant_text.slice(0, 500),
          })),
        });
        return;
      }

      if (method === "GET" && path === "/v1/notes") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const query = url.searchParams.get("query") ?? "";
        const limit = Math.min(200, Number(url.searchParams.get("limit") ?? 100) || 100);
        const rows = query
          ? searchNotes(ctx.store, { projectID, query, includeHypotheses: true, includeGlobal: true, limit }).map((hit) => hit.note)
          : ctx.store.all<NoteRow>(
              "SELECT * FROM notes WHERE project_id = ? AND valid = 1 ORDER BY status, importance DESC, updated_at DESC LIMIT ?",
              [projectID, limit],
            );
        send(res, 200, {
          notes: rows.map((note) => ({
            ...note,
            files: ctx.store.all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ?", [note.id]).map((row) => row.path),
          })),
        });
        return;
      }

      if (method === "GET" && path === "/v1/slots") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const limit = Math.min(200, Number(url.searchParams.get("limit") ?? 30) || 30);
        const rows = ctx.store.all<SlotRow>(
          "SELECT * FROM slots WHERE project_id = ? ORDER BY ts DESC LIMIT ?",
          [projectID, limit],
        );
        send(res, 200, { slots: rows });
        return;
      }

      if (method === "POST" && path === "/v1/remember") {
        const body = await readJson(req);
        const project = resolveProject(ctx.store, body.project);
        if (!project) return bad(res, "project_invalido");
        const sessionID = String(body.sessionID ?? "manual");
        sessionOf(ctx.store, sessionID, project);
        const text = String(body.text ?? "").trim();
        if (!text) return bad(res, "texto_vazio");
        const slot = pseudoSlot(ctx.store, project, sessionID, text);
        const saved = saveExplicit(
          ctx.store,
          project,
          slot,
          text,
          { type: typeof body.type === "string" ? (body.type as never) : undefined, scope: body.scope === "global" ? "global" : undefined },
          ctx.config.embeddings,
        );
        send(res, 200, saved);
        return;
      }

      if (method === "POST" && path === "/v1/forget") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const query = String(body.query ?? "");
        const noteIDs = Array.isArray(body.noteIDs) ? (body.noteIDs as string[]) : undefined;
        const candidates = noteIDs ?? findForgetCandidates(ctx.store, projectID, query, 10).map((note) => note.id);
        if (body.confirm === true) {
          send(res, 200, forgetNotes(ctx.store, projectID, candidates, { removeTurns: Boolean(body.removeTurns) }));
          return;
        }
        const preview = candidates
          .map((id) => ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id]))
          .filter((note): note is NoteRow => Boolean(note))
          .map((note) => ({ id: note.id, type: note.type, status: note.status, statement: note.statement }));
        send(res, 200, { preview: true, candidates: preview });
        return;
      }

      if (method === "GET" && path === "/v1/tasks") {
        const projectID = url.searchParams.get("projectID") ?? "";
        send(res, 200, { tasks: openTasks(ctx.store, projectID, 100) });
        return;
      }

      if (method === "POST" && path === "/v1/tasks") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        if (!projectID) return bad(res, "projectID_obrigatorio");
        if (body.action === "update" || body.id) {
          const updated = updateTask(ctx.store, projectID, {
            id: typeof body.id === "string" ? body.id : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
            state: typeof body.state === "string" ? body.state : undefined,
            next_steps: typeof body.next_steps === "string" ? body.next_steps : undefined,
          });
          send(res, 200, { task: updated ?? null });
          return;
        }
        const title = String(body.title ?? "").trim();
        if (!title) return bad(res, "titulo_obrigatorio");
        const task = upsertTask(ctx.store, projectID, {
          title,
          state: body.state === "concluida" || body.state === "descartada" ? body.state : "aberta",
          next_steps: typeof body.next_steps === "string" ? body.next_steps : undefined,
          detail: typeof body.detail === "string" ? body.detail : undefined,
        });
        send(res, 200, { task });
        return;
      }

      if (method === "GET" && path === "/v1/episodes") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const episodes = listEpisodes(ctx.store, projectID, 100);
        send(res, 200, { episodes });
        return;
      }

      if (method === "POST" && path === "/v1/episodes/consolidate") {
        const body = await readJson(req);
        const episodes = listEpisodes(ctx.store, String(body.projectID ?? ""), 50);
        let queued = 0;
        for (const episode of episodes) {
          if (episode.state === "consolidado") continue;
          ctx.store.enqueue({ kind: "extract_episode", projectID: episode.project_id, payload: { episodeID: episode.id } });
          queued++;
        }
        ctx.worker?.poke();
        send(res, 200, { queued });
        return;
      }

      if (method === "POST" && path === "/v1/episodes/apply") {
        const body = await readJson(req);
        const result = applyEpisodeLesson(ctx.store, String(body.episodeID ?? ""), {
          goal: typeof body.goal === "string" ? body.goal : undefined,
          outcome: typeof body.outcome === "string" ? body.outcome : undefined,
          symptom: typeof body.symptom === "string" ? body.symptom : undefined,
          lesson: typeof body.lesson === "string" ? body.lesson : undefined,
          conditions: typeof body.conditions === "string" ? body.conditions : undefined,
          evidence: typeof body.evidence === "string" ? body.evidence : undefined,
          trigger: typeof body.trigger === "string" ? body.trigger : undefined,
          instruction: typeof body.instruction === "string" ? body.instruction : undefined,
        });
        send(res, 200, result);
        return;
      }

      if (method === "GET" && path === "/v1/checklist") {
        send(res, 200, { items: listChecklist(ctx.store, url.searchParams.get("projectID") ?? "") });
        return;
      }

      if (method === "POST" && path === "/v1/checklist/approve") {
        const body = await readJson(req);
        send(res, 200, { item: approveChecklist(ctx.store, String(body.id ?? "")) });
        return;
      }

      if (method === "POST" && path === "/v1/checklist/retire") {
        const body = await readJson(req);
        send(res, 200, { retired: retireChecklist(ctx.store, String(body.id ?? "")) });
        return;
      }

      if (method === "GET" && path === "/v1/whiteboard") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const sessionID = url.searchParams.get("sessionID") ?? "";
        send(res, 200, { board: getBoard(ctx.store, projectID, sessionID) ?? null });
        return;
      }

      if (method === "POST" && path === "/v1/whiteboard") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const sessionID = String(body.sessionID ?? "");
        if (body.clear === true) {
          clearBoard(ctx.store, projectID, sessionID);
          send(res, 200, { cleared: true });
          return;
        }
        send(res, 200, putBoard(ctx.store, projectID, sessionID, String(body.content ?? "")));
        return;
      }

      if (method === "POST" && path === "/v1/sleep/run") {
        const body = await readJson(req);
        send(res, 200, sleepProject(ctx.store, ctx.config, String(body.projectID ?? "")));
        return;
      }

      if (method === "POST" && path === "/v1/guide/refresh") {
        const body = await readJson(req);
        send(res, 200, generateGuide(ctx.store, ctx.config, String(body.projectID ?? "")));
        return;
      }

      if (method === "POST" && path === "/v1/compact") {
        const body = await readJson(req);
        send(res, 200, {
          text: workingState(ctx.store, String(body.projectID ?? ""), String(body.sessionID ?? "")),
        });
        return;
      }

      if (method === "POST" && path === "/v1/revalidate") {
        const body = await readJson(req);
        const project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [String(body.projectID ?? "")]);
        if (!project) return bad(res, "projeto_inexistente");
        if (body.run === true) {
          const info = gitInfo(project.directory);
          send(res, 200, info.commit ? revalidateProject(ctx.store, project.id, project.directory, info.commit) : { checked: 0, stale: 0 });
          return;
        }
        ctx.store.enqueue({ kind: "revalidate", projectID: project.id, payload: {} });
        ctx.worker?.poke();
        send(res, 200, { queued: true });
        return;
      }

      if (method === "POST" && path === "/v1/telemetry") {
        const body = await readJson(req);
        const usage = (body.tokens as Record<string, unknown> | undefined) ?? {};
        const cache = (usage.cache as Record<string, unknown> | undefined) ?? {};
        const sessionID = String(body.sessionID ?? "");
        let projectID = typeof body.projectID === "string" ? body.projectID : "";
        if (!projectID && sessionID) {
          projectID = ctx.store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", [sessionID])?.project_id ?? "";
        }
        const id =
          typeof body.id === "string" && body.id
            ? body.id
            : `${String(body.kind ?? "primary")}_${sessionID}_${String(body.messageID ?? randomId("evt"))}`;
        ctx.store.run(
          `INSERT OR REPLACE INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model,
              input_tokens, output_tokens, reasoning_tokens, cache_read, cache_write, cost_usd, latency_ms, finish)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            projectID || null,
            sessionID || null,
            typeof body.ts === "number" ? body.ts : now(),
            String(body.kind ?? "primary"),
            String(body.source ?? "step"),
            String(body.providerID ?? ""),
            String(body.modelID ?? ""),
            Number(usage.input ?? 0) || 0,
            Number(usage.output ?? 0) || 0,
            Number(usage.reasoning ?? 0) || 0,
            Number(cache.read ?? 0) || 0,
            Number(cache.write ?? 0) || 0,
            Number(body.cost ?? 0) || 0,
            typeof body.latencyMs === "number" ? body.latencyMs : null,
            String(body.finish ?? ""),
          ],
        );
        send(res, 200, { ok: true });
        return;
      }

      if (method === "GET" && path === "/v1/stats") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const since = now() - 30 * 86_400_000;
        const byType = ctx.store.all<{ type: string; status: string; n: number }>(
          "SELECT type, status, COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1 GROUP BY type, status",
          [projectID],
        );
        const tokens = ctx.store.get<{
          calls: number;
          input: number;
          output: number;
          cache_read: number;
          cost: number;
        }>(
          `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
                  COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cost_usd),0) AS cost
             FROM model_calls WHERE project_id = ? AND ts >= ?`,
          [projectID, since],
        );
        const aux = ctx.store.get<{ calls: number; input: number; output: number }>(
          `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output
             FROM model_calls WHERE project_id = ? AND kind = 'aux' AND ts >= ?`,
          [projectID, since],
        );
        const totalInput = (tokens?.input ?? 0) + (tokens?.cache_read ?? 0);
        send(res, 200, {
          projectID,
          windowDays: 30,
          notes: byType,
          totals: {
            notes: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectID])?.n ?? 0,
            hypotheses:
              ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1 AND status = 'hipotese'", [
                projectID,
              ])?.n ?? 0,
            episodes: ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM episodes WHERE project_id = ?", [projectID])?.n ?? 0,
            openTasks:
              ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND state = 'aberta'", [projectID])?.n ?? 0,
            checklistActive:
              ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM checklist WHERE project_id = ? AND status = 'ativa'", [projectID])?.n ??
              0,
          },
          model: {
            calls: tokens?.calls ?? 0,
            inputTokens: tokens?.input ?? 0,
            outputTokens: tokens?.output ?? 0,
            cacheRead: tokens?.cache_read ?? 0,
            cacheHitRate: totalInput > 0 ? Number(((tokens?.cache_read ?? 0) / totalInput).toFixed(3)) : 0,
            costUSD: Number((tokens?.cost ?? 0).toFixed(6)),
          },
          auxiliary: {
            calls: aux?.calls ?? 0,
            inputTokens: aux?.input ?? 0,
            outputTokens: aux?.output ?? 0,
          },
          jobs: ctx.store.all<{ state: string; n: number }>("SELECT state, COUNT(*) AS n FROM jobs GROUP BY state"),
          lastSleep: Number(ctx.store.metaGet("last_sleep") ?? 0) || null,
        });
        return;
      }

      if (method === "GET" && path === "/v1/export") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const markdown = exportMarkdown(ctx.store, projectID);
        send(res, 200, { markdown });
        return;
      }

      if (method === "GET" && path === "/v1/discard") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const rows = ctx.store.all<{ ts: number; reason: string; payload: string }>(
          "SELECT ts, reason, payload FROM discard_log WHERE project_id = ? ORDER BY ts DESC LIMIT 100",
          [projectID],
        );
        send(res, 200, {
          discards: rows.map((row) => ({ ...row, payload: redact(row.payload).slice(0, 500) })),
        });
        return;
      }

      send(res, 404, { error: "not_found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("JSON") || message.includes("Unexpected token")) {
        bad(res, "json_invalido");
        return;
      }
      send(res, 500, { error: redact(message).slice(0, 500) });
    }
  });
}
