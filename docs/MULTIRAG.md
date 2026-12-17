# Multi-RAG — Arquitetura de recuperação especializada

> **Idioma:** [Português](MULTIRAG.md) | [English](en/MULTIRAG.md)

Complemento ao [SISTEMA.md](SISTEMA.md). O Multi-RAG fica entre o reflexo/consulta e a injeção no prompt, dentro do próprio `memd`, mantendo SQLite, plugin e ledger Git existentes.

## Fluxo

```text
inject / search / POST /v1/rag/retrieve
        │
        ▼
rag/orchestrator ──► rag/router (sinais determinísticos da consulta)
        │
        ├─ semantic   (notes, FTS5, aliases, embeddings hash)
        ├─ planning   (plano ativo, etapa, checkpoint, notas ligadas)
        ├─ procedural (checklist ativo)
        ├─ episodic   (episodes: goal/outcome/symptom/lesson)
        ├─ temporal   (ledger_commits, ledger_events)
        ├─ code       (code_chunks + FTS5, AST/regex)
        ├─ document   (document_chunks + FTS5)
        └─ graph      (graph_nodes/graph_edges, expansão 1–2 hops)
        │
        ▼
rag/fusion (RRF entre canais + dedup por entidade + rerank determinístico)
        │
        ▼
rag/budget (cotas por canal, redistribuição e teto global rag.maxContextTokens)
        │
        ▼
inject.ts (seções do adendo dinâmico)
```

## Canais e roteamento

| Canal | Fonte | Roteamento |
| --- | --- | --- |
| `planning` | `plans`, `plan_steps`, notas ligadas | plano ativo ou menção a plano/etapa/checkpoint |
| `procedural` | `checklist` ativa | checklist ativa no projeto |
| `semantic` | `notes`, `notes_fts`, `note_aliases`, `embeddings` | sempre |
| `episodic` | `episodes` | sinais de erro/problema/antes/anterior/voltou/reincidência |
| `temporal` | `ledger_commits`, `ledger_events` | sinais de quando/último/commit/mudança/histórico |
| `code` | `code_chunks` + `code_chunks_fts` | arquivo/função/classe/código/teste/erro/stack ou caminho de arquivo |
| `document` | `document_chunks` + `document_chunks_fts` | documentação/readme/adr/manual/guia/spec/tutorial |
| `graph` | `graph_nodes`, `graph_edges` | impacto/afeta/depende/relação ou junto com code/document/episódio |

Cada canal devolve `RetrievedItem` (`rag/types.ts`) com entidade, texto compacto, score, ponteiros, authority/validation/status do item, `stale` e tokens estimados.

## Fusão, rerank e orçamento

- `ral/fusion.ts`: RRF (`1/(rrfK + rank)`), deduplicação por `entityType:entityID` e rerank determinístico (status confirmada/hipótese, authority usuário/observado/modelo, validation, stale).
- `rag/budget.ts`: cotas iniciais (`planning 14%`, `procedural 7%`, `semantic 25%`, `episodic 16%`, `temporal 6%`, `code 15%`, `document 7%`, `graph 10%`), máximo de itens por canal e redistribuição do orçamento restante.
- Teto global efetivo do adendo: `min(injection.dynamicTokens, rag.maxContextTokens)` com corte rígido no final de `buildDynamicBlock`.
- **RAG-03 (estimativa de tokens):** `estimateTokens` em `memd/src/util.ts` é uma heurística aproximada (`Math.ceil(text.length / 4)`), não um limite rigoroso de tokens do tokenizer do modelo. Os orçamentos (`maxContextTokens`, cotas por canal) usam essa estimativa conservadora/levemente imprecisa; a contagem real de tokens de prompt/memória vem da telemetria quando disponível. Não há tokenizer próprio no Multi-RAG.
- Metacognição/telemetria inicial (`rag/telemetry.ts`): `rag_channel_stats` registra chamadas, itens selecionados, tokens e último uso por projeto/canal; exposto em `GET /v1/stats` (`rag.channels`).

## Indexação incremental

### Documentos (`indexing/chunker.ts`, `indexer.ts`)
- Tabelas: `documents`, `document_chunks`, `document_chunks_fts`.
- Indexa `.md/.mdx/.txt/.rst/.adoc`, ignora `node_modules/.git/dist/...`.
- Chunking por headings/seções e janelas com overlap; guarda título, caminho, heading e hash do arquivo.
- Reindexação incremental por hash do conteúdo; remove documentos/chunks de arquivos apagados.

