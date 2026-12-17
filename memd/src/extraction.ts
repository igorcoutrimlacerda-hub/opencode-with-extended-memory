import type { Config } from "./config.ts";
import type { NoteRow, ProjectRow, SlotRow, Store } from "./db.ts";
import { clip, jaccard, normalizeWs, now, parseJsonLoose, randomId, sha1 } from "./util.ts";
import { applyEpisodeLesson, episodeSlots } from "./core/episodes.ts";
import { saveVerifiedNote } from "./core/notes.ts";
import { upsertTask } from "./core/tasks.ts";
import type { EpisodeLesson, ExtractionResult, NoteProposal, Scope, TaskProposal } from "./core/types.ts";
import { NOTE_TYPES } from "./core/types.ts";
import { searchNotes } from "./core/search.ts";
import { extractEpisodePrompt, extractTurnPrompt, generateText, LLMError, llmBlocked, llmProviderName, markLLMBlocked, auxUsageToday } from "./llm.ts";
import { isExternalProcessingAllowed } from "./core/privacy.ts";
import { locateEvidence, parseTools } from "./core/verify.ts";

export interface ExtractResult {
  notes: number;
  duplicates: number;
  rejected: number;
  tasks: number;
  source: "deterministico" | "modelo" | "misto";
}

/**
 * High-precision patterns only. The auxiliary model is allowed to be unavailable;
 * the deterministic pass keeps explicit decisions and preferences alive.
 */
export function deterministicProposals(slot: SlotRow): NoteProposal[] {
  const text = normalizeWs(slot.user_text);
  if (text.length < 12 || text.length > 4000) return [];
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 12 && sentence.length <= 300);
  const out: NoteProposal[] = [];
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    if (/\b(lembre[- ]se|memorize|anote|guarde isso|registre isso)\b/.test(lower)) continue;
    let type: NoteProposal["type"];
    if (/\b(sempre|nunca|prefir[ao]|preferimos|evite|não use|nao use)\b/.test(lower)) {
      type = /\b(nunca|evite|não use|nao use)\b/.test(lower) ? "restricao" : "preferencia";
    } else if (/\b(decidimos|ficou definido|vamos usar|adotamos|escolhemos)\b/.test(lower)) {
      type = "decisao";
    } else if (/\b(o comando|comando é|comando e|para rodar|para testar)\b/.test(lower) && /\b(rodar|executar|testar)\b/.test(lower)) {
      type = "comando";
    } else {
      continue;
    }
    out.push({
      statement: clip(sentence, 300),
      type,
      scope: /\b(todos os projetos|qualquer projeto|globalmente)\b/i.test(sentence) ? "global" : "projeto",
      evidence: sentence,
    });
    if (out.length >= 2) break;
  }
  return out;
}

function applyProposals(
  store: Store,
  config: Config,
  project: ProjectRow,
  slot: SlotRow,
  proposals: NoteProposal[],
  source: string,
  allowScopeGlobal: boolean,
): ExtractResult {
  const result: ExtractResult = { notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "deterministico" };
  for (const proposal of proposals) {
    const location = locateEvidence(slot, proposal.evidence);
    // SEC-06: durable model/user proposals backed only by tool/file output are never trusted as global.
    const toolBacked = location.ok && location.evidenceType === "ferramenta";
    const safeProposal = toolBacked ? { ...proposal, scope: "projeto" as Scope } : proposal;
    const saved = saveVerifiedNote(
      store,
      project,
      slot,
      safeProposal,
      { source, allowScopeGlobal: allowScopeGlobal && !toolBacked },
      config.embeddings,
    );
    if (saved.note) saved.duplicate ? result.duplicates++ : result.notes++;
    else result.rejected++;
  }
  return result;
}

export function sanitizeProposals(raw: unknown, config: Config): NoteProposal[] {
  if (!Array.isArray(raw)) return [];
  const allowGlobal = config.llm.allowGlobalScope === true;
  const out: NoteProposal[] = [];
  for (const item of raw.slice(0, Math.max(1, config.llm.maxNotesPerTurn))) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    const statement = typeof value.statement === "string" ? value.statement : "";
    const evidence = typeof value.evidence === "string" ? value.evidence : "";
    if (statement.length < 6 || evidence.length < 6) continue;
    const type = typeof value.type === "string" && (NOTE_TYPES as string[]).includes(value.type) ? (value.type as NoteProposal["type"]) : undefined;
    // SEC-06: model-proposed global scope is blocked by default; only explicit opt-in keeps it.
    const scope: Scope | undefined =
      value.scope === "global" ? (allowGlobal ? "global" : "projeto") : value.scope === "projeto" ? "projeto" : undefined;
    const files = Array.isArray(value.files) ? value.files.filter((file): file is string => typeof file === "string") : [];
    out.push({
      statement: statement.slice(0, 300),
      type,
      scope,
      evidence: evidence.slice(0, 600),
      files,
      conditions: typeof value.conditions === "string" ? value.conditions.slice(0, 300) : undefined,
      replaces: typeof value.replaces === "string" ? value.replaces : undefined,
      roles: Array.isArray(value.roles) ? value.roles.filter((role): role is string => typeof role === "string") : undefined,
    });
  }
  return out;
}

