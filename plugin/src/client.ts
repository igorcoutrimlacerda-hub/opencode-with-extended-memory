import { readToken } from "./config.ts";
import type { ProjectRef } from "./identity.ts";

export class MemdError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = "MemdError";
    this.status = status;
  }
}

export interface StableBlock {
  text: string;
  hash: string;
  tokens: number;
  frozen: boolean;
}

export interface DynamicBlock {
  text: string;
  noteIDs: string[];
  checklistIDs: string[];
  hash: string;
  tokens: number;
}

export interface Injection {
  stable: StableBlock;
  dynamic: DynamicBlock;
  slotID: string;
  projectID: string;
  now: number;
}

export interface TurnStart {
  enabled: boolean;
  slotID: string;
  reflex: {
    notes: Array<{ id: string; statement: string; status: string; type: string }>;
    slots: number;
  };
  saved?: Array<{ id: string; statement: string; duplicate: boolean }>;
  forgot?: Array<{ id: string; statement: string }>;
}

export interface TurnEnd {
  slotID: string;
  queued: boolean;
}

export interface ToolPayload {
  name: string;
  input?: Record<string, unknown>;
  status?: "completed" | "error" | "running" | "streaming";
  error?: string;
  content?: string;
  metadata?: Record<string, unknown>;
}

interface CachedCapability {
  token: string;
  expiresAt: number;
  sessionID: string;
  projectID: string;
}

export class MemdClient {
  private capabilities = new Map<string, CachedCapability>();
  private activeKey?: string;

  constructor(
    readonly baseUrl: string,
    readonly tokenFile: string,
    readonly timeoutMs = 1500,
  ) {}

  private token(): string {
    return readToken(this.tokenFile);
  }

  private scopeKey(sessionID: string, projectID?: string): string {
    return `${sessionID}::${projectID ?? ""}`;
  }

  private scopeFromBody(body?: unknown): { sessionID?: string; projectID?: string } {
    if (!body || typeof body !== "object") return {};
    const record = body as Record<string, unknown>;
    const project =
      record.project && typeof record.project === "object"
        ? (record.project as Record<string, unknown>)
        : undefined;
    const projectID =
      typeof project?.id === "string" && project.id.trim()
        ? project.id.trim()
        : typeof record.projectID === "string" && record.projectID.trim()
          ? record.projectID.trim()
          : undefined;
    const sessionID =
      typeof record.sessionID === "string" && record.sessionID.trim() ? record.sessionID.trim() : undefined;
    return { sessionID, projectID };
  }

  private tokenFor(body?: unknown): string | undefined {
    const { sessionID, projectID } = this.scopeFromBody(body);
    const nowTs = Date.now();
    if (sessionID) {
      const cached = this.capabilities.get(this.scopeKey(sessionID, projectID));
      return cached && cached.expiresAt > nowTs + 60_000 ? cached.token : undefined;
    }
    if (projectID) {
      for (const cached of this.capabilities.values()) {
        if (cached.projectID === projectID && cached.expiresAt > nowTs + 60_000) return cached.token;
      }
      return undefined;
    }
    if (!this.activeKey) return undefined;
    const active = this.capabilities.get(this.activeKey);
    return active && active.expiresAt > nowTs + 60_000 ? active.token : undefined;
  }

  private async issueCapability(input: {
    sessionID: string;
    projectID?: string;
  }): Promise<string | undefined> {
    try {
      const result = await this.sendRaw<{ ok?: boolean; capability?: string; expiresAt?: number }>(
        "/v1/capability/issue",
        {
          sessionID: input.sessionID,
          agent: "software-engineer",
          ...(input.projectID ? { projectID: input.projectID } : {}),
        },
        this.timeoutMs,
      );
      if (!result.capability) return undefined;
      const key = this.scopeKey(input.sessionID, input.projectID);
      this.capabilities.set(key, {
        token: result.capability,
        expiresAt: Number(result.expiresAt ?? 0),
        sessionID: input.sessionID,
        projectID: input.projectID ?? "",
      });
      this.activeKey = key;
      return result.capability;
    } catch {
      return undefined;
    }
  }

