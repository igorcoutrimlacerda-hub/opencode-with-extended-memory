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

export class MemdClient {
  constructor(
    readonly baseUrl: string,
    readonly tokenFile: string,
    readonly timeoutMs = 1500,
  ) {}

  private token(): string {
    return readToken(this.tokenFile);
  }

  async request<T>(path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.baseUrl), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.token()}`,
        },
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

  remember(input: { project: ProjectRef; sessionID: string; text: string; type?: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/remember", input);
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

  telemetry(body: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("/v1/telemetry", body, 1200);
  }

  attention(input: { project: ProjectRef; sessionID: string; signal: string; query: string }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/v1/attention", input);
  }
}
