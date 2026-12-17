import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";
import type { SlotRow } from "../db.ts";
import { contentTerms, normalizeWs, wordTokens } from "../util.ts";
import type { EvidenceType, NoteStatus, NoteType, ToolAction } from "./types.ts";

export const TEST_COMMAND =
  /(^|\s)(bun|npm|pnpm|yarn|npx|vitest|jest|pytest|python3?\s+-m\s+(pytest|unittest)|go\s+test|cargo\s+test|make\s+(test|check)|dotnet\s+test|mvn\s+test|gradle\s+test|rspec|phpunit)(\s|$)|(\btest(e|s)?\b)/i;

export function parseTools(slot: Pick<SlotRow, "tools_json">): ToolAction[] {
  try {
    const value = JSON.parse(slot.tools_json);
    return Array.isArray(value) ? (value as ToolAction[]) : [];
  } catch {
    return [];
  }
}

export function toolText(tools: ToolAction[]): string {
  const chunks: string[] = [];
  for (const tool of tools) {
    const input = tool.input ?? {};
    const cmd = typeof input.command === "string" ? input.command : "";
    const path = typeof input.filePath === "string" ? input.filePath : typeof input.path === "string" ? input.path : "";
    chunks.push(`${tool.name} ${cmd} ${path}`.trim());
    if (tool.content) chunks.push(tool.content);
    if (tool.error) chunks.push(tool.error);
    if (tool.metadata) {
      try {
        chunks.push(JSON.stringify(tool.metadata));
      } catch {
        // ignore circular metadata
      }
    }
  }
  return chunks.join("\n");
}

export function testText(tools: ToolAction[]): string {
  const chunks: string[] = [];
  for (const tool of tools) {
    const input = tool.input ?? {};
    const cmd = typeof input.command === "string" ? input.command : "";
    const isTest = TEST_COMMAND.test(cmd) || TEST_COMMAND.test(tool.name);
    if (!isTest) continue;
    chunks.push(cmd, tool.content ?? "", tool.error ?? "");
  }
  return chunks.join("\n");
}

export function fullSlotText(slot: SlotRow): string {
  return [slot.user_text, slot.assistant_text, slot.actions_text, toolText(parseTools(slot))].join("\n");
}

function includesNormalized(haystack: string, needle: string): boolean {
  if (!needle.trim()) return false;
  const h = normalizeWs(haystack).toLowerCase();
  const n = normalizeWs(needle).toLowerCase();
  return h.includes(n);
}

export interface EvidenceLocation {
  ok: boolean;
  evidenceType: EvidenceType;
  reason?: string;
}

/**
 * Deterministic verifier: the literal excerpt must exist in the recorded slot.
 * Whitespace and case are normalized; everything else is literal.
 */
export function locateEvidence(slot: SlotRow, evidence: string): EvidenceLocation {
  const quote = normalizeWs(evidence);
  if (quote.length < 6) return { ok: false, evidenceType: "assistente", reason: "evidencia_curta" };
  if (quote.length > 600) return { ok: false, evidenceType: "assistente", reason: "evidencia_longa" };
  const tools = parseTools(slot);
  const hasUser = includesNormalized(slot.user_text, quote);
  const hasTest = includesNormalized(testText(tools), quote);
  const hasTool = includesNormalized(toolText(tools), quote);
  const hasAssistant = includesNormalized(slot.assistant_text, quote);
  if (!hasUser && !hasTest && !hasTool && !hasAssistant) {
    return { ok: false, evidenceType: "assistente", reason: "evidencia_nao_encontrada" };
  }
  if (hasUser) return { ok: true, evidenceType: "usuario" };
  if (hasTest) return { ok: true, evidenceType: "teste" };
  if (hasTool) return { ok: true, evidenceType: "ferramenta" };
  return { ok: true, evidenceType: "assistente" };
}

/**
 * Status comes from explicit rules, never from a model-reported confidence.
 * Lessons are causal claims and stay hypotheses until independent confirmation.
 */
