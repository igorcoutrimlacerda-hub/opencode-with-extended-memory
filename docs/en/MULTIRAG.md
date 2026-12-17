# Multi-RAG — Specialized retrieval architecture

> **Language:** [English](MULTIRAG.md) | [Português](../MULTIRAG.md)

Complement to [SISTEMA.md](SISTEMA.md). Multi-RAG sits between the reflex/query and the injection into the prompt, inside `memd` itself, keeping the existing SQLite, plugin and Git ledger.

## Flow

```text
inject / search / POST /v1/rag/retrieve
        │
        ▼
rag/orchestrator ──► rag/router (deterministic query signals)
        │
        ├─ semantic   (notes, FTS5, aliases, hash embeddings)
        ├─ planning   (active plan, step, checkpoint, linked notes)
        ├─ procedural (active checklist)
        ├─ episodic   (episodes: goal/outcome/symptom/lesson)
        ├─ temporal   (ledger_commits, ledger_events)
        ├─ code       (code_chunks + FTS5, AST/regex)
        ├─ document   (document_chunks + FTS5)
        └─ graph      (graph_nodes/graph_edges, 1–2 hops expansion)
        │
        ▼
rag/fusion (RRF across channels + entity dedup + deterministic rerank)
        │
        ▼
rag/budget (per-channel quotas, redistribution and global cap rag.maxContextTokens)
        │
        ▼
inject.ts (dynamic addendum sections)
```

## Channels and routing

| Channel | Source | Routing |
| --- | --- | --- |
| `planning` | `plans`, `plan_steps`, linked notes | active plan or mention of plan/step/checkpoint |
| `procedural` | active `checklist` | active checklist in the project |
| `semantic` | `notes`, `notes_fts`, `note_aliases`, `embeddings` | always |
| `episodic` | `episodes` | error/problem/before/previous/came back/recurrence signals |
| `temporal` | `ledger_commits`, `ledger_events` | when/last/commit/change/history signals |
| `code` | `code_chunks` + `code_chunks_fts` | file/function/class/code/test/error/stack or file path |
| `document` | `document_chunks` + `document_chunks_fts` | documentation/readme/adr/manual/guide/spec/tutorial |
| `graph` | `graph_nodes`, `graph_edges` | impact/affects/depends/relation or alongside code/document/episode |

Each channel returns `RetrievedItem` (`rag/types.ts`) with entity, compact text, score, pointers, item authority/validation/status, `stale` and estimated tokens.

## Fusion, rerank and budget

- `ral/fusion.ts`: RRF (`1/(rrfK + rank)`), deduplication by `entityType:entityID` and deterministic rerank (status confirmed/hypothesis, authority user/observed/model, validation, stale).
- `rag/budget.ts`: initial quotas (`planning 14%`, `procedural 7%`, `semantic 25%`, `episodic 16%`, `temporal 6%`, `code 15%`, `document 7%`, `graph 10%`), max items per channel and redistribution of the remaining budget.
- Effective global cap of the addendum: `min(injection.dynamicTokens, rag.maxContextTokens)` with a hard cut at the end of `buildDynamicBlock`.
- **RAG-03 (token estimate):** `estimateTokens` in `memd/src/util.ts` is an approximate heuristic (`Math.ceil(text.length / 4)`), not a strict tokenizer limit. Budgets (`maxContextTokens`, per-channel quotas) use this conservative/approximate estimate; real prompt/memory token counts come from telemetry when available. Multi-RAG does not ship its own tokenizer.
- Initial metacognition/telemetry (`rag/telemetry.ts`): `rag_channel_stats` records calls, selected items, tokens and last use per project/channel; exposed in `GET /v1/stats` (`rag.channels`).

## Incremental indexing