function hasJSONItems(text: string): boolean {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) && value.length > 0;
  } catch {
    return false;
  }
}

function isTrivialTurn(slot: SlotRow): boolean {
  if (parseTools(slot).length > 0) return false;
  if (slot.actions_text.trim().length > 0) return false;
  if (hasJSONItems(slot.files_json) || hasJSONItems(slot.commands_json) || hasJSONItems(slot.errors_json)) return false;
  return slot.user_text.trim().length < 160 && slot.assistant_text.trim().length < 600;
}

function hasEpisodeActivity(slots: SlotRow[]): boolean {
  return slots.some(
    (slot) =>
      parseTools(slot).length > 0 ||
      slot.actions_text.trim().length > 0 ||
      hasJSONItems(slot.errors_json) ||
      hasJSONItems(slot.commands_json),
  );
}

export async function extractTurn(store: Store, config: Config, slotID: string): Promise<ExtractResult> {
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
  if (!slot) return { notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "deterministico" };
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [slot.project_id]);
  if (!project) return { notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "deterministico" };
  const slotHash = sha1(
    [slot.user_text, slot.assistant_text, slot.actions_text, slot.tools_json, slot.files_json, slot.commands_json, slot.errors_json].join("\n"),
  );
  if (slot.extract_hash === slotHash && slot.extract_result) {
    try {
      return JSON.parse(slot.extract_result) as ExtractResult;
    } catch {
      // fall through and re-extract
    }
  }
  const stash = (result: ExtractResult): ExtractResult => {
    store.run("UPDATE slots SET extract_hash = ?, extracted_at = ?, extract_result = ? WHERE id = ?", [
      slotHash,
      now(),
      JSON.stringify(result),
      slot.id,
    ]);
    return result;
  };

  const deterministicProposalsList = deterministicProposals(slot);
  // Deterministic proposals come from the user's own text (authority: usuario); tool evidence is still downgraded by saveVerifiedNote.
  const deterministic = applyProposals(store, config, project, slot, deterministicProposalsList, "deterministico", true);
  if (!isExternalProcessingAllowed(config, project.id)) return deterministic;
  const blocked = llmBlocked(store, config);
  if (!config.llm.enabled || blocked.blocked) {
    if (blocked.blocked) {
      store.run("INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'llm_bloqueado', ?)", [
        randomId("disc"),
        project.id,
        slot.session_id,
        now(),
        JSON.stringify({ slotID, until: blocked.until, reason: blocked.reason }),
      ]);
    }
    return deterministic;
  }
  if (auxUsageToday(store, config).exceeded) return deterministic;
  if (config.llm.skipTrivialTurns !== false && deterministicProposalsList.length === 0 && isTrivialTurn(slot)) {
    return stash(deterministic);
  }

  const similar = searchNotes(store, {
    projectID: project.id,
    query: `${slot.user_text}\n${slot.assistant_text}`,
    includeHypotheses: true,
    includeGlobal: true,
    limit: 8,
  }).map((hit) => hit.note);

  const started = now();
  try {
    const prompt = extractTurnPrompt(config, slot, similar);
    const { text, usage } = await generateText(config, prompt, store);
    const parsed = parseJsonLoose<ExtractionResult>(text);
    if (!parsed) throw new LLMError("resposta_invalida");
    const proposals = sanitizeProposals(parsed.notes, config);
    const model =
      proposals.length === 0
        ? ({ notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "modelo" } as ExtractResult)
        : applyProposals(store, config, project, slot, proposals, "extrator", config.llm.allowGlobalScope === true);
    let tasks = 0;
    if (Array.isArray(parsed.tasks)) {
      for (const task of parsed.tasks.slice(0, 3) as TaskProposal[]) {
        if (!task || typeof task.title !== "string" || task.title.trim().length < 3) continue;
        const nextSteps = typeof task.next_steps === "string" ? task.next_steps.slice(0, 500) : undefined;
        upsertTask(store, project.id, { ...task, next_steps: nextSteps }, slot.id);
        tasks++;
      }
    }
    store.run(
      "INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, latency_ms, finish) VALUES(?, ?, ?, ?, 'aux', 'extract_turn', ?, ?, ?, ?, ?, 'ok')",
      [
        randomId("call"),
        project.id,
        slot.session_id,
        started,
        llmProviderName(config),
        config.llm.modelID,
        usage?.inputTokens ?? Math.ceil(prompt.length / 4),
        usage?.outputTokens ?? Math.ceil(text.length / 4),
        now() - started,
      ],
    );
    return stash({
      notes: deterministic.notes + model.notes,
      duplicates: deterministic.duplicates + model.duplicates,
      rejected: deterministic.rejected + model.rejected,
      tasks,
      source: model.notes + model.duplicates > 0 ? "misto" : "deterministico",
    });
  } catch (error) {
    const failure = error as LLMError;
    if (failure.rateLimited) {
      const until = now() + (failure.retryAfterMs ?? 30 * 60_000);
      markLLMBlocked(store, until, failure.message, config);
    }
    store.run(
      "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'extracao_falhou', ?)",
      [randomId("disc"), project.id, slot.session_id, now(), JSON.stringify({ slotID, error: String(failure.message) })],
    );
    if (failure.rateLimited) throw failure;
    return stash(deterministic);
  }
}