### Código
- Tabelas: `code_chunks`, `code_chunks_fts`.
- TS/JS via AST do TypeScript; fallback regex para Python/Go/Rust/Java/Kotlin/C#/Ruby/PHP/C/C++.
- Guarda arquivo, símbolo, tipo, linguagem, linhas inicial/final, hash e commit.
- Busca `arquivo:linha [tipo símbolo] trecho` com ponteiros de arquivo/módulo.

### Grafo
- Tabelas: `graph_nodes`, `graph_edges`; reconstrução determinística em `graph.ts`.
- Nós: módulo, submódulo, arquivo, símbolo, nota, plano, etapa, episódio, turno, checklist, commit.
- Relações: `contains`, `has_submodule`, `defines`, `depends_on`, `tested_by`, `about`, `in_module`, `has_step`, `affects`, `touches`, `uses_note`, `references_commit`, `has_slot`, `derived_from`, `snapshot_in`.
- Canal `graph` faz seeds lexicais e expansão 1–2 hops, devolvendo relações/impacto.

### Agendamento
- `map_refresh` agenda `rag_index` e `graph_rebuild`.
- `ledger_commit` (flush bem-sucedido) agenda `graph_rebuild`.
- `POST /v1/rag/index` e `POST /v1/graph/rebuild` executam sincronamente.

## Endpoints e comandos

| Rota | Descrição |
| --- | --- |
| `POST /v1/rag/retrieve` | depuração: retorna canais roteados, estatísticas e itens selecionados |
| `POST /v1/rag/index` | indexa documentos e código do projeto |
| `GET /v1/graph?projectID=...` | estatísticas do grafo |
| `POST /v1/graph/rebuild` | reconstrói o grafo do projeto |
| `GET /v1/stats?projectID=...` | inclui `rag.channels` (uso/tokens por canal) |

## Configuração (`~/.memd/config.json`)

```json
{
  "rag": {
    "enabled": true,
    "routing": "deterministic",
    "fusion": "rrf",
    "rerank": true,
    "maxContextTokens": 1400,
    "maxItemsPerChannel": 4,
    "rrfK": 60,
    "indexCode": true,
    "indexDocuments": true,
    "indexGraph": true,
    "chunkChars": 1200,
    "maxChunksPerFile": 200
  }
}
```

## Testes e benchmarks

- `memd/test/rag.test.ts`, `memd/test/indexing.test.ts`, `memd/test/graph.test.ts`.
- `bun test`: 23 pass, 9 arquivos, 170 asserções.
- `bench/run.ts` (A–G) e `bench/long-task.ts`: PASSOU.
- Benchmark com LLM real: `bench/llm-agent.ts --live` (COM memória 4/4 vs SEM memória 1/4 na última execução).

## Fase D —Semantic-local opcional, feedback adaptativo e telemetria

- `embeddings.mode` aceita `off`, `hash` e `semantic-local`; para `semantic-local`, provedor `ollama` (`/api/embed`) ou `openai-compatible` (`/embeddings`), com `baseURL`, `model`, `timeoutMs` e fallback automático para `hash-v2` (as notas recebem hash temporário e são promovidas pelo job `semantic_embed` / `POST /v1/embeddings/refresh`).
- Embeddings de consulta semântica são cacheados em `query_embeddings` e usados no `vectorSearch` híbrido (`POST /v1/turn/start`, `/v1/inject`, `/v1/search`, `/v1/rag/retrieve` fazem `ensureQueryEmbedding`).
- Feedback de utilidade por canal/item em `rag_feedback` via `POST /v1/rag/feedback` (`useful: true/false`); com `rag.adaptiveFeedback: true`, o rerank aplica boost limitado (0.9–1.1) por taxa de utilidade do canal.
- Telemetria por canal em `rag_channel_stats`, exposta em `GET /v1/stats` (`rag.channels`).

Config adicional:

```json
{
  "embeddings": {
    "mode": "hash",
    "dim": 512,
    "fallback": "hash",
    "provider": "ollama",
    "baseURL": "http://127.0.0.1:11434",
    "model": "nomic-embed-text",
    "timeoutMs": 15000
  },
  "rag": { "adaptiveFeedback": true }
}
```

## Pendências / evolução

- Rerank via LLM opcional (desligado por padrão) e metacognição mais rica baseada em resultado final de tarefas.
- Canais Graph/Document/Code continuam determinísticos e locais; não usam LLM.
- Ingestão de documentos externos autorizados e análise de impacto mais profunda via grafo.
- Validar semantic-local com um modelo de embeddings instalado no Ollama (ex.: `nomic-embed-text`/`bge-m3`); o padrão continua `hash`.