### Documents (`indexing/chunker.ts`, `indexer.ts`)
- Tables: `documents`, `document_chunks`, `document_chunks_fts`.
- Indexes `.md/.mdx/.txt/.rst/.adoc`, ignores `node_modules/.git/dist/...`.
- Chunking by headings/sections and windows with overlap; stores title, path, heading and file hash.
- Incremental reindexing by content hash; removes documents/chunks of deleted files.

### Code
- Tables: `code_chunks`, `code_chunks_fts`.
- TS/JS via TypeScript AST; regex fallback for Python/Go/Rust/Java/Kotlin/C#/Ruby/PHP/C/C++.
- Stores file, symbol, type, language, start/end lines, hash and commit.
- Search `file:line [type symbol] snippet` with file/module pointers.

### Graph
- Tables: `graph_nodes`, `graph_edges`; deterministic reconstruction in `graph.ts`.
- Nodes: module, submodule, file, symbol, note, plan, step, episode, turn, checklist, commit.
- Relations: `contains`, `has_submodule`, `defines`, `depends_on`, `tested_by`, `about`, `in_module`, `has_step`, `affects`, `touches`, `uses_note`, `references_commit`, `has_slot`, `derived_from`, `snapshot_in`.
- The `graph` channel performs lexical seeds and 1–2 hops expansion, returning relations/impact.

### Scheduling
- `map_refresh` schedules `rag_index` and `graph_rebuild`.
- `ledger_commit` (successful flush) schedules `graph_rebuild`.
- `POST /v1/rag/index` and `POST /v1/graph/rebuild` run synchronously.

## Endpoints and commands

| Route | Description |
| --- | --- |
| `POST /v1/rag/retrieve` | debugging: returns routed channels, statistics and selected items |
| `POST /v1/rag/index` | indexes project documents and code |
| `GET /v1/graph?projectID=...` | graph statistics |
| `POST /v1/graph/rebuild` | rebuilds the project graph |
| `GET /v1/stats?projectID=...` | includes `rag.channels` (usage/tokens per channel) |

## Configuration (`~/.memd/config.json`)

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

## Tests and benchmarks

- `memd/test/rag.test.ts`, `memd/test/indexing.test.ts`, `memd/test/graph.test.ts`.
- `bun test`: 23 pass, 9 files, 170 assertions.
- `bench/run.ts` (A–G) and `bench/long-task.ts`: PASSED.
- Benchmark with a real LLM: `bench/llm-agent.ts --live` (WITH memory 4/4 vs WITHOUT memory 1/4 on the last run).

## Phase D — Optional semantic-local, adaptive feedback and telemetry

- `embeddings.mode` accepts `off`, `hash` and `semantic-local`; for `semantic-local`, provider `ollama` (`/api/embed`) or `openai-compatible` (`/embeddings`), with `baseURL`, `model`, `timeoutMs` and automatic fallback to `hash-v2` (notes receive a temporary hash and are promoted by the `semantic_embed` job / `POST /v1/embeddings/refresh`).
- Semantic query embeddings are cached in `query_embeddings` and used in the hybrid `vectorSearch` (`POST /v1/turn/start`, `/v1/inject`, `/v1/search`, `/v1/rag/retrieve` call `ensureQueryEmbedding`).
- Per-channel/item usefulness feedback in `rag_feedback` via `POST /v1/rag/feedback` (`useful: true/false`); with `rag.adaptiveFeedback: true`, rerank applies a bounded boost (0.9–1.1) based on the channel's usefulness rate.
- Per-channel telemetry in `rag_channel_stats`, exposed in `GET /v1/stats` (`rag.channels`).

Additional config:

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

## Open items / evolution

- Optional LLM rerank (off by default) and richer metacognition based on final task outcomes.
- Graph/Document/Code channels remain deterministic and local; they do not use an LLM.
- Ingestion of authorized external documents and deeper impact analysis via the graph.
- Validate semantic-local with an embedding model installed in Ollama (e.g. `nomic-embed-text`/`bge-m3`); the default remains `hash`.