  /** Issues/refreshes a write capability keyed by sessionID+projectID for the canonical Software Engineer primary session only. */
  async ensureWriterCapability(input: {
    sessionID: string;
    agent?: string;
    projectID?: string;
    parentID?: string;
  }): Promise<boolean> {
    if (input.parentID || input.agent !== "software-engineer") return false;
    const key = this.scopeKey(input.sessionID, input.projectID);
    const cached = this.capabilities.get(key);
    if (cached && cached.expiresAt > Date.now() + 60_000) return true;
    this.capabilities.delete(key);
    const token = await this.issueCapability({ sessionID: input.sessionID, projectID: input.projectID });
    return Boolean(token);
  }

  private async sendRaw<T>(path: string, body: unknown, timeoutMs: number, capability?: string): Promise<T> {
    let response: Response;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${this.token()}`,
    };
    if (capability) {
      headers["x-memd-capability"] = capability;
      headers["x-memd-agent"] = "software-engineer";
    }
    try {
      response = await fetch(new URL(path, this.baseUrl), {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new MemdError(`memd_indisponivel: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new MemdError(text.slice(0, 300) || `http_${response.status}`, response.status);
    }
    return (await response.json()) as T;
  }

  async request<T>(path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    if (path === "/v1/capability/issue") return this.sendRaw<T>(path, body, timeoutMs);
    const scope = this.scopeFromBody(body);
    const capability = this.tokenFor(body);
    try {
      return await this.sendRaw<T>(path, body, timeoutMs, capability);
    } catch (error) {
      if (!(error instanceof MemdError) || (error.status !== 401 && error.status !== 403)) throw error;
      if (!scope.sessionID || !scope.projectID) throw error;
      const key = this.scopeKey(scope.sessionID, scope.projectID);
      this.capabilities.delete(key);
      if (this.activeKey === key) this.activeKey = undefined;
      const reissued = await this.issueCapability({
        sessionID: scope.sessionID,
        projectID: scope.projectID,
      });
      if (!reissued) {
        throw new MemdError(`memd_capability_reissue_failed: ${error.message}`, error.status);
      }
      try {
        return await this.sendRaw<T>(path, body, timeoutMs, reissued);
      } catch (retryError) {
        if (retryError instanceof MemdError) {
          throw new MemdError(
            `memd_retry_falhou_apos_reemitir_capability: ${retryError.message}`,
            retryError.status,
          );
        }
        throw retryError;
      }
    }
  }

  health(timeoutMs = 500): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("/healthz", undefined, timeoutMs);
  }

  status(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/status");
  }

  startTurn(input: {
    project: ProjectRef;
    sessionID: string;
    slotID?: string;
    messageID?: string;
    text: string;
    branch?: string;
    commit?: string;
    ts?: number;
  }): Promise<TurnStart> {
    return this.request<TurnStart>("/v1/turn/start", input);
  }

  endTurn(input: {
    project: ProjectRef;
    sessionID: string;
    slotID?: string;
    messageID?: string;
    userText?: string;
    assistantText?: string;
    tools?: ToolPayload[];
    branch?: string;
    commit?: string;
    ts?: number;
    checklistIDs?: string[];
    failed?: boolean;
  }): Promise<TurnEnd> {
    return this.request<TurnEnd>("/v1/turn/end", input, Math.max(this.timeoutMs, 3000));
  }

  inject(input: {
    project: ProjectRef;
    sessionID: string;
    slotID?: string;
    query?: string;
    attention?: string;
    hybrid?: boolean;
    compact?: boolean;
    agent?: string;
    forceSnapshot?: boolean;
  }): Promise<Injection> {
    return this.request<Injection>("/v1/inject", input, Math.max(this.timeoutMs, 2500));
  }

  search(input: { projectID: string; query: string; limit?: number; hybrid?: boolean }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/search", input);
  }

  notes(projectID: string, query = "", limit = 50): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, limit: String(limit) });
    if (query) params.set("query", query);
    return this.request<Record<string, unknown>>(`/v1/notes?${params.toString()}`);
  }

  remember(input: {
    project: ProjectRef;
    sessionID: string;
    text: string;
    type?: string;
    roles?: string[];
    scope?: string;
  }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/remember", input);
  }

  specializations(params: { role?: string; noteID?: string } = {}): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (params.role) query.set("role", params.role);
    if (params.noteID) query.set("noteID", params.noteID);
    const qs = query.toString();
    return this.request<Record<string, unknown>>(`/v1/agent/specializations${qs ? `?${qs}` : ""}`);
  }

  specializationCandidates(input: { projectID: string; role?: string; eligibleOnly?: boolean; limit?: number }): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ projectID: input.projectID });
    if (input.role) query.set("role", input.role);
    if (input.eligibleOnly) query.set("eligibleOnly", "true");
    if (input.limit) query.set("limit", String(input.limit));
    return this.request<Record<string, unknown>>(`/v1/agent/specializations/candidates?${query.toString()}`);
  }

  promoteSpecialization(input: {
    projectID: string;
    noteID: string;
    role?: string;
    scope?: string;
    reason?: string;
    confirm?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/agent/specializations/promote", input);
  }

  demoteSpecialization(input: { projectID: string; noteID: string; role?: string; reason?: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/agent/specializations/demote", input);
  }

  forget(input: { projectID: string; query?: string; noteIDs?: string[]; confirm?: boolean }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/forget", input);
  }

  tasks(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/tasks?projectID=${encodeURIComponent(projectID)}`);
  }

  updateTask(
    projectID: string,
    input: { id?: string; title?: string; state?: string; next_steps?: string; detail?: string },
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/tasks", { projectID, ...input });
  }

  checklist(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/checklist?projectID=${encodeURIComponent(projectID)}`);
  }

  episodes(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/episodes?projectID=${encodeURIComponent(projectID)}`);
  }

  whiteboard(projectID: string, sessionID = ""): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, sessionID });
    return this.request<Record<string, unknown>>(`/v1/whiteboard?${params.toString()}`);
  }

  writeWhiteboard(input: { projectID: string; sessionID?: string; content?: string; clear?: boolean }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/whiteboard", input);
  }

  compact(projectID: string, sessionID: string): Promise<{ text: string }> {
    return this.request<{ text: string }>("/v1/compact", { projectID, sessionID }, 8000);
  }

  approveChecklist(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/checklist/approve", { id });
  }

  retireChecklist(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/checklist/retire", { id });
  }

  consolidateEpisodes(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/episodes/consolidate", { projectID });
  }

  applyEpisode(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/episodes/apply", input);
  }

  discards(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/discard?projectID=${encodeURIComponent(projectID)}`);
  }

  sleep(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/sleep/run", { projectID }, 15_000);
  }

  guide(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/guide/refresh", { projectID }, 8000);
  }

  exportMarkdown(projectID: string): Promise<{ markdown: string }> {
    return this.request<{ markdown: string }>(`/v1/export?projectID=${encodeURIComponent(projectID)}`);
  }

  stats(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/stats?projectID=${encodeURIComponent(projectID)}`);
  }

  revalidate(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/revalidate", { projectID }, 15_000);
  }

  backfillAliases(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/aliases/backfill", { projectID });
  }

  plans(projectID: string, status?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (status) params.set("status", status);
    return this.request<Record<string, unknown>>(`/v1/plans?${params.toString()}`);
  }

  plan(projectID: string, planID: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, planID });
    return this.request<Record<string, unknown>>(`/v1/plans?${params.toString()}`);
  }

  createPlan(input: {
    project: ProjectRef;
    sessionID?: string;
    title?: string;
    goal?: string;
    scope?: string;
    acceptance?: string;
    risks?: string[];
    steps?: Array<Record<string, unknown>>;
  }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans", input);
  }

  updatePlan(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/update", input);
  }

  planStep(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/step", input);
  }

  planCheckpoint(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/checkpoint", input);
  }

  planNext(projectID: string, planID?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (planID) params.set("planID", planID);
    return this.request<Record<string, unknown>>(`/v1/plans/next?${params.toString()}`);
  }

  planResult(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/result", input);
  }

  planVerify(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/verify", input);
  }

  planLease(input: { projectID: string; planID: string; sessionID: string; ttlMs?: number }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/lease", input);
  }

  planRelease(input: { projectID: string; planID: string; sessionID: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/release", input);
  }

  planStart(input: { projectID: string; planID: string; sessionID: string; stepID?: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/plans/start", input);
  }

  recordEvidence(input: {
    project: ProjectRef;
    sessionID: string;
    tool: string;
    status: string;
    agent?: string;
    input?: unknown;
    output?: unknown;
    branch?: string;
    commitSha?: string;
  }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/evidence", input);
  }

  snapshot(projectID: string, input: { level?: string; module?: string } = {}): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (input.level) params.set("level", input.level);
    if (input.module) params.set("module", input.module);
    return this.request<Record<string, unknown>>(`/v1/snapshot?${params.toString()}`);
  }

  refreshSnapshot(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/snapshot/refresh", { projectID });
  }

  strategies(projectID: string, input: { role?: string; status?: string; query?: string; limit?: number } = {}): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (input.role) params.set("role", input.role);
    if (input.status) params.set("status", input.status);
    if (input.query) params.set("query", input.query);
    if (input.limit) params.set("limit", String(input.limit));
    return this.request<Record<string, unknown>>(`/v1/strategies?${params.toString()}`);
  }

  createStrategy(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/strategies", input);
  }

  selectStrategy(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/strategies/select", input);
  }

  applyStrategy(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/strategies/apply", input);
  }

  validateStrategy(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/strategies/validate", input);
  }

  retireStrategy(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/strategies/retire", input);
  }

  focusState(projectID: string, sessionID: string, agent?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, sessionID });
    if (agent) params.set("agent", agent);
    return this.request<Record<string, unknown>>(`/v1/focus/state?${params.toString()}`);
  }

  focusCandidates(projectID: string, sessionID: string, agent?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, sessionID });
    if (agent) params.set("agent", agent);
    return this.request<Record<string, unknown>>(`/v1/focus/candidates?${params.toString()}`);
  }

  focusSnapshots(projectID: string, status?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (status) params.set("status", status);
    return this.request<Record<string, unknown>>(`/v1/focus/snapshots?${params.toString()}`);
  }

  focusAction(action: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/focus/${action}`, input);
  }

  focusSignals(projectID: string, status?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (status) params.set("status", status);
    return this.request<Record<string, unknown>>(`/v1/focus/signals?${params.toString()}`);
  }

  focusCalibration(projectID: string, minSamples = 2): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, minSamples: String(minSamples) });
    return this.request<Record<string, unknown>>(`/v1/focus/calibration?${params.toString()}`);
  }

  metacognition(projectID: string, days = 30): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID, days: String(days) });
    return this.request<Record<string, unknown>>(`/v1/metacognition?${params.toString()}`);
  }

  ledger(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/v1/ledger?projectID=${encodeURIComponent(projectID)}`);
  }

  commitLedger(projectID: string, snapshot = false): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/ledger/commit", { projectID, snapshot }, 15_000);
  }

  pullLedger(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/ledger/pull", { projectID }, 15_000);
  }

  restoreLedger(input: { projectID: string; commitSha: string; entityType: string; entityID: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/ledger/restore", input, 15_000);
  }

  map(projectID: string, modulePath?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ projectID });
    if (modulePath) params.set("module", modulePath);
    return this.request<Record<string, unknown>>(`/v1/map?${params.toString()}`);
  }

  refreshMap(projectID: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/map/refresh", { projectID }, 15_000);
  }

  telemetry(body: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("/v1/telemetry", body, 1200);
  }

  attention(input: { project: ProjectRef; sessionID: string; signal: string; query: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/attention", input);
  }
}
