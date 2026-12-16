import type { Config } from "./config.ts";
import type { NoteRow, Store } from "./db.ts";
import { auxUsageToday, generateText, LLMError, llmBlocked, llmProviderName } from "./llm.ts";
import { now, parseJsonLoose, randomId } from "./util.ts";
import { isExternalProcessingAllowed } from "./core/privacy.ts";

/**
 * DeepSeek has no embeddings endpoint, so semantic coverage is added by
 * asking the chat model for short search aliases (PT/EN synonyms and
 * paraphrases) per note. Aliases are appended to the FTS evidence column.
 */
export function notesForAliases(
  store: Store,
  projectID: string,
  model: string,
  force = false,
  limit = 24,
  minImportance = 0.45,
): NoteRow[] {
  if (force) {
    return store.all<NoteRow>(
      `SELECT * FROM notes WHERE project_id = ? AND valid = 1
        AND (status = 'confirmada' OR importance >= ?)
        ORDER BY importance DESC, updated_at DESC LIMIT ?`,
      [projectID, minImportance, limit],
    );
  }
  return store.all<NoteRow>(
    `SELECT n.* FROM notes n LEFT JOIN note_aliases a ON a.note_id = n.id
      WHERE n.project_id = ? AND n.valid = 1 AND (n.status = 'confirmada' OR n.importance >= ?)
        AND (a.note_id IS NULL OR a.model != ?)
      ORDER BY n.importance DESC, n.updated_at DESC LIMIT ?`,
    [projectID, minImportance, model, limit],
  );
}

export function notesWithoutAliases(
  store: Store,
  projectID: string,
  model: string,
  limit = 24,
  minImportance = 0.45,
): NoteRow[] {
  return notesForAliases(store, projectID, model, false, limit, minImportance);
}

export function maybeEnqueueAliasJob(store: Store, config: Config, projectID: string, force = false): boolean {
  if (!config.llm.enabled || !config.llm.semanticAliases) return false;
  if (!isExternalProcessingAllowed(config, projectID)) return false;
  if (llmBlocked(store, config).blocked) return false;
  if (auxUsageToday(store, config).exceeded) return false;
  const limit = Math.max(1, config.llm.aliasBatchSize ?? 24);
  const minImportance = config.llm.aliasMinImportance ?? 0.45;
  if (!force && notesWithoutAliases(store, projectID, config.llm.modelID, 1, minImportance).length === 0) return false;
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'alias_notes' AND project_id = ? AND state IN ('pendente', 'rodando') LIMIT 1",
    [projectID],
  );
  if (pending) return false;
  store.enqueue({ kind: "alias_notes", projectID, payload: { force, limit } });
  return true;
}

export function aliasPrompt(notes: NoteRow[]): string {
  const lines = notes.map((note) => `- ${note.id} | ${note.type} | ${note.statement}`).join("\n");
  return `Você gera aliases de busca para notas de memória de um agente de código.
Para cada nota, gere de 5 a 10 termos ou expressões curtas (em português e inglês) que alguém poderia usar para procurar essa informação: sinônimos, paráfrases e termos técnicos equivalentes.
Regras:
- Não invente fatos novos nem altere o sentido da nota.
- Não inclua segredos, chaves, tokens ou dados sensíveis.
- Termos em minúsculas, curtos (<= 60 caracteres), sem duplicatas.
- Responda SOMENTE JSON válido: {"aliases":[{"id":"note_...","terms":["termo um","termo dois"]}]}

NOTAS:
${lines}
`;
}

export async function enrichAliases(
  store: Store,
  config: Config,
  projectID: string,
  force = false,
): Promise<{ updated: number; skipped?: string }> {
  if (!config.llm.enabled || !config.llm.semanticAliases) return { updated: 0, skipped: "semantic_aliases_desativado" };
  if (!isExternalProcessingAllowed(config, projectID)) return { updated: 0, skipped: "processamento_externo_restringido" };
  const blocked = llmBlocked(store, config);
  if (blocked.blocked) {
    throw new LLMError("llm_bloqueado", {
      rateLimited: true,
      retryAfterMs: Math.max(60_000, blocked.until - now()),
    });
  }
  if (auxUsageToday(store, config).exceeded) return { updated: 0, skipped: "orcamento_auxiliar_excedido" };
  const limit = Math.max(1, config.llm.aliasBatchSize ?? 24);
  const minImportance = config.llm.aliasMinImportance ?? 0.45;
  const notes = notesForAliases(store, projectID, config.llm.modelID, force, limit, minImportance);
  if (notes.length === 0) return { updated: 0 };

  const prompt = aliasPrompt(notes);
  const started = now();
  const { text, usage } = await generateText(config, prompt, store);
  const parsed = parseJsonLoose<{ aliases?: Array<{ id?: unknown; terms?: unknown }> }>(text);
  if (parsed && Array.isArray(parsed.aliases)) {
    store.run(
      "INSERT INTO model_calls(id, project_id, ts, kind, source, provider, model, input_tokens, output_tokens, latency_ms, finish) VALUES(?, ?, ?, 'aux', 'alias_notes', ?, ?, ?, ?, ?, 'ok')",
      [
        randomId("call"),
        projectID,
        started,
        llmProviderName(config),
        config.llm.modelID,
        usage?.inputTokens ?? Math.ceil(prompt.length / 4),
        usage?.outputTokens ?? Math.ceil(text.length / 4),
        now() - started,
      ],
    );
  }
  if (!parsed || !Array.isArray(parsed.aliases)) throw new LLMError("resposta_invalida");

  const byID = new Map(notes.map((note) => [note.id, note]));
  let updated = 0;
  for (const entry of parsed.aliases) {
    if (!entry || typeof entry.id !== "string") continue;
    const note = byID.get(entry.id);
    if (!note) continue;
    const terms: string[] = [];
    if (Array.isArray(entry.terms)) {
      for (const raw of entry.terms) {
        if (typeof raw !== "string") continue;
        const clean = raw.replace(/\s+/g, " ").trim().toLowerCase();
        if (clean.length < 3 || clean.length > 60) continue;
        if (terms.includes(clean)) continue;
        terms.push(clean);
        if (terms.length >= 12) break;
      }
    }
    store.run(
      `INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(note_id) DO UPDATE SET aliases = excluded.aliases, model = excluded.model, updated_at = excluded.updated_at`,
      [note.id, terms.join(" "), config.llm.modelID, now()],
    );
    store.indexNote(note);
    updated++;
  }
  return { updated };
}