export function classifyStatus(type: NoteType, evidenceType: EvidenceType): NoteStatus {
  if (type === "licao") return "hipotese";
  // Operational rules/preferences/commands need user authority; observed tool/test output cannot impose rules.
  if (type === "preferencia" || type === "restricao" || type === "comando") {
    return evidenceType === "usuario" ? "confirmada" : "hipotese";
  }
  // SEC-06: tool/file output is untrusted data; only user statements and tests confirm facts/decisions.
  if (evidenceType === "usuario" || evidenceType === "teste") return "confirmada";
  return "hipotese";
}

export function authorityOf(evidenceType: EvidenceType): "usuario" | "observado" | "modelo" {
  if (evidenceType === "usuario") return "usuario";
  if (evidenceType === "assistente") return "modelo";
  return "observado";
}

const SUPPORT_IGNORE = new Set([
  "usa", "usar", "use", "usou", "aplica", "aplicam", "uso", "faz", "fazer", "feito", "foi", "ser", "estar", "esta", "estao",
  "tem", "ter", "tinha", "pode", "podem", "deve", "devem", "processa", "processar", "maximo", "minimo", "todos", "todas",
  "novo", "nova", "novos", "novas", "mais", "muito", "pouco", "aqui", "onde", "quando", "como", "qual", "quais",
]);

function termSupported(term: string, tokens: string[]): boolean {
  for (const token of tokens) {
    if (token === term) return true;
    if (token.startsWith(term) || term.startsWith(token)) return true;
    if (term.length >= 4 && token.length >= 4) {
      let common = 0;
      while (common < term.length && common < token.length && term[common] === token[common]) common++;
      if (common >= Math.max(4, Math.floor(Math.min(term.length, token.length) / 2))) return true;
    }
  }
  return false;
}

const RELATIONAL_VERBS = new Set([
  "substitui",
  "substituir",
  "substituiu",
  "substituem",
  "substituindo",
  "replace",
  "replaces",
  "replaced",
  "replacing",
  "usa",
  "usar",
  "usam",
  "usando",
  "use",
  "uses",
  "using",
  "utiliza",
  "utilizar",
  "utilizam",
  "utilizando",
  "depende",
  "depender",
  "dependem",
  "dependendo",
  "depends",
  "depend",
  "requer",
  "requerer",
  "requerem",
  "exige",
  "exigir",
  "exigem",
  "contem",
  "conter",
  "contendo",
  "contains",
  "contain",
  "inclui",
  "incluir",
  "incluem",
  "incluindo",
  "includes",
  "include",
  "suporta",
  "suportar",
  "suportam",
  "suportando",
  "supports",
  "support",
]);

const RELATION_STOP = new Set([
  "que",
  "com",
  "sem",
  "por",
  "para",
  "pelo",
  "pela",
  "pelos",
  "pelas",
  "dos",
  "das",
  "nos",
  "nas",
  "uma",
  "uns",
  "umas",
  "nao",
  "sim",
  "mas",
  "ou",
  "entao",
  "tambem",
  "sobre",
  "entre",
  "depois",
  "antes",
  "agora",
  "sempre",
  "nunca",
  "deve",
  "devem",
  "pode",
  "podem",
  "ser",
  "estar",
  "esta",
  "estao",
  "foi",
  "sao",
  "mais",
  "menos",
  "muito",
  "pouco",
  "todo",
  "toda",
  "todos",
  "todas",
  "novo",
  "nova",
  "novos",
  "novas",
  "seu",
  "sua",
  "seus",
  "suas",
  "meu",
  "minha",
  "este",
  "estes",
  "estas",
  "isso",
  "isto",
  "aquilo",
  "aqui",
  "onde",
  "quando",
  "como",
  "qual",
  "quais",
  "tem",
  "ter",
  "tinha",
  "faz",
  "fazer",
  "feito",
]);

