import type { Config } from "./config.ts";
import type { EpisodeRow, NoteRow, SlotRow, Store } from "./db.ts";
import { clip, expandHome, now, readJson } from "./util.ts";
import { parseTools } from "./core/verify.ts";

export class LLMError extends Error {
  readonly rateLimited: boolean;
  readonly retryAfterMs?: number;
  readonly status?: number;

  constructor(message: string, options: { rateLimited?: boolean; retryAfterMs?: number; status?: number } = {}) {
    super(message);
    this.name = "LLMError";
    this.rateLimited = options.rateLimited ?? false;
    this.retryAfterMs = options.retryAfterMs;
    this.status = options.status;
  }
}

interface ServiceInfo {
  url?: string;
  password?: string;
}

export function discoverService(config: Config): { url: string; password: string } | undefined {
  const candidates = [
    process.env.OPENCODE_SERVICE_FILE,
    expandHome(config.llm.serviceFile),
    expandHome("~/.local/state/opencode/service.json"),
    expandHome("~/.config/opencode/service.json"),
  ].filter((value): value is string => Boolean(value));
  for (const file of candidates) {
    const info = readJson<ServiceInfo>(file);
    if (info?.url && info.password) return { url: info.url, password: info.password };
  }
  return undefined;
}

export async function generateText(config: Config, prompt: string): Promise<{ text: string; inputChars: number }> {
  if (!config.llm.enabled) throw new LLMError("llm_desativado");
  const service = discoverService(config);
  if (!service) throw new LLMError("servico_opencode_indisponivel");
  let response: Response;
  try {
    response = await fetch(new URL("/api/experimental/generate/text", service.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
      },
      body: JSON.stringify({
        prompt,
        model: { providerID: config.llm.providerID, id: config.llm.modelID },
      }),
      signal: AbortSignal.timeout(config.llm.timeoutMs),
    });
  } catch (error) {
    throw new LLMError(`falha_de_rede: ${(error as Error).message}`);
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof body.text !== "string") {
    const message = typeof body.message === "string" ? body.message : `http_${response.status}`;
    throw new LLMError(message, {
      rateLimited: response.status === 429 || body.reason === "rate_limit",
      retryAfterMs: typeof body.retryAfterMs === "number" ? body.retryAfterMs : undefined,
      status: response.status,
    });
  }
  return { text: body.text, inputChars: prompt.length };
}

export function llmBlocked(store: Store): { blocked: boolean; until: number; reason: string } {
  const state = store.metaJson<{ until?: number; reason?: string }>("llm_state", {});
  const until = state.until ?? 0;
  return { blocked: until > now(), until, reason: state.reason ?? "" };
}

export function markLLMBlocked(store: Store, until: number, reason: string): void {
  store.metaSetJson("llm_state", { until, reason, at: now() });
}

function slotExcerpt(slot: SlotRow, maxChars: number): string {
  const tools = parseTools(slot)
    .slice(0, 30)
    .map((tool) => {
      const command = typeof tool.input?.command === "string" ? `\ncomando: ${tool.input.command}` : "";
      return `[${tool.name}:${tool.status ?? "?"}]${command}${tool.error ? `\nerro: ${tool.error.slice(0, 800)}` : ""}${
        tool.content ? `\nsaída: ${tool.content.slice(0, 900)}` : ""
      }`;
    })
    .join("\n");
  return clip(
    [
      `USUÁRIO:\n${slot.user_text}`,
      `ASSISTENTE:\n${slot.assistant_text}`,
      `AÇÕES:\n${slot.actions_text}`,
      `FERRAMENTAS:\n${tools}`,
      `ARQUIVOS: ${slot.files_json}`,
      `COMANDOS: ${slot.commands_json}`,
      `ERROS: ${slot.errors_json}`,
      `BRANCH: ${slot.branch} COMMIT: ${slot.commit_sha}`,
    ].join("\n\n"),
    maxChars,
  );
}

