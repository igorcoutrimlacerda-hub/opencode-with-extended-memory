import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Config } from "./config.ts";
// Config is also used by projectRepoDirForResponse helper below.
import type { NoteRow, ProjectRow, SessionRow, SlotRow, Store } from "./db.ts";
import { ensureToken, estimateTokens, gitInfo, now, randomId, redact } from "./util.ts";
import { auditSecurity, issueWriteCapability, verifyWriteCapability, type Permission } from "./auth.ts";
import { assertSessionProject, ensureProject, ensureSession, getProject } from "./core/projects.ts";
import { embedNotesSemantic, ensureQueryEmbedding } from "./core/embeddings.ts";
import { describeDataDestinations } from "./core/privacy.ts";
import { startTurn, endTurn, attention } from "./core/turn.ts";
import { inject, workingState } from "./core/inject.ts";
import { listEpisodes, applyEpisodeLesson } from "./core/episodes.ts";
import { listChecklist, approveChecklist, retireChecklist } from "./core/checklist.ts";
import { archiveNotes, exportMarkdown, findForgetCandidates, forgetNotes, purgeNotes, restoreNotes, saveExplicit } from "./core/notes.ts";
import { searchNotes, searchSlots } from "./core/search.ts";
import { openTasks, updateTask, upsertTask } from "./core/tasks.ts";
import { getBoard, putBoard, clearBoard } from "./core/whiteboard.ts";
import { revalidateProject } from "./core/revalidate.ts";
import { addPlanStep, createPlan, getPlan, listPlans, nextPlanStep, recordPlanResult, setPlanCheckpoint, updatePlan, updatePlanStep } from "./core/plans.ts";
import { generateGuide, sleepProject } from "./guide.ts";
import { flushProjectLedger, restoreFromLedger, syncFromGit } from "./ledger.ts";
import { recordLedgerEvent } from "./ledger-events.ts";
import { getModuleMap, getProjectMap, listModuleMaps, refreshProjectMap } from "./maps.ts";
import { retrieveMultiRag } from "./rag/orchestrator.ts";
import { agentContext, normalizeAgentRole } from "./agents.ts";
import { demoteSpecialization, listSpecializations, promoteSpecialization, specializationCandidates } from "./core/specializations.ts";
import {
  acquirePlanLease,
  releasePlanLease,
  recordToolEvidence,
  startPlanStep,
  verifyStepAcceptance,
} from "./core/orchestration.ts";
import { listRagChannelStats } from "./rag/telemetry.ts";
import { indexProjectRag } from "./indexing/indexer.ts";
import { graphStats, rebuildProjectGraph } from "./graph.ts";
import { auxUsageToday, llmBlocked, llmProviderName } from "./llm.ts";
import { maybeEnqueueAliasJob } from "./semantic.ts";
import { buildProjectSnapshot, getLatestSnapshot, getModuleSnapshot, renderSnapshotMarkdown } from "./snapshot.ts";
import { buildMetacognitionReport, renderMetacognitionText } from "./metacognition.ts";
import {
  ackAttentionSignal,
  exploreAttention,
  getAttentionCalibration,
  getAttentionState,
  listAttentionSignals,
  scanAttentionSignals,
  listAttentionCandidates,
  listAttentionDecisions,
  listTaskSnapshots,
  observeAttention,
  reassessAttention,
  resumeAttention,
  selectAttention,
  suspendAttention,
} from "./core/attention.ts";
import { listMemoryOutcomes, listMemoryUtility } from "./core/outcomes.ts";
import {
  declareStrategyApplication,
  createStrategy,
  listStrategies,
  listStrategyTracking,
  recommendStrategies,
  retireStrategy,
  selectStrategyForStep,
  validateStrategy,
} from "./core/strategies.ts";
import { projectRepoDir } from "./ledger.ts";
import { backupDatabase, verifyBackup } from "./core/backup.ts";
import type { Worker } from "./jobs.ts";

function projectRepoDirForResponse(config: Config, projectID: string): string {
  return projectID ? projectRepoDir(config, projectID) : "";
}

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

const PATH_VALIDATION_ERRORS = new Set([
  "caminho_fora_do_repositorio",
  "projectID_invalido",
  "backup_destino_invalido",
  "backup_caminho_invalido",
  "guide_caminho_invalido",
]);

/** Converte erros de validação de caminho em 400 com código; retorna false se não for um deles. */
function sendPathValidationError(res: ServerResponse, error: unknown): boolean {
  const code = error instanceof Error ? error.message : String(error);
  if (!PATH_VALIDATION_ERRORS.has(code)) return false;
  send(res, 400, { error: code });
  return true;
}

const bodyCache = new WeakMap<IncomingMessage, Promise<Record<string, unknown>>>();

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const cached = bodyCache.get(req);
  if (cached) return cached;
  const parsed = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  })();
  bodyCache.set(req, parsed);
  return parsed;
}

function parseUrl(req: IncomingMessage): URL | undefined {
  const host = req.headers.host ?? "127.0.0.1:7099";
  try {
    return new URL(req.url ?? "/", `http://${host}`);
  } catch {
    return undefined;
  }
}

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * COR-10: parser único para ?limit= (e equivalentes numéricos de paginação).
 * - ausente/vazio/NaN/Infinity → default (def)
 * - <= 0 (negativo ou zero) → piso 1 (evita SQLite LIMIT -1 = ilimitado)
 * - acima do teto → teto (max, limitado a 200)
 * - fracionário → truncado para inteiro
 */