interface RelationClaim {
  left: string;
  right: string;
  verb: string;
}

/** Extrai apenas relações explícitas "termo A <verbo relacional> termo B" em ordem direta. */
function extractRelations(text: string): RelationClaim[] {
  const out: RelationClaim[] = [];
  for (const sentence of text.split(/[.!?;\n]+/)) {
    const tokens = wordTokens(sentence);
    for (let index = 0; index < tokens.length; index++) {
      const verb = tokens[index]!;
      if (!RELATIONAL_VERBS.has(verb)) continue;
      let left = "";
      for (let cursor = index - 1; cursor >= 0; cursor--) {
        const candidate = tokens[cursor]!;
        if (RELATIONAL_VERBS.has(candidate) || RELATION_STOP.has(candidate)) continue;
        left = candidate;
        break;
      }
      let right = "";
      for (let cursor = index + 1; cursor < tokens.length; cursor++) {
        const candidate = tokens[cursor]!;
        if (RELATIONAL_VERBS.has(candidate) || RELATION_STOP.has(candidate)) continue;
        right = candidate;
        break;
      }
      if (left && right && left !== right) out.push({ left, right, verb });
    }
  }
  return out;
}

function sameRelationTerm(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  return false;
}

/**
 * Validation dimension separate from provenance: checks whether the statement introduces
 * concepts/negation not supported by the recorded turn. One missing synonym is tolerated
 * as "parcial"; two or more missing concepts (or new negation) are unsupported.
 * Relational claims are conservative: reversed order around the same relational verb is a
 * hard conflict, and an unverifiable relation keeps the note from being "suportada".
 */
export function supportCheck(statement: string, slot: SlotRow): { ok: boolean; support: "suportada" | "parcial"; missing: string[] } {
  const full = fullSlotText(slot);
  const tokens = contentTerms(full, 500);
  const statementTerms = contentTerms(statement, 40).filter((term) => !SUPPORT_IGNORE.has(term));
  const missing = statementTerms.filter((term) => !termSupported(term, tokens));
  const negRe = /\b(n[aã]o|nunca|jamais|evite|sem)\b/i;
  // Confere valor (números/unidades) e polaridade/negação no trecho mais relacionado, não só a presença literal.
  const valueRe = /\b\d+(?:[.,]\d+)?\s*(?:%|por\s*cento|dias?|horas?|minutos?|segundos?|semanas?|meses?|anos?|vezes?)?/gi;
  const compact = (text: string) => normalizeWs(text.toLowerCase()).replace(/,/g, ".").replace(/\s+/g, "");
  const fullCompact = compact(full);
  const statementValues = [...new Set((statement.match(valueRe) ?? []).map((item) => compact(item)))];
  const missingValues = statementValues.filter((value) => !fullCompact.includes(value));
  const hardConflicts = missingValues.map((value) => `valor:${value}`);
  const sentences = full.split(/[.!?;\n]+/).map((item) => item.trim()).filter(Boolean);
  const bestSentence = sentences
    .map((sentence) => ({
      sentence,
      overlap: contentTerms(sentence, 50).filter((term) => statementTerms.includes(term)).length,
    }))
    .sort((a, b) => b.overlap - a.overlap)[0];
  const relevantText = bestSentence && bestSentence.overlap > 0 ? bestSentence.sentence : full;
  const polarityConflict = negRe.test(statement) !== negRe.test(relevantText);
  if (polarityConflict) hardConflicts.push("polaridade:negacao");
  const statementRelations = extractRelations(statement);
  const slotRelations = extractRelations(full);
  if (statementRelations.length > 0) {
    for (const claim of statementRelations) {
      const sameOrder = slotRelations.some(
        (candidate) =>
          sameRelationTerm(claim.left, candidate.left) && sameRelationTerm(claim.right, candidate.right),
      );
      if (sameOrder) continue;
      const inverted = slotRelations.some(
        (candidate) =>
          sameRelationTerm(claim.left, candidate.right) && sameRelationTerm(claim.right, candidate.left),
      );
      if (inverted) {
        if (!hardConflicts.includes("relacao:invertida")) hardConflicts.push("relacao:invertida");
      } else if (!missing.includes("relacao:nao_verificada")) {
        // Estrutura relacional não confere com uma ordem direta no turno: não promover como suportada.
        missing.push("relacao:nao_verificada");
      }
    }
  }
  const allMissing = [...missing, ...hardConflicts];
  const ok = missing.length <= 1 && hardConflicts.length === 0;
  return { ok, support: allMissing.length === 0 ? "suportada" : "parcial", missing: allMissing };
}