export async function extractEpisode(store: Store, config: Config, episodeID: string): Promise<{ updated: boolean; reason?: string }> {
  const episode = store.get<{ id: string; project_id: string }>("SELECT id, project_id FROM episodes WHERE id = ?", [episodeID]);
  if (!episode) return { updated: false, reason: "episodio_inexistente" };
  if (!isExternalProcessingAllowed(config, episode.project_id)) return { updated: false, reason: "processamento_externo_restringido" };
  const blocked = llmBlocked(store, config);
  if (!config.llm.enabled || blocked.blocked) {
    if (blocked.blocked) throw new LLMError("llm_bloqueado", { rateLimited: true, retryAfterMs: Math.max(60_000, blocked.until - now()) });
    return { updated: false, reason: "llm_desativado" };
  }
  if (auxUsageToday(store, config).exceeded) return { updated: false, reason: "orcamento_auxiliar_excedido" };
  const slots = episodeSlots(store, episodeID);
  if (slots.length === 0) return { updated: false, reason: "episodio_vazio" };
  if (!hasEpisodeActivity(slots)) {
    applyEpisodeLesson(store, episodeID, {});
    return { updated: true, reason: "sem_atividade" };
  }
  const row = store.get<import("./db.ts").EpisodeRow>("SELECT * FROM episodes WHERE id = ?", [episodeID])!;
  try {
    const prompt = extractEpisodePrompt(config, row, slots);
    const started = now();
    const { text, usage } = await generateText(config, prompt, store);
    const lesson = parseJsonLoose<EpisodeLesson>(text);
    store.run(
      "INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, latency_ms, finish) VALUES(?, ?, ?, ?, 'aux', 'extract_episode', ?, ?, ?, ?, ?, ?)",
      [
        randomId("call"),
        episode.project_id,
        row.session_id,
        started,
        llmProviderName(config),
        config.llm.modelID,
        usage?.inputTokens ?? Math.ceil(prompt.length / 4),
        usage?.outputTokens ?? Math.ceil(text.length / 4),
        now() - started,
        lesson ? "ok" : "invalid",
      ],
    );
    if (!lesson) return { updated: false, reason: "resposta_invalida" };
    const applied = applyEpisodeLesson(store, episodeID, lesson);
    return { updated: applied.updated, reason: applied.rejected };
  } catch (error) {
    const failure = error as LLMError;
    if (failure.rateLimited) {
      markLLMBlocked(store, now() + (failure.retryAfterMs ?? 30 * 60_000), failure.message, config);
      throw failure;
    }
    return { updated: false, reason: failure.message };
  }
}

/** Notes with the same statement in different projects are worth surfacing as global candidates. */
export function suggestGlobal(store: Store, projectID: string, note: NoteRow): boolean {
  if (note.scope === "global") return false;
  const others = store.all<NoteRow>(
    "SELECT * FROM notes WHERE valid = 1 AND scope = 'projeto' AND project_id != ? AND type = ? LIMIT 200",
    [projectID, note.type],
  );
  return others.some((other) => jaccard(other.statement, note.statement) >= 0.82);
}