export function parseLimit(raw: string | null | undefined, def = 100, max = 200): number {
  const ceiling = Math.min(200, Math.max(1, Math.trunc(max) || 1));
  const fallback = Math.min(ceiling, Math.max(1, Math.trunc(def) || 1));
  if (raw === null || raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  const value = Math.trunc(parsed);
  if (value < 1) return 1;
  return Math.min(ceiling, value);
}

function authOK(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  return safeEqualText(header.slice("Bearer ".length), token);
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

type PostRoutePolicy =
  | { kind: "public-auth" }
  | { kind: "read" }
  | {
      kind: "scoped";
      permission?: Permission;
      permissions?: readonly Permission[];
      /** Exige e compara o escopo declarado no corpo/query com a capability. */
      scope?: "project-session" | "project";
      /** /v1/evidence: corpo precisa de tool/status válidos e sessão já existente no projeto. */
      evidence?: boolean;
    };

/**
 * Matriz explícita de autorização para rotas POST.
 * - public-auth: bearer token + validação própria (emissão de capability).
 * - read: somente bearer token (contexto/leitura; nunca grava memória/evidência/backup).
 * - scoped: bearer token + x-memd-capability válida, vinculada a projeto/sessão, com permissão exigida.
 * Rotas POST ausentes da matriz são negadas por padrão (403).
 */
export const POST_ROUTE_POLICY: Readonly<Record<string, PostRoutePolicy>> = {
  "/v1/capability/issue": { kind: "public-auth" },

  // Contexto/leitura: não aceitam escrita de memória, evidência ou backup.
  "/v1/inject": { kind: "read" },
  "/v1/search": { kind: "read" },

  // Evidência e backup têm permissões próprias.
  "/v1/evidence": { kind: "scoped", permission: "evidence:append", scope: "project-session", evidence: true },
  "/v1/backup": { kind: "scoped", permission: "backup:create" },
  "/v1/backup/verify": { kind: "scoped", permission: "backup:create" },

  // Turnos e escrita de memória/contexto mutável.
  "/v1/turn/start": { kind: "scoped", permission: "memory:write", scope: "project-session" },
  "/v1/turn/end": { kind: "scoped", permission: "memory:write", scope: "project-session" },
  "/v1/remember": { kind: "scoped", permission: "memory:write", scope: "project-session" },
  "/v1/attention": { kind: "scoped", permission: "memory:write", scope: "project-session" },
  "/v1/telemetry": { kind: "scoped", permission: "memory:write", scope: "project-session" },
  "/v1/compact": { kind: "scoped", permission: "memory:write", scope: "project-session" },
  "/v1/rag/retrieve": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/rag/feedback": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/rag/index": { kind: "scoped", permission: "memory:write", scope: "project" },

  // Notas e esquecimento.
  "/v1/notes/restore": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/notes/archive": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/forget": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/notes/purge": {
    kind: "scoped",
    permissions: ["notes:purge", "ledger:admin"],
    scope: "project",
  },

  // Tarefas, episódios, checklist, quadro e manutenção.
  "/v1/tasks": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/episodes/consolidate": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/episodes/apply": { kind: "scoped", permission: "memory:write" },
  "/v1/checklist/approve": { kind: "scoped", permission: "memory:write" },
  "/v1/checklist/retire": { kind: "scoped", permission: "memory:write" },
  "/v1/whiteboard": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/sleep/run": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/aliases/backfill": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/guide/refresh": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/revalidate": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/graph/rebuild": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/embeddings/refresh": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/map/refresh": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/snapshot/refresh": { kind: "scoped", permission: "memory:write", scope: "project" },

  // Planos.
  "/v1/plans": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/update": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/step": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/checkpoint": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/verify": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/lease": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/release": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/start": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/plans/result": { kind: "scoped", permission: "memory:write", scope: "project" },

  // Estratégias e especializações.
  "/v1/strategies": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/strategies/select": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/strategies/apply": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/strategies/validate": { kind: "scoped", permission: "memory:write" },
  "/v1/strategies/retire": { kind: "scoped", permission: "memory:write" },
  "/v1/agent/specializations/promote": { kind: "scoped", permission: "memory:write", scope: "project" },
  "/v1/agent/specializations/demote": { kind: "scoped", permission: "memory:write", scope: "project" },

  // Ledger Git (permissão administrativa própria).
  "/v1/ledger/commit": { kind: "scoped", permission: "ledger:admin", scope: "project" },
  "/v1/ledger/pull": { kind: "scoped", permission: "ledger:admin", scope: "project" },
  "/v1/ledger/restore": { kind: "scoped", permission: "ledger:admin", scope: "project" },
};

function resolvePostPolicy(path: string): PostRoutePolicy | undefined {
  const exact = POST_ROUTE_POLICY[path];
  if (exact) return exact;
  // Ações de foco (scan/observe/select/reassess/suspend/resume/explore/signals/ack) mutam estado de atenção.
  if (path.startsWith("/v1/focus/")) return { kind: "scoped", permission: "memory:write" };
  return undefined;
}

const VALID_EVIDENCE_STATUSES = new Set(["completed", "error", "running", "streaming"]);

/** Extrai o escopo explícito (projeto/sessão) da requisição para vincular a write capability. */
function extractScope(
  _method: string,
  _path: string,
  url: URL,
  body: Record<string, unknown>,
): { projectID?: string; sessionID?: string } {
  const project =
    body.project && typeof body.project === "object" ? (body.project as Record<string, unknown>) : undefined;
  const projectIDFromBody =
    typeof project?.id === "string" && project.id.trim()
      ? project.id.trim()
      : typeof body.projectID === "string" && body.projectID.trim()
        ? body.projectID.trim()
        : undefined;
  const sessionIDFromBody =
    typeof body.sessionID === "string" && body.sessionID.trim() ? body.sessionID.trim() : undefined;
  const projectID = projectIDFromBody ?? (url.searchParams.get("projectID")?.trim() || undefined);
  const sessionID = sessionIDFromBody ?? (url.searchParams.get("sessionID")?.trim() || undefined);
  return { projectID, sessionID };
}

const CAPABILITY_ISSUE_WINDOW_MS = 60_000;
const CAPABILITY_ISSUE_MAX_PER_WINDOW = 20;

export function createApi(ctx: ApiContext): ReturnType<typeof createServer> {
  const token = ensureToken(ctx.config.tokenFile);
  const issueAttempts = new Map<string, number[]>();
  const allowCapabilityIssue = (key: string): boolean => {
    const ts = Date.now();
    const recent = (issueAttempts.get(key) ?? []).filter((at) => ts - at < CAPABILITY_ISSUE_WINDOW_MS);
    if (recent.length >= CAPABILITY_ISSUE_MAX_PER_WINDOW) {
      issueAttempts.set(key, recent);
      return false;
    }
    recent.push(ts);
    issueAttempts.set(key, recent);
    return true;
  };
  const refreshSnapshotNow = (projectID: string): void => {
    if (!projectID || !ctx.config.snapshot?.enabled) return;
    try {
      buildProjectSnapshot(ctx.store, projectID);
    } catch {
      // snapshot é derivado; nunca deve derrubar a mutação principal
    }
  };
  return createServer(async (req, res) => {
    let method = "";
    let path = "";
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

      method = req.method ?? "GET";
      path = url.pathname;

      if (method === "POST" && path === "/v1/capability/issue") {
        const body = await readJson(req);
        const remoteIP = req.socket.remoteAddress ?? "";
        const rateKey = `${typeof body.sessionID === "string" ? body.sessionID : ""}:${remoteIP}`;
        if (!allowCapabilityIssue(rateKey)) {
          auditSecurity(ctx.config, {
            kind: "capability_denied",
            error: "capability_rate_limited",
            agent: body.agent ?? "",
            sessionID: body.sessionID ?? "",
            ip: remoteIP,
          });
          send(res, 429, { error: "capability_rate_limited" });
          return;
        }
        const result = issueWriteCapability({
          sessionID: typeof body.sessionID === "string" ? body.sessionID : "",
          agent: typeof body.agent === "string" ? body.agent : undefined,
          projectID: typeof body.projectID === "string" ? body.projectID : undefined,
          parentID: typeof body.parentID === "string" && body.parentID ? body.parentID : null,
          store: ctx.store,
        });
        if (!result.ok) {
          auditSecurity(ctx.config, {
            kind: "capability_denied",
            error: result.error,
            agent: body.agent ?? "",
            sessionID: body.sessionID ?? "",
          });
          send(res, 403, { error: result.error });
          return;
        }
        auditSecurity(ctx.config, {
          kind: "capability_issued",
          agent: body.agent,
          sessionID: body.sessionID ?? "",
          projectID: body.projectID ?? "",
        });
        send(res, 200, result);
        return;
      }

      if (method === "POST") {
        const policy = resolvePostPolicy(path);
        if (!policy) {
          auditSecurity(ctx.config, {
            kind: "route_denied",
            error: "rota_post_nao_permitida",
            method,
            path,
            agent: req.headers["x-memd-agent"] ?? "",
          });
          send(res, 403, { error: "rota_post_nao_permitida" });
          return;
        }
        if (policy.kind === "scoped") {
          const rawHeader = req.headers["x-memd-capability"];
          const capabilityToken = typeof rawHeader === "string" ? rawHeader : undefined;
          const baseCapability = verifyWriteCapability(capabilityToken, { store: ctx.store });
          if (!baseCapability) {
            auditSecurity(ctx.config, {
              kind: "write_denied",
              method,
              path,
              agent: req.headers["x-memd-agent"] ?? "",
            });
            send(res, 403, { error: "escrita_nao_autorizada" });
            return;
          }
          const body = await readJson(req);
          const scope = extractScope(method, path, url, body);
          const requiredPermissions: readonly Permission[] =
            policy.permissions ?? (policy.permission ? [policy.permission] : []);
          const scopeComplete =
            (policy.scope !== "project-session" || Boolean(scope.projectID && scope.sessionID)) &&
            (policy.scope !== "project" || Boolean(scope.projectID));
          let capability = scopeComplete
            ? verifyWriteCapability(capabilityToken, { ...scope, store: ctx.store })
            : undefined;
          let deniedPermission: Permission | undefined;
          if (capability) {
            for (const permission of requiredPermissions) {
              capability = verifyWriteCapability(capabilityToken, { ...scope, permission, store: ctx.store });
              if (!capability) {
                deniedPermission = permission;
                break;
              }
            }
          }
          if (!capability) {
            const scopeValid = Boolean(scopeComplete && verifyWriteCapability(capabilityToken, { ...scope, store: ctx.store }));
            const error = scopeValid ? "capability_permissao_negada" : "capability_escopo_invalido";
            auditSecurity(ctx.config, {
              kind: "write_denied",
              error,
              method,
              path,
              agent: req.headers["x-memd-agent"] ?? "",
              capabilityProjectID: baseCapability.projectID,
              capabilitySessionID: baseCapability.sessionID,
              requestProjectID: scope.projectID ?? "",
              requestSessionID: scope.sessionID ?? "",
              permission: deniedPermission ?? requiredPermissions.join(","),
            });
            send(res, 403, { error });
            return;
          }
          if (policy.evidence) {
            const projectID = scope.projectID ?? "";
            const sessionID = scope.sessionID ?? "";
            const sessionRow = ctx.store.get<{ project_id: string }>(
              "SELECT project_id FROM sessions WHERE id = ?",
              [sessionID],
            );
            if (!sessionRow || sessionRow.project_id !== projectID) {
              auditSecurity(ctx.config, {
                kind: "write_denied",
                error: "sessao_inexistente_no_projeto",
                method,
                path,
                agent: req.headers["x-memd-agent"] ?? "",
                capabilityProjectID: baseCapability.projectID,
                capabilitySessionID: baseCapability.sessionID,
                requestProjectID: projectID,
                requestSessionID: sessionID,
              });
              send(res, 403, { error: "capability_escopo_invalido" });
              return;
            }
            const tool = typeof body.tool === "string" ? body.tool.trim() : "";
            const status = typeof body.status === "string" ? body.status.trim() : "";
            if (!tool) {
              send(res, 400, { error: "tool_obrigatorio" });
              return;
            }
            if (!VALID_EVIDENCE_STATUSES.has(status)) {
              send(res, 400, { error: "status_invalido" });
              return;
            }
          }
        }
      }

      if (method === "GET" && path === "/healthz") {
        send(res, 200, { ok: true, version: "0.3.0" });
        return;
      }

      if (method === "GET" && path === "/v1/privacy") {
        const projectID = url.searchParams.get("projectID") ?? undefined;
        send(res, 200, describeDataDestinations(ctx.config, projectID));
        return;
      }

      if (method === "GET" && path === "/v1/status") {
        const blocked = llmBlocked(ctx.store, ctx.config);
        const auxUsage = auxUsageToday(ctx.store, ctx.config);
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
        const tsNow = now();
        const pendingLedger = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_events WHERE status = 'pendente'")?.n ?? 0;
        const oldestPendingLedger = ctx.store.get<{ ts: number }>("SELECT MIN(ts) AS ts FROM ledger_events WHERE status = 'pendente'");
        const oldestPendingLedgerTs = typeof oldestPendingLedger?.ts === "number" ? oldestPendingLedger.ts : null;
        const lastCommitRow = ctx.store.get<{ ts: number }>("SELECT ts FROM ledger_commits ORDER BY ts DESC LIMIT 1");
        const lastProgressRow = ctx.store.get<{ ts: number }>("SELECT MAX(updated_at) AS ts FROM ledger_events WHERE status = 'commitado'");
        const lastCommitTs = typeof lastCommitRow?.ts === "number" ? lastCommitRow.ts : null;
        const lastProgressTs = typeof lastProgressRow?.ts === "number" ? lastProgressRow.ts : lastCommitTs;
        send(res, 200, {
          ok: true,
          version: "0.3.0",
          db: ctx.config.db,
          llm: {
            enabled: ctx.config.llm.enabled,
            provider: ctx.config.llm.provider,
            providerID: llmProviderName(ctx.config),
            modelID: ctx.config.llm.modelID,
            blockedUntil: blocked.blocked ? blocked.until : 0,
            reason: blocked.blocked ? blocked.reason : "",
            budget: {
              tokens: auxUsage.tokens,
              tokenLimit: auxUsage.tokenLimit,
              calls: auxUsage.calls,
              callLimit: auxUsage.callLimit,
              exceeded: auxUsage.exceeded,
              until: auxUsage.until,
            },
          },
          workerRunning: Boolean(ctx.worker),
          counts,
          ledger: {
            pendingEvents: pendingLedger,
            oldestPendingAgeMs: oldestPendingLedgerTs === null ? null : Math.max(0, tsNow - oldestPendingLedgerTs),
            lastCommitTs,
            lastProgressTs,
          },
          lastSleep: Number(ctx.store.metaGet("last_sleep") ?? 0) || null,
        });
        return;
      }

      if (method === "POST" && path === "/v1/backup") {
        const body = await readJson(req);
        try {
          const result = backupDatabase(ctx.store, ctx.config, {
            destinationDir: typeof body.destinationDir === "string" && body.destinationDir ? body.destinationDir : undefined,
            label: typeof body.label === "string" && body.label ? body.label : undefined,
          });
          send(res, 200, result);
        } catch (err) {
          send(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === "POST" && path === "/v1/backup/verify") {
        const body = await readJson(req);
        const backupPath = typeof body.backupPath === "string" ? body.backupPath : "";
        if (!backupPath) return bad(res, "backupPath_obrigatorio");
        const result = verifyBackup({
          backupPath,
          sourceDb: ctx.config.db,
          projectID: typeof body.projectID === "string" && body.projectID ? body.projectID : undefined,
          config: ctx.config,
        });
        if (!result.ok && result.error && PATH_VALIDATION_ERRORS.has(result.error)) {
          send(res, 400, { ok: false, error: result.error });
          return;
        }
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/evidence") {
        const body = await readJson(req);
        let project = resolveProject(ctx.store, body.project);
        if (!project && typeof body.projectID === "string" && body.projectID) {
          project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [body.projectID]);
        }
        if (!project) return bad(res, "project_invalido");
        const saved = recordToolEvidence(ctx.store, {
          projectID: project.id,
          sessionID: typeof body.sessionID === "string" ? body.sessionID : undefined,
          directory: typeof body.directory === "string" && body.directory ? body.directory : undefined,
          workspaceID: typeof body.workspaceID === "string" && body.workspaceID ? body.workspaceID : undefined,
          tool: typeof body.tool === "string" ? body.tool : undefined,
          status: typeof body.status === "string" ? body.status : undefined,
          input: body.input,
          output: body.output,
          branch: typeof body.branch === "string" ? body.branch : undefined,
          commitSha: typeof body.commitSha === "string" ? body.commitSha : undefined,
        });
        send(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === "POST" && path === "/v1/turn/start") {
        const body = await readJson(req);
        const project = projectRef(body.project);
        if (!project) return bad(res, "project_invalido");
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", project.id);
        if (typeof body.text === "string") await ensureQueryEmbedding(ctx.store, ctx.config, body.text, projectRef(body.project)?.id);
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
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", project.id);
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
        if (typeof body.query === "string") await ensureQueryEmbedding(ctx.store, ctx.config, body.query, project.id);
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
            hybrid: ctx.config.embeddings.mode !== "off" && body.hybrid !== false,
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
            hybrid: ctx.config.embeddings.mode !== "off" && body.hybrid !== false,
            compact: body.compact === true,
            agent: typeof body.agent === "string" ? body.agent : undefined,
            forceSnapshot: body.forceSnapshot === true,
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
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", project.id);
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
        await ensureQueryEmbedding(ctx.store, ctx.config, query, projectID);
        const hits = searchNotes(ctx.store, {
          projectID,
          query,
          type: typeof body.type === "string" ? (body.type as never) : undefined,
          includeHypotheses: body.includeHypotheses !== false,
          includeGlobal: body.includeGlobal !== false,
          limit: typeof body.limit === "number" ? parseLimit(String(body.limit), 20) : 20,
          hybrid: body.hybrid === true || (ctx.config.embeddings.mode !== "off" && body.hybrid !== false),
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
        const limit = parseLimit(url.searchParams.get("limit"), 100);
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
        const limit = parseLimit(url.searchParams.get("limit"), 30);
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
          {
            type: typeof body.type === "string" ? (body.type as never) : undefined,
            scope: body.scope === "global" ? "global" : undefined,
            roles: Array.isArray(body.roles) ? body.roles.filter((role): role is string => typeof role === "string") : undefined,
          },
          ctx.config.embeddings,
        );
        if (saved.note && body.scope === "agente") {
          const promoted = promoteSpecialization(ctx.store, {
            projectID: project.id,
            noteID: saved.note.id,
            scope: "agente",
            reason: "memory_remember",
            confirm: true,
          });
          if (!promoted.ok) return bad(res, promoted.error);
          refreshSnapshotNow(project.id);
          ctx.worker?.poke();
          send(res, 200, { ...saved, specializations: promoted.specializations });
          return;
        }
        if (saved.note) refreshSnapshotNow(project.id);
        send(res, 200, saved);
        return;
      }

      if (method === "POST" && path === "/v1/notes/purge") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const ids = Array.isArray(body.noteIDs) ? (body.noteIDs as string[]) : [];
        if (!projectID || ids.length === 0) return bad(res, "projectID_e_noteIDs_obrigatorios");
        if (body.confirm !== true) return bad(res, "confirmacao_obrigatoria");
        try {
          projectRepoDir(ctx.config, projectID);
        } catch (error) {
          if (sendPathValidationError(res, error)) return;
          throw error;
        }
        if (!getProject(ctx.store, projectID)) return send(res, 404, { error: "projeto_inexistente" });
        // purgeNotes anonimiza ledger_events preservando auditoria; resetProjectLedger
        // continua sendo ação administrativa separada (não é chamada implicitamente aqui).
        const purged = purgeNotes(ctx.store, projectID, ids, { removeTurns: Boolean(body.removeTurns) });
        refreshSnapshotNow(projectID);
        ctx.worker?.poke();
        send(res, 200, purged);
        return;
      }

      if (method === "POST" && path === "/v1/notes/restore") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const ids = Array.isArray(body.noteIDs) ? (body.noteIDs as string[]) : [];
        if (!projectID || ids.length === 0) return bad(res, "projectID_e_noteIDs_obrigatorios");
        if (!getProject(ctx.store, projectID)) return send(res, 404, { error: "projeto_inexistente" });
        const result = restoreNotes(ctx.store, projectID, ids, ctx.config.embeddings);
        refreshSnapshotNow(projectID);
        ctx.worker?.poke();
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/notes/archive") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const ids = Array.isArray(body.noteIDs) ? (body.noteIDs as string[]) : [];
        if (!projectID || ids.length === 0) return bad(res, "projectID_e_noteIDs_obrigatorios");
        if (!getProject(ctx.store, projectID)) return send(res, 404, { error: "projeto_inexistente" });
        const result = archiveNotes(ctx.store, projectID, ids);
        refreshSnapshotNow(projectID);
        ctx.worker?.poke();
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/forget") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const query = String(body.query ?? "");
        const noteIDs = Array.isArray(body.noteIDs) ? (body.noteIDs as string[]) : undefined;
        if (!projectID) return bad(res, "projectID_obrigatorio");
        if (!getProject(ctx.store, projectID)) return send(res, 404, { error: "projeto_inexistente" });
        if (body.confirm === true && (!noteIDs || noteIDs.length === 0)) return bad(res, "noteIDs_obrigatorios_para_confirmar");
        const candidates = noteIDs ?? findForgetCandidates(ctx.store, projectID, query, 10).map((note) => note.id);
        if (body.confirm === true) {
          const result = forgetNotes(ctx.store, projectID, noteIDs!, { removeTurns: Boolean(body.removeTurns) });
          refreshSnapshotNow(projectID);
          send(res, 200, result);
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
          refreshSnapshotNow(projectID);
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
        refreshSnapshotNow(projectID);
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
        assertSessionProject(ctx.store, sessionID, projectID);
        send(res, 200, { board: getBoard(ctx.store, projectID, sessionID) ?? null });
        return;
      }

      if (method === "POST" && path === "/v1/whiteboard") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const sessionID = String(body.sessionID ?? "");
        assertSessionProject(ctx.store, sessionID, projectID);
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
        const projectID = String(body.projectID ?? "");
        const result = sleepProject(ctx.store, ctx.config, projectID);
        refreshSnapshotNow(projectID);
        ctx.worker?.poke();
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/aliases/backfill") {
        const body = await readJson(req);
        const project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [String(body.projectID ?? "")]);
        if (!project) return bad(res, "projeto_inexistente");
        const queued = maybeEnqueueAliasJob(ctx.store, ctx.config, project.id, body.force === true);
        ctx.worker?.poke();
        send(res, 200, { queued, force: body.force === true });
        return;
      }

      if (method === "POST" && path === "/v1/guide/refresh") {
        const body = await readJson(req);
        try {
          send(res, 200, generateGuide(ctx.store, ctx.config, String(body.projectID ?? "")));
        } catch (error) {
          if (sendPathValidationError(res, error)) return;
          throw error;
        }
        return;
      }

      if (method === "POST" && path === "/v1/compact") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const sessionID = String(body.sessionID ?? "");
        assertSessionProject(ctx.store, sessionID, projectID);
        send(res, 200, {
          text: workingState(ctx.store, projectID, sessionID),
        });
        return;
      }

      if (method === "GET" && path === "/v1/plans") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const planID = url.searchParams.get("planID") ?? "";
        if (planID) {
          const plan = getPlan(ctx.store, projectID, planID);
          if (!plan) return send(res, 404, { error: "plano_inexistente" });
          send(res, 200, { plan });
          return;
        }
        send(res, 200, { plans: listPlans(ctx.store, projectID, url.searchParams.get("status") ?? undefined) });
        return;
      }

      if (method === "POST" && path === "/v1/plans") {
        const body = await readJson(req);
        const project = resolveProject(ctx.store, body.project);
        if (!project) return bad(res, "project_invalido");
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", project.id);
        try {
          const plan = createPlan(ctx.store, {
            projectID: project.id,
            sessionID: typeof body.sessionID === "string" ? body.sessionID : null,
            title: typeof body.title === "string" ? body.title : undefined,
            goal: typeof body.goal === "string" ? body.goal : undefined,
            scope: typeof body.scope === "string" ? body.scope : undefined,
            acceptance: typeof body.acceptance === "string" ? body.acceptance : undefined,
            risks: body.risks as string | string[] | undefined,
            steps: Array.isArray(body.steps) ? (body.steps as never[]) : undefined,
          });
          refreshSnapshotNow(project.id);
          ctx.worker?.poke();
          send(res, 200, { plan });
        } catch (error) {
          bad(res, redact((error as Error).message).slice(0, 300));
        }
        return;
      }

      if (method === "POST" && path === "/v1/plans/update") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        if (!projectID || !planID) return bad(res, "projectID_e_planID_obrigatorios");
        const plan = updatePlan(ctx.store, projectID, planID, {
          title: typeof body.title === "string" ? body.title : undefined,
          goal: typeof body.goal === "string" ? body.goal : undefined,
          scope: typeof body.scope === "string" ? body.scope : undefined,
          acceptance: typeof body.acceptance === "string" ? body.acceptance : undefined,
          status: typeof body.status === "string" ? (body.status as never) : undefined,
          currentStepID: body.currentStepID === null ? null : typeof body.currentStepID === "string" ? body.currentStepID : undefined,
          checkpoint: typeof body.checkpoint === "string" ? body.checkpoint : undefined,
          risks: body.risks as string | string[] | undefined,
        });
        if (!plan) return send(res, 404, { error: "plano_inexistente" });
        refreshSnapshotNow(projectID);
        send(res, 200, { plan });
        return;
      }

      if (method === "POST" && path === "/v1/plans/step") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        if (!projectID || !planID) return bad(res, "projectID_e_planID_obrigatorios");
        const source = body.step && typeof body.step === "object" ? (body.step as Record<string, unknown>) : body;
        const stepID = typeof body.stepID === "string" ? body.stepID : typeof source.id === "string" ? source.id : "";
        const input = {
          title: typeof source.title === "string" ? source.title : undefined,
          description: typeof source.description === "string" ? source.description : undefined,
          status: typeof source.status === "string" ? (source.status as never) : undefined,
          dependsOn: Array.isArray(source.dependsOn) ? (source.dependsOn as string[]) : undefined,
          acceptance: typeof source.acceptance === "string" ? source.acceptance : undefined,
          doneWhen: Array.isArray(source.doneWhen) ? (source.doneWhen as never[]) : undefined,
          noteIDs: Array.isArray(source.noteIDs) ? (source.noteIDs as string[]) : undefined,
          slotIDs: Array.isArray(source.slotIDs) ? (source.slotIDs as string[]) : undefined,
          files: Array.isArray(source.files) ? (source.files as string[]) : undefined,
          commitSha: source.commitSha === null || typeof source.commitSha === "string" ? (source.commitSha as string | null | undefined) : undefined,
        };
        try {
          const plan = stepID
            ? updatePlanStep(ctx.store, projectID, planID, stepID, input)
            : addPlanStep(ctx.store, projectID, planID, input);
          if (!plan) return send(res, 404, { error: "plano_ou_etapa_inexistente" });
          refreshSnapshotNow(projectID);
          send(res, 200, { plan });
        } catch (error) {
          bad(res, redact((error as Error).message).slice(0, 300));
        }
        return;
      }

      if (method === "POST" && path === "/v1/plans/checkpoint") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        if (!projectID || !planID) return bad(res, "projectID_e_planID_obrigatorios");
        const plan = setPlanCheckpoint(
          ctx.store,
          projectID,
          planID,
          String(body.checkpoint ?? ""),
          body.currentStepID === null ? null : typeof body.currentStepID === "string" ? body.currentStepID : undefined,
        );
        if (!plan) return send(res, 404, { error: "plano_inexistente" });
        refreshSnapshotNow(projectID);
        send(res, 200, { plan });
        return;
      }

      if (method === "POST" && path === "/v1/plans/verify") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        const stepID = String(body.stepID ?? "");
        if (!projectID || !planID || !stepID) return bad(res, "projectID_planID_stepID_obrigatorios");
        const plan = getPlan(ctx.store, projectID, planID);
        if (!plan || !plan.steps.some((step) => step.id === stepID)) {
          return send(res, 404, { error: "plano_ou_etapa_inexistente" });
        }
        const result = verifyStepAcceptance(ctx.store, projectID, stepID, {
          tests: body.tests && typeof body.tests === "object" ? (body.tests as never) : undefined,
          evidence: body.evidence as string | string[] | undefined,
          evidenceSlotIds: Array.isArray(body.evidenceSlotIds) ? (body.evidenceSlotIds as string[]) : undefined,
          commitSha: typeof body.commitSha === "string" ? body.commitSha : undefined,
          manualConfirmations: Array.isArray(body.manualConfirmations) ? (body.manualConfirmations as string[]) : undefined,
        });
        send(res, 200, result);
        return;
      }

      if (method === "GET" && path === "/v1/strategies") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const role = url.searchParams.get("role") ?? undefined;
        const query = url.searchParams.get("query") ?? undefined;
        const limit = parseLimit(url.searchParams.get("limit"), 50);
        send(res, 200, {
          strategies: listStrategies(ctx.store, projectID, {
            role,
            status: url.searchParams.get("status") ?? undefined,
            query,
            limit,
          }),
          recommended: recommendStrategies(ctx.store, projectID, { role, query, limit: Math.min(limit, 10) }),
        });
        return;
      }

      if (method === "POST" && path === "/v1/strategies") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const result = createStrategy(ctx.store, {
          projectID,
          role: typeof body.role === "string" ? body.role : undefined,
          scope: typeof body.scope === "string" ? body.scope : undefined,
          title: String(body.title ?? ""),
          description: typeof body.description === "string" ? body.description : undefined,
          contextTags: Array.isArray(body.contextTags) ? (body.contextTags as string[]) : undefined,
          sourceNoteIDs: Array.isArray(body.sourceNoteIDs) ? (body.sourceNoteIDs as string[]) : undefined,
          confirm: body.confirm === true,
        });
        if (!result.ok) return bad(res, result.error);
        send(res, 200, result);
        return;
      }

      if (method === "GET" && path === "/v1/strategies/tracking") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        send(res, 200, {
          tracking: listStrategyTracking(ctx.store, projectID, {
            stepID: url.searchParams.get("stepID") ?? undefined,
            strategyID: url.searchParams.get("strategyID") ?? undefined,
            limit: parseLimit(url.searchParams.get("limit"), 100),
          }),
        });
        return;
      }

      if (method === "POST" && path === "/v1/strategies/select") {
        const body = await readJson(req);
        const strategyID = String(body.strategyID ?? "");
        const projectID = String(body.projectID ?? "");
        if (!strategyID || !projectID) return bad(res, "strategyID_projectID_obrigatorios");
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", projectID);
        const result = selectStrategyForStep(ctx.store, {
          strategyID,
          projectID,
          planID: typeof body.planID === "string" ? body.planID : undefined,
          stepID: typeof body.stepID === "string" ? body.stepID : undefined,
          sessionID: typeof body.sessionID === "string" ? body.sessionID : undefined,
        });
        if (!result.ok) return bad(res, result.error);
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/strategies/apply") {
        const body = await readJson(req);
        const strategyID = String(body.strategyID ?? "");
        const projectID = String(body.projectID ?? "");
        const outcome = String(body.outcome ?? "");
        if (!strategyID || !projectID || !["completed", "failed", "blocked"].includes(outcome)) {
          return bad(res, "strategyID_projectID_outcome_obrigatorios");
        }
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", projectID);
        const result = declareStrategyApplication(ctx.store, {
          strategyID,
          projectID,
          planID: typeof body.planID === "string" ? body.planID : undefined,
          stepID: typeof body.stepID === "string" ? body.stepID : undefined,
          sessionID: typeof body.sessionID === "string" ? body.sessionID : undefined,
          outcome: outcome as "completed" | "failed" | "blocked",
          evidence: typeof body.evidence === "string" ? body.evidence : undefined,
        });
        if (!result.ok) return bad(res, result.error);
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/strategies/validate") {
        const body = await readJson(req);
        const strategyID = String(body.strategyID ?? "");
        if (!strategyID) return bad(res, "strategyID_obrigatorio");
        const result = validateStrategy(ctx.store, strategyID, {
          confirm: body.confirm === true,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        if (!result.ok) return bad(res, result.error);
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/strategies/retire") {
        const body = await readJson(req);
        const strategyID = String(body.strategyID ?? "");
        if (!strategyID) return bad(res, "strategyID_obrigatorio");
        const result = retireStrategy(ctx.store, strategyID, {
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        if (!result.ok) return bad(res, result.error);
        send(res, 200, result);
        return;
      }

      if (method === "GET" && path === "/v1/focus/state") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        if (ctx.config.attention?.enabled === false) return bad(res, "atencao_desativada");
        const sessionID = url.searchParams.get("sessionID") ?? undefined;
        assertSessionProject(ctx.store, sessionID, projectID);
        send(res, 200, getAttentionState(ctx.store, ctx.config, {
          projectID,
          sessionID,
          agent: url.searchParams.get("agent") ?? undefined,
        }));
        return;
      }

      if (method === "GET" && path === "/v1/focus/candidates") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        if (ctx.config.attention?.enabled === false) return bad(res, "atencao_desativada");
        const sessionID = url.searchParams.get("sessionID") ?? undefined;
        assertSessionProject(ctx.store, sessionID, projectID);
        send(res, 200, {
          candidates: listAttentionCandidates(ctx.store, ctx.config, {
            projectID,
            sessionID,
            agent: url.searchParams.get("agent") ?? undefined,
          }),
        });
        return;
      }

      if (method === "GET" && path === "/v1/focus/snapshots") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        send(res, 200, {
          snapshots: listTaskSnapshots(ctx.store, projectID, {
            status: url.searchParams.get("status") ?? undefined,
            workID: url.searchParams.get("workID") ?? undefined,
            limit: parseLimit(url.searchParams.get("limit"), 50),
          }),
        });
        return;
      }

      if (method === "GET" && path === "/v1/focus/calibration") {
        if (ctx.config.attention?.enabled === false) return bad(res, "atencao_desativada");
        const projectID = url.searchParams.get("projectID") ?? undefined;
        const minSamples = Math.min(50, Math.max(1, Number(url.searchParams.get("minSamples") ?? 2) || 2));
        send(res, 200, getAttentionCalibration(ctx.store, ctx.config, { projectID, minSamples }));
        return;
      }

      if (method === "GET" && path === "/v1/focus/signals") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const sessionID = url.searchParams.get("sessionID") ?? undefined;
        assertSessionProject(ctx.store, sessionID, projectID);
        send(res, 200, {
          signals: listAttentionSignals(ctx.store, projectID, {
            status: url.searchParams.get("status") ?? undefined,
            kind: url.searchParams.get("kind") ?? undefined,
            sessionID,
            agent: url.searchParams.get("agent") ?? undefined,
            limit: parseLimit(url.searchParams.get("limit"), 50),
          }),
        });
        return;
      }

      if (method === "GET" && path === "/v1/focus/decisions") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        send(res, 200, {
          decisions: listAttentionDecisions(ctx.store, projectID, parseLimit(url.searchParams.get("limit"), 100)),
        });
        return;
      }

      if (method === "POST" && path.startsWith("/v1/focus/")) {
        if (ctx.config.attention?.enabled === false) return bad(res, "atencao_desativada");
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const action = path.slice("/v1/focus/".length);
        if (action === "scan") {
          const result = scanAttentionSignals(ctx.store, ctx.config, projectID || undefined);
          if (projectID) refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (action === "signals/ack") {
          if (!projectID) return bad(res, "projectID_obrigatorio");
          const result = ackAttentionSignal(ctx.store, {
            projectID,
            id: typeof body.id === "string" ? body.id : undefined,
            kind: typeof body.kind === "string" ? body.kind : undefined,
            all: body.all === true,
          });
          if (!result.ok) return bad(res, result.error);
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const sessionID = typeof body.sessionID === "string" ? body.sessionID : undefined;
        assertSessionProject(ctx.store, sessionID, projectID);
        const agent = typeof body.agent === "string" ? body.agent : undefined;
        if (action === "observe") {
          const result = observeAttention(ctx.store, ctx.config, { projectID, sessionID, agent });
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (action === "select") {
          const result = selectAttention(ctx.store, ctx.config, {
            projectID,
            sessionID,
            agent,
            workID: typeof body.workID === "string" ? body.workID : undefined,
            checkpoint: typeof body.checkpoint === "string" ? body.checkpoint : undefined,
            force: body.force === true,
          });
          if (!result.ok) return bad(res, result.error);
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (action === "reassess") {
          const result = reassessAttention(ctx.store, ctx.config, { projectID, sessionID, agent });
          if (!result.ok) return bad(res, result.error);
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (action === "suspend") {
          const result = suspendAttention(ctx.store, ctx.config, {
            projectID,
            sessionID,
            agent,
            workID: typeof body.workID === "string" ? body.workID : undefined,
            checkpoint: typeof body.checkpoint === "string" ? body.checkpoint : undefined,
            reason: typeof body.reason === "string" ? body.reason : undefined,
            resumeWhen: Array.isArray(body.resumeWhen) ? (body.resumeWhen as string[]) : undefined,
            nextAction: typeof body.nextAction === "string" ? body.nextAction : undefined,
          });
          if (!result.ok) return bad(res, result.error);
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (action === "resume") {
          const result = resumeAttention(ctx.store, ctx.config, {
            projectID,
            sessionID,
            agent,
            workID: typeof body.workID === "string" ? body.workID : undefined,
          });
          if (!result.ok) return bad(res, result.error);
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        if (action === "explore") {
          const result = exploreAttention(ctx.store, ctx.config, { projectID, sessionID, agent });
          if (!result.ok) return bad(res, result.error);
          refreshSnapshotNow(projectID);
          send(res, 200, result);
          return;
        }
        return bad(res, "acao_foco_desconhecida");
      }

      if (method === "GET" && path === "/v1/agent/specializations") {
        const roleParam = url.searchParams.get("role") ?? "";
        const noteID = url.searchParams.get("noteID") ?? undefined;
        let role: ReturnType<typeof normalizeAgentRole> | "global" | undefined;
        if (roleParam) {
          const raw = roleParam.trim().toLowerCase();
          if (raw === "global") role = "global";
          else if (raw === "plan" || raw === "planner" || raw === "build" || raw === "builder" || raw === "software-engineer") {
            role = raw === "software-engineer" ? "software-engineer" : normalizeAgentRole(raw);
          } else {
            return bad(res, "role_invalido");
          }
        }
        send(res, 200, { specializations: listSpecializations(ctx.store, { role, noteID }) });
        return;
      }

      if (method === "GET" && path === "/v1/agent/specializations/candidates") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const result = specializationCandidates(ctx.store, {
          projectID,
          role: url.searchParams.get("role") ?? undefined,
          eligibleOnly: url.searchParams.get("eligibleOnly") === "true",
          limit: parseLimit(url.searchParams.get("limit"), 30),
        });
        if ("error" in result) return bad(res, result.error);
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/agent/specializations/promote") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const noteID = String(body.noteID ?? "");
        if (!projectID || !noteID) return bad(res, "projectID_e_noteID_obrigatorios");
        const result = promoteSpecialization(ctx.store, {
          projectID,
          noteID,
          role: typeof body.role === "string" ? body.role : undefined,
          scope: typeof body.scope === "string" ? body.scope : undefined,
          reason: typeof body.reason === "string" ? body.reason : undefined,
          confirm: body.confirm === true,
        });
        if (!result.ok) return bad(res, result.error);
        ctx.worker?.poke();
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/agent/specializations/demote") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const noteID = String(body.noteID ?? "");
        if (!projectID || !noteID) return bad(res, "projectID_e_noteID_obrigatorios");
        const result = demoteSpecialization(ctx.store, {
          projectID,
          noteID,
          role: typeof body.role === "string" ? body.role : undefined,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        if (!result.ok) return bad(res, result.error);
        ctx.worker?.poke();
        send(res, 200, result);
        return;
      }

      if (method === "GET" && path === "/v1/agent/context") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const sessionID = url.searchParams.get("sessionID") ?? undefined;
        assertSessionProject(ctx.store, sessionID, projectID);
        send(
          res,
          200,
          agentContext(ctx.store, ctx.config, {
            projectID,
            sessionID,
            agent: url.searchParams.get("agent") ?? undefined,
            query: url.searchParams.get("query") ?? undefined,
          }),
        );
        return;
      }

      if (method === "POST" && path === "/v1/plans/lease") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        const sessionID = String(body.sessionID ?? "");
        if (!projectID || !planID || !sessionID) return bad(res, "projectID_planID_sessionID_obrigatorios");
        assertSessionProject(ctx.store, sessionID, projectID);
        const result = acquirePlanLease(
          ctx.store,
          projectID,
          planID,
          sessionID,
          typeof body.ttlMs === "number" ? body.ttlMs : undefined,
        );
        if (!result.ok) {
          const status = result.error === "plano_em_uso_por_outra_sessao" ? 409 : 400;
          send(res, status, result);
          return;
        }
        refreshSnapshotNow(projectID);
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/plans/release") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        const sessionID = String(body.sessionID ?? "");
        if (!projectID || !planID || !sessionID) return bad(res, "projectID_planID_sessionID_obrigatorios");
        assertSessionProject(ctx.store, sessionID, projectID);
        const result = releasePlanLease(ctx.store, projectID, planID, sessionID);
        if (!result.ok) {
          send(res, result.error === "lease_de_outra_sessao" ? 409 : 400, result);
          return;
        }
        refreshSnapshotNow(projectID);
        send(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/v1/plans/start") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        const sessionID = String(body.sessionID ?? "");
        if (!projectID || !planID || !sessionID) return bad(res, "projectID_planID_sessionID_obrigatorios");
        assertSessionProject(ctx.store, sessionID, projectID);
        const result = startPlanStep(
          ctx.store,
          projectID,
          planID,
          sessionID,
          typeof body.stepID === "string" && body.stepID ? body.stepID : undefined,
        );
        if (!result.ok) {
          const status = result.error === "plano_em_uso_por_outra_sessao" ? 409 : 400;
          send(res, status, result);
          return;
        }
        refreshSnapshotNow(projectID);
        const next = nextPlanStep(ctx.store, projectID, planID);
        send(res, 200, { ...(next ?? {}), run: result.run, startedStepID: result.stepID, attempt: result.attempt });
        return;
      }

      if (method === "GET" && path === "/v1/plans/next") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const next = nextPlanStep(ctx.store, projectID, url.searchParams.get("planID") ?? undefined);
        if (!next) return send(res, 404, { error: "plano_inexistente" });
        const projectMap = getProjectMap(ctx.store, projectID);
        const modulePaths = next.currentStep?.modulePaths ?? [];
        const moduleHints = listModuleMaps(ctx.store, projectID)
          .filter((mod) => modulePaths.includes(mod.modulePath))
          .map((mod) => ({ modulePath: mod.modulePath, summary: mod.summary }));
        send(res, 200, { ...next, mapSummary: projectMap?.summary ?? "", moduleHints });
        return;
      }

      if (method === "POST" && path === "/v1/plans/result") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const planID = String(body.planID ?? "");
        const stepID = String(body.stepID ?? "");
        if (!projectID || !planID || !stepID) return bad(res, "projectID_planID_stepID_obrigatorios");
        assertSessionProject(ctx.store, typeof body.sessionID === "string" ? body.sessionID : "", projectID);
        try {
          const next = recordPlanResult(ctx.store, projectID, planID, stepID, {
            sessionID: typeof body.sessionID === "string" && body.sessionID ? body.sessionID : undefined,
            status: body.status as never,
            manualConfirmations: Array.isArray(body.manualConfirmations) ? (body.manualConfirmations as string[]) : undefined,
            appliedStrategyIDs: Array.isArray(body.appliedStrategyIDs) ? (body.appliedStrategyIDs as string[]) : undefined,
            summary: typeof body.summary === "string" ? body.summary : undefined,
            filesChanged: Array.isArray(body.filesChanged) ? (body.filesChanged as string[]) : undefined,
            commands: Array.isArray(body.commands) ? (body.commands as string[]) : undefined,
            tests: body.tests && typeof body.tests === "object" ? (body.tests as never) : undefined,
            evidence: body.evidence as string | string[] | undefined,
            evidenceSlotIds: Array.isArray(body.evidenceSlotIds) ? (body.evidenceSlotIds as string[]) : undefined,
            commitSha: typeof body.commitSha === "string" ? body.commitSha : undefined,
            blockers: Array.isArray(body.blockers) ? (body.blockers as string[]) : undefined,
            memorySuggestions: Array.isArray(body.memorySuggestions) ? (body.memorySuggestions as string[]) : undefined,
            idempotencyKey:
              typeof body.idempotencyKey === "string" && body.idempotencyKey
                ? body.idempotencyKey
                : typeof body.resultID === "string" && body.resultID
                  ? body.resultID
                  : undefined,
          });
          if (!next) return send(res, 404, { error: "plano_ou_etapa_inexistente" });
          refreshSnapshotNow(projectID);
          send(res, 200, { ...next });
        } catch (error) {
          const message = redact((error as Error).message).slice(0, 300);
          if (message.includes("resultado_conflitante")) {
            send(res, 409, { error: "resultado_conflitante" });
            return;
          }
          bad(res, message);
        }
        return;
      }

      if (method === "POST" && path === "/v1/graph/rebuild") {
        const body = await readJson(req);
        let project = resolveProject(ctx.store, body.project);
        if (!project && typeof body.projectID === "string") {
          project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [body.projectID]);
        }
        if (!project) return bad(res, "project_invalido");
        const result = rebuildProjectGraph(ctx.store, ctx.config, project.id);
        send(res, 200, { ok: true, projectID: project.id, ...result, stats: graphStats(ctx.store, project.id) });
        return;
      }

      if (method === "GET" && path === "/v1/graph") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        send(res, 200, { projectID, ...graphStats(ctx.store, projectID) });
        return;
      }

      if (method === "POST" && path === "/v1/embeddings/refresh") {
        const body = await readJson(req);
        let project = resolveProject(ctx.store, body.project);
        if (!project && typeof body.projectID === "string") {
          project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [body.projectID]);
        }
        if (!project) return bad(res, "project_invalido");
        const result = await embedNotesSemantic(ctx.store, ctx.config, project.id, Number(body.batch ?? 12) || 12);
        send(res, 200, { ok: true, projectID: project.id, ...result });
        return;
      }

      if (method === "POST" && path === "/v1/rag/feedback") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const channel = String(body.channel ?? "");
        if (!projectID || !channel) return bad(res, "projectID_e_channel_obrigatorios");
        ctx.store.run(
          "INSERT INTO rag_feedback(id, project_id, channel, entity_type, entity_id, query, useful, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
          [
            randomId("rfb"),
            projectID,
            channel,
            String(body.entityType ?? ""),
            String(body.entityID ?? ""),
            String(body.query ?? "").slice(0, 500),
            body.useful === true ? 1 : 0,
            now(),
          ],
        );
        send(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && path === "/v1/rag/index") {
        const body = await readJson(req);
        let project = resolveProject(ctx.store, body.project);
        if (!project && typeof body.projectID === "string") {
          project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [body.projectID]);
        }
        if (!project) return bad(res, "project_invalido");
        const result = indexProjectRag(ctx.store, ctx.config, project.id);
        send(res, 200, { ok: true, projectID: project.id, ...result });
        return;
      }

      if (method === "POST" && path === "/v1/rag/retrieve") {
        const body = await readJson(req);
        let project = resolveProject(ctx.store, body.project);
        if (!project && typeof body.projectID === "string") {
          project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [body.projectID]);
        }
        if (!project) return bad(res, "project_invalido");
        const query = String(body.query ?? "");
        if (!query) return bad(res, "query_obrigatoria");
        await ensureQueryEmbedding(ctx.store, ctx.config, query, project.id);
        let reflexNoteIDs: string[] | undefined;
        if (typeof body.slotID === "string" && body.slotID) {
          const slot = ctx.store.get<import("./db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [body.slotID]);
          if (slot) {
            try {
              const parsed = JSON.parse(slot.reflex_json) as unknown;
              if (Array.isArray(parsed)) reflexNoteIDs = parsed.filter((id): id is string => typeof id === "string");
            } catch {
              reflexNoteIDs = undefined;
            }
          }
        }
        const result = retrieveMultiRag(ctx.store, ctx.config, {
          projectID: project.id,
          projectDir: project.directory,
          query,
          stableText: typeof body.stableText === "string" ? body.stableText : undefined,
          head: typeof body.head === "string" ? body.head : undefined,
          hybrid: body.hybrid !== false,
          reflexNoteIDs,
        });
        send(res, 200, {
          projectID: project.id,
          query,
          routed: result.routed,
          tokens: result.tokens,
          channels: result.channels,
          items: result.selected.map((item) => ({ ...item, text: item.text.slice(0, 1000) })),
        });
        return;
      }

      if (method === "GET" && path === "/v1/map") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const modulePath = url.searchParams.get("module") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        if (modulePath) {
          const module = getModuleMap(ctx.store, projectID, modulePath);
          if (!module) return send(res, 404, { error: "modulo_inexistente" });
          send(res, 200, { module });
          return;
        }
        const map = getProjectMap(ctx.store, projectID);
        if (!map) return send(res, 404, { error: "mapa_inexistente" });
        send(res, 200, { map, modules: listModuleMaps(ctx.store, projectID) });
        return;
      }

      if (method === "POST" && path === "/v1/map/refresh") {
        const body = await readJson(req);
        const project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [String(body.projectID ?? "")]);
        if (!project) return bad(res, "projeto_inexistente");
        try {
          const before = getProjectMap(ctx.store, project.id);
          const map = refreshProjectMap(ctx.store, ctx.config, project.id, body.force === true);
          refreshSnapshotNow(project.id);
          ctx.worker?.poke();
          send(res, 200, { ok: true, changed: !before || before.version !== map.version, map });
        } catch (error) {
          bad(res, redact((error as Error).message).slice(0, 300));
        }
        return;
      }

      if (method === "GET" && path === "/v1/snapshot") {
        if (!ctx.config.snapshot?.enabled) return bad(res, "snapshot_desativado");
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const level = url.searchParams.get("level") ?? "executive";
        if (level === "module") {
          const modulePath = url.searchParams.get("module") ?? "";
          if (!modulePath) return bad(res, "module_obrigatorio");
          let module = getModuleSnapshot(ctx.store, projectID, modulePath);
          if (!module) {
            buildProjectSnapshot(ctx.store, projectID);
            module = getModuleSnapshot(ctx.store, projectID, modulePath);
          }
          if (!module) return send(res, 404, { error: "modulo_nao_encontrado" });
          send(res, 200, { module });
          return;
        }
        let snapshot = getLatestSnapshot(ctx.store, projectID);
        let markdown = snapshot ? renderSnapshotMarkdown(snapshot) : "";
        if (!snapshot) {
          const built = buildProjectSnapshot(ctx.store, projectID);
          if (!built) return send(res, 404, { error: "projeto_inexistente" });
          snapshot = built.snapshot;
          markdown = built.markdown;
        }
        send(res, 200, { snapshot, markdown });
        return;
      }

      if (method === "GET" && path === "/v1/snapshot/markdown") {
        if (!ctx.config.snapshot?.enabled) return bad(res, "snapshot_desativado");
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        let snapshot = getLatestSnapshot(ctx.store, projectID);
        if (!snapshot) {
          const built = buildProjectSnapshot(ctx.store, projectID);
          if (!built) return send(res, 404, { error: "projeto_inexistente" });
          snapshot = built.snapshot;
        }
        send(res, 200, { markdown: renderSnapshotMarkdown(snapshot), version: snapshot.version });
        return;
      }

      if (method === "POST" && path === "/v1/snapshot/refresh") {
        if (!ctx.config.snapshot?.enabled) return bad(res, "snapshot_desativado");
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const built = buildProjectSnapshot(ctx.store, projectID);
        if (!built) return send(res, 404, { error: "projeto_inexistente" });
        ctx.worker?.poke();
        send(res, 200, {
          changed: built.changed,
          moduleCount: built.moduleCount,
          snapshot: built.snapshot,
          markdown: built.markdown,
        });
        return;
      }

      if (method === "GET" && path === "/v1/memory/utility") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const limit = parseLimit(url.searchParams.get("limit"), 50);
        send(res, 200, {
          projectID,
          utility: listMemoryUtility(ctx.store, projectID, limit),
          outcomes: listMemoryOutcomes(ctx.store, projectID, limit),
        });
        return;
      }

      if (method === "GET" && path === "/v1/metacognition") {
        const projectID = url.searchParams.get("projectID") ?? "";
        if (!projectID) return bad(res, "projectID_obrigatorio");
        const project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
        if (!project) return send(res, 404, { error: "projeto_inexistente" });
        const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days") ?? 30) || 30));
        const report = buildMetacognitionReport(ctx.store, projectID, { days, config: ctx.config });
        const text = renderMetacognitionText(report);
        send(res, 200, { report, text, tokens: estimateTokens(text) });
        return;
      }

      if (method === "GET" && path === "/v1/ledger") {
        const projectID = url.searchParams.get("projectID") ?? "";
        const commits = ctx.store.all(
          "SELECT sha, project_id, ts, kind, summary, event_count, created_at FROM ledger_commits WHERE project_id = ? ORDER BY ts DESC LIMIT 50",
          [projectID],
        );
        const events = ctx.store.all<{ ts: number; kind: string; entity_type: string; entity_id: string; status: string; commit_sha: string | null; payload: string }>(
          "SELECT ts, kind, entity_type, entity_id, status, commit_sha, payload FROM ledger_events WHERE project_id = ? ORDER BY ts DESC LIMIT 100",
          [projectID],
        );
        const pending = ctx.store.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND status = 'pendente'",
          [projectID],
        )?.n ?? 0;
        const tsNow = now();
        const oldestPending = ctx.store.get<{ ts: number }>(
          "SELECT MIN(ts) AS ts FROM ledger_events WHERE project_id = ? AND status = 'pendente'",
          [projectID],
        );
        const oldestPendingTs = typeof oldestPending?.ts === "number" ? oldestPending.ts : null;
        const oldestPendingByKind = ctx.store
          .all<{ kind: string; ts: number; count: number }>(
            "SELECT kind, MIN(ts) AS ts, COUNT(*) AS count FROM ledger_events WHERE project_id = ? AND status = 'pendente' GROUP BY kind ORDER BY ts ASC",
            [projectID],
          )
          .map((row) => ({ kind: row.kind, ts: row.ts, ageMs: Math.max(0, tsNow - row.ts), count: row.count }));
        const lastCommittedEvent = ctx.store.get<{ ts: number }>(
          "SELECT MAX(ts) AS ts FROM ledger_events WHERE project_id = ? AND status = 'commitado'",
          [projectID],
        );
        const lastCommit = ctx.store.get<{ ts: number; sha: string }>(
          "SELECT ts, sha FROM ledger_commits WHERE project_id = ? ORDER BY ts DESC LIMIT 1",
          [projectID],
        );
        const lastProgressRow = ctx.store.get<{ ts: number }>(
          "SELECT MAX(updated_at) AS ts FROM ledger_events WHERE project_id = ? AND status = 'commitado'",
          [projectID],
        );
        const lastCommittedEventTs = typeof lastCommittedEvent?.ts === "number" ? lastCommittedEvent.ts : null;
        const lastCommitTs = typeof lastCommit?.ts === "number" ? lastCommit.ts : null;
        const lastCommitSha = typeof lastCommit?.sha === "string" ? lastCommit.sha : null;
        const lastProgressTs = typeof lastProgressRow?.ts === "number" ? lastProgressRow.ts : lastCommitTs;
        let repo = "";
        if (projectID) {
          try {
            repo = projectRepoDirForResponse(ctx.config, projectID);
          } catch (error) {
            if (sendPathValidationError(res, error)) return;
            throw error;
          }
        }
        send(res, 200, {
          projectID,
          repo,
          pending,
          commits,
          events: events.map((event) => ({ ...event, payload: redact(event.payload).slice(0, 500) })),
          lag: {
            oldestPendingTs,
            oldestPendingAgeMs: oldestPendingTs === null ? null : Math.max(0, tsNow - oldestPendingTs),
            oldestPendingByKind,
          },
          progress: {
            lastProgressTs,
            lastCommittedEventTs,
            lastCommitTs,
            lastCommitSha,
          },
        });
        return;
      }

      if (method === "POST" && path === "/v1/ledger/commit") {
        const body = await readJson(req);
        const project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [String(body.projectID ?? "")]);
        if (!project) return bad(res, "projeto_inexistente");
        if (body.snapshot === true) {
          recordLedgerEvent(ctx.store, {
            projectID: project.id,
            kind: "ledger.snapshot",
            entityType: "project",
            entityID: project.id,
            payload: { snapshot: true },
            delayMs: 0,
          });
        }
        try {
          const result = flushProjectLedger(ctx.store, ctx.config, project.id);
          ctx.worker?.poke();
          send(res, 200, result);
        } catch (error) {
          if (sendPathValidationError(res, error)) return;
          throw error;
        }
        return;
      }

      if (method === "POST" && path === "/v1/ledger/pull") {
        const body = await readJson(req);
        const project = ctx.store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [String(body.projectID ?? "")]);
        if (!project) return bad(res, "projeto_inexistente");
        try {
          const result = syncFromGit(ctx.store, ctx.config, project.id);
          ctx.worker?.poke();
          send(res, 200, result);
        } catch (error) {
          if (sendPathValidationError(res, error)) return;
          throw error;
        }
        return;
      }

      if (method === "POST" && path === "/v1/ledger/restore") {
        const body = await readJson(req);
        const projectID = String(body.projectID ?? "");
        const commitSha = String(body.commitSha ?? "");
        const entityType = String(body.entityType ?? "");
        const entityID = String(body.entityID ?? "");
        if (!projectID || !commitSha || !entityType || !entityID) return bad(res, "projectID_commitSha_entityType_entityID_obrigatorios");
        let result;
        try {
          result = restoreFromLedger(ctx.store, ctx.config, { projectID, commitSha, entityType, entityID });
        } catch (error) {
          if (sendPathValidationError(res, error)) return;
          throw error;
        }
        if (!result.restored) return send(res, 400, { error: result.reason ?? "falha_na_restauracao", ...result });
        ctx.worker?.poke();
        send(res, 200, result);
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
        if (projectID) {
          assertSessionProject(ctx.store, sessionID, projectID);
        } else if (sessionID) {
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
            bySource: ctx.store.all<{ source: string; calls: number; inputTokens: number; outputTokens: number }>(
              `SELECT source, COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens
                 FROM model_calls WHERE project_id = ? AND kind = 'aux' AND ts >= ? GROUP BY source ORDER BY calls DESC`,
              [projectID, since],
            ),
          },
          auxBudget: auxUsageToday(ctx.store, ctx.config),
          rag: { channels: listRagChannelStats(ctx.store, projectID) },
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
      if (message === "session_projeto_divergente") {
        auditSecurity(ctx.config, {
          kind: "write_denied",
          error: message,
          method,
          path,
          agent: req.headers["x-memd-agent"] ?? "",
        });
        send(res, 403, { error: message });
        return;
      }
      send(res, 500, { error: redact(message).slice(0, 500) });
    }
  });
}