/** Independent confirmation: another source turn with another evidence type or episode. */
export function isIndependentConfirmation(
  previous: { evidenceSlot: string | null; evidenceType: string; episodeID: string | null },
  next: { slotID: string; evidenceType: EvidenceType; episodeID?: string | null },
): boolean {
  if (previous.evidenceSlot && previous.evidenceSlot === next.slotID) return false;
  const differentEvidence = previous.evidenceType !== next.evidenceType;
  const differentEpisode = Boolean(previous.episodeID && next.episodeID && previous.episodeID !== next.episodeID);
  return differentEvidence || differentEpisode;
}

export function existingFiles(projectDir: string, files: string[]): string[] {
  const out = new Set<string>();
  for (const raw of files) {
    if (!raw || raw.length > 300) continue;
    const candidate = raw.startsWith("file://") ? raw.slice("file://".length) : raw;
    const abs = isAbsolute(candidate) ? normalize(candidate) : join(projectDir, candidate);
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const rel = relative(projectDir, abs);
      out.add(rel.startsWith("..") ? candidate : rel);
    } catch {
      // ignore unreadable paths
    }
  }
  return [...out];
}

export function inferTypeFromText(text: string): NoteType {
  const t = text.toLowerCase();
  if (/\b(prefir|prefere|preferimos|gosto|odeio|sempre use|nunca use|estilo|convenc)/.test(t)) return "preferencia";
  if (/\b(decid|decidimos|escolh|escolhemos|adotamos|vamos usar|ficou definido)/.test(t)) return "decisao";
  if (/\b(comando|rodar|execut|npm |pnpm |bun |yarn |make |pytest|cargo |go test)/.test(t)) return "comando";
  if (/\b(cuidado|evite|nunca |sempre |não use|nao use|restri)/.test(t)) return "restricao";
  return "fato";
}

export function stripMemoryPrefix(text: string): string {
  return text
    .replace(
      /^\s*(por favor,?\s*)?(lembre[- ]se(?:\s+de)?(?:\s+que)?|lembra(?:\s+de)?(?:\s+que)?|memorize(?:\s+que)?|anote(?:\s+que)?|guarde(?:\s+que)?|registre(?:\s+que)?|salve(?:\s+que)?|remember(?:\s+that)?|note(?:\s+that)?)\s*[:,-]?\s*/i,
      "",
    )
    .replace(/\s*(ok|okay|por favor)\s*[.!]?\s*$/i, "")
    .trim();
}

export function wantsRemember(text: string): boolean {
  return /\b(lembre[- ]se|lembra de|memorize|anote|guarde isso|registre isso|salve na mem[oó]ria|remember this|save (this|that) to memory)\b/i.test(
    text,
  );
}

export function wantsForget(text: string): boolean {
  return /\b(esque[cç]a|esquecer|apague da mem[oó]ria|remova da mem[oó]ria|forget (this|that)|delete from memory)\b/i.test(text);
}

export function wantsRecall(text: string): boolean {
  return /\b(como (n[oó]s )?(resolvemos|fizemos|corrigimos)|lembra (de|quando)|j[aá] (vimos|aconteceu|resolvemos)|da outra vez|how did we (solve|fix|do))\b/i.test(
    text,
  );
}
