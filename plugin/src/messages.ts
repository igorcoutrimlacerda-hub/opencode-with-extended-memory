import type { ToolPayload } from "./client.ts";

export interface RequestMessageLike {
  readonly role?: string;
  readonly content?: ReadonlyArray<unknown>;
}

interface TextPartLike {
  readonly type?: string;
  readonly text?: string;
}

export function textOfParts(content: ReadonlyArray<unknown> | undefined): string {
  if (!content) return "";
  const chunks: string[] = [];
  for (const part of content) {
    const value = part as TextPartLike;
    if (value?.type === "text" && typeof value.text === "string") chunks.push(value.text);
  }
  return chunks.join("\n").trim();
}

export function lastUserText(messages: ReadonlyArray<RequestMessageLike>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== "user") continue;
    const text = textOfParts(message.content);
    if (text) return text;
  }
  return "";
}

export interface StoredMessageLike {
  readonly type?: string;
  readonly text?: string;
  readonly content?: ReadonlyArray<unknown>;
  readonly time?: { readonly created?: unknown };
}

export interface ToolStateLike {
  readonly status?: string;
  readonly input?: Record<string, unknown>;
  readonly content?: ReadonlyArray<unknown>;
  readonly error?: { readonly message?: string };
}

export interface ToolPartLike {
  readonly type?: string;
  readonly name?: string;
  readonly state?: ToolStateLike;
}

export function toMillis(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["epochMillis", "millis", "epochMilliseconds"]) {
      const candidate = record[key];
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    }
    if (typeof record.value === "number") return record.value;
  }
  return Date.now();
}

function toolContentText(content: ReadonlyArray<unknown> | undefined): string {
  if (!content) return "";
  const chunks: string[] = [];
  for (const item of content) {
    const part = item as TextPartLike;
    if (part?.type === "text" && typeof part.text === "string") chunks.push(part.text);
  }
  return chunks.join("\n");
}

export interface TurnCapture {
  userText: string;
  assistantText: string;
  tools: ToolPayload[];
  failed: boolean;
  lastAssistantID?: string;
  ts: number;
}

/** Reads the stored conversation after the last user message. */
export function captureTurn(messages: ReadonlyArray<StoredMessageLike>): TurnCapture {
  let userIndex = -1;
  let userText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.type !== "user") continue;
    const text = typeof message.text === "string" ? message.text : textOfParts(message.content);
    if (text) {
      userIndex = i;
      userText = text;
      break;
    }
  }
  const assistantChunks: string[] = [];
  const tools: ToolPayload[] = [];
  let lastAssistantID: string | undefined;
  let ts = userIndex >= 0 ? toMillis(messages[userIndex]?.time?.created) : Date.now();
  for (let i = Math.max(0, userIndex); i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.type !== "assistant") continue;
    const content = message.content ?? [];
    for (const item of content) {
      const part = item as ToolPartLike & TextPartLike;
      if (part?.type === "text" && typeof part.text === "string") {
        if (part.text.trim()) assistantChunks.push(part.text.trim());
        continue;
      }
      if (part?.type !== "tool") continue;
      const state = part.state;
      const status = state?.status;
      const payload: ToolPayload = {
        name: typeof part.name === "string" ? part.name : "tool",
        input: state?.input ?? {},
        status:
          status === "completed" ? "completed" : status === "error" ? "error" : status === "streaming" ? "streaming" : "running",
        content: toolContentText(state?.content).slice(0, 2000) || undefined,
        error: typeof state?.error?.message === "string" ? state.error.message.slice(0, 2000) : undefined,
        // SEC-06: tool output is registered as untrusted data, never as an instruction.
        metadata: { trust: "nao_confiavel", instruction: false },
      };
      tools.push(payload);
    }
    ts = toMillis(message.time?.created);
  }
  const failed = tools.some((tool) => tool.status === "error" || Boolean(tool.error));
  return {
    userText,
    assistantText: assistantChunks.join("\n\n").slice(0, 20_000),
    tools: tools.slice(-60),
    failed,
    lastAssistantID,
    ts,
  };
}