export function extractTurnPrompt(config: Config, slot: SlotRow, similar: NoteRow[]): string {
  const notes = similar
    .slice(0, 20)
    .map((note) => `- ${note.id} | ${note.type} | ${note.status} | ${note.statement}`)
    .join("\n");
  return `Você é o extrator de memória de um assistente de código. Analise UM turno e proponha apenas memória durável, verificável e útil em turnos futuros.

Regras:
- "Não extrair" é o caso comum. Máximo de ${config.llm.maxNotesPerTurn} notas.
- Cada nota precisa de um trecho LITERAL copiado do turno como evidência. Não parafraseie a evidência.
- Tipos: fato, decisao, preferencia, comando, licao, restricao.
- Uma lição causal (por que algo funcionou/falhou) é hipótese, mesmo que pareça óbvia.
- Preferências, decisões e fatos declarados pelo usuário são confirmações.
- Registre caminhos de arquivos somente se aparecerem no turno e existirem no projeto.
- Atualize tarefas existentes em vez de criar duplicatas. Use o id quando estiver claro.
- Nunca inclua segredos, chaves, tokens ou conteúdo de arquivos sensíveis.
- Responda SOMENTE com JSON válido, sem markdown.

Formato:
{"notes":[{"statement":"frase curta e atômica (<=300 caracteres)","type":"fato|decisao|preferencia|comando|licao|restricao","scope":"projeto|global","evidence":"trecho literal do turno","files":["caminho/relativo"],"conditions":"quando se aplica (opcional)","replaces":"id de nota substituída (opcional)"}],"tasks":[{"id":"task_... (opcional)","title":"...","state":"aberta|concluida|descartada","next_steps":"...","detail":"..."}],"episode_boundary":false}

Memória semelhante já existente (para reforçar ou substituir):
${notes || "(nenhuma)"}

TURNO A ANALISAR:
${slotExcerpt(slot, config.llm.maxInputChars)}
`;
}

export function extractEpisodePrompt(config: Config, episode: EpisodeRow, slots: SlotRow[]): string {
  const transcript = slots
    .slice(-30)
    .map(
      (slot, index) =>
        `--- turno ${index + 1} (${slot.id}) ---\n${slotExcerpt(slot, Math.max(2000, Math.floor(config.llm.maxInputChars / 6)))}`,
    )
    .join("\n\n");
  return `Você consolida um episódio de trabalho de um assistente de código. Extraia o objetivo, o desfecho e, se houver, UMA lição reutilizável com condições claras.

Regras:
- A lição deve ser curta, acionável e condicionada ("quando X, verifique Y antes de Z").
- Não invente causas. Se os dados não sustentarem uma lição, use string vazia.
- A evidência deve ser um trecho LITERAL de um dos turnos.
- "trigger" é a situação que dispara a lição; "instruction" é a ação curta a tomar.
- Responda SOMENTE com JSON válido.

Formato:
{"goal":"...","outcome":"...","symptom":"...","lesson":"...","conditions":"...","evidence":"trecho literal","trigger":"...","instruction":"...","discarded":["..."],"steps":["..."]}

OBJETIVO REGISTRADO: ${episode.goal}
DESFECHO REGISTRADO: ${episode.outcome}

TRANSCRIÇÃO:
${transcript}
`;
}

export function reflectPrompt(focus: string, candidates: NoteRow[], board: string): string {
  const list = candidates
    .slice(0, 30)
    .map((note) => `- ${note.id} | ${note.status} | ${note.type} | ${note.statement}`)
    .join("\n");
  return `Você mantém um quadro de trabalho curto para um assistente de código. Receba o foco atual, o quadro anterior e candidatos de memória. Decida o que permanece relevante AGORA.

Regras:
- O quadro é temporário e específico da sessão; no máximo 12 linhas curtas.
- Remova o que não for mais relevante; não copie notas inteiras.
- Não invente informação; use apenas o foco, o quadro e os candidatos.
- Responda SOMENTE com JSON válido: {"whiteboard":"linhas separadas por \\n"}

FOCO ATUAL:
${clip(focus, 2000)}

QUADRO ANTERIOR:
${board || "(vazio)"}

CANDIDATOS:
${list || "(nenhum)"}
`;
}
