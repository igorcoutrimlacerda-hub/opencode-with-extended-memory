import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { currentPlan } from "../core/plans.ts";
import { activeChecklist } from "../core/checklist.ts";
import type { RagChannelName } from "./types.ts";

const EPISODIC_RE = /\b(erro|error|problema|falh(a|ou|ar)|antes|anterior|passado|resolveu|solu[cç][aã]o|lembra|epis[oó]dio|voltou|aconteceu|reincid)\w*/i;
const TEMPORAL_RE = /\b(quando|mudou|mudan[cç]a|recente|u?ltimo|commit|hist[oó]rico|evento|depois|antes|evolu)\w*/i;
const CODE_RE = /(\b(arquivo|file|fun[cç][aã]o|function|classe|class|interface|m[eé]todo|method|m[oó]dulo|module|importa|import|implement\w*|c[oó]digo|code|bug|erro|error|stack|teste|test|onde fica)\b|[A-Za-z0-9_./-]+\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|cs|swift)\b)/i;
const DOCUMENT_RE = /\b(documenta[cç][aã]o|documentation|readme|adr|manual|especifica[cç][aã]o|spec|contrato|como usar|guia|tutorial|docs?)\b/i;
const GRAPH_RE = /\b(impacto|afeta|afetad\w*|relacionad\w*|depend\w*|conectad\w*|quem usa|onde (é|e) usado|graph|grafo)\b/i;

export function routeChannels(store: Store, config: Config, projectID: string, query: string): RagChannelName[] {
  const channels: RagChannelName[] = ["semantic"];
  if (currentPlan(store, projectID)) channels.unshift("planning");
  else if (/\b(plano|etapa|checkpoint|pr[oó]ximo passo|objetivo)\b/i.test(query)) channels.unshift("planning");
  if (activeChecklist(store, projectID, 7).length > 0) channels.push("procedural");
  if (config.rag?.enabled) {
    if (EPISODIC_RE.test(query)) channels.push("episodic");
    if (TEMPORAL_RE.test(query)) channels.push("temporal");
    if (config.rag.indexCode !== false && CODE_RE.test(query)) channels.push("code");
    if (config.rag.indexDocuments !== false && DOCUMENT_RE.test(query)) channels.push("document");
    if (
      config.rag.indexGraph !== false &&
      (GRAPH_RE.test(query) || CODE_RE.test(query) || EPISODIC_RE.test(query) || DOCUMENT_RE.test(query))
    ) {
      channels.push("graph");
    }
  }
  return [...new Set(channels)];
}
