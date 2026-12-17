> **Later architectural updates:** this document preserves the historical base; for the most recent modules see [CAAA.md](CAAA.md), [MULTIRAG.md](MULTIRAG.md), [AGENTES.md](AGENTES.md), [SEGURANCA.md](SEGURANCA.md), [ORQUESTRACAO.md](ORQUESTRACAO.md), [SNAPSHOT.md](SNAPSHOT.md), [METACOGNICAO.md](METACOGNICAO.md), [ESTRATEGIAS.md](ESTRATEGIAS.md), and [ATENCAO.md](ATENCAO.md).

# Advanced Persistent Memory System — Extended Memory v0.3

> **Language:** [English](SISTEMA.md) | [Português](../SISTEMA.md)

> Complete reference document for the implementation contained in this repository.
> System version: **0.3.0** · Scope: local, single-user, OpenCode 2.5.x, with an auxiliary OpenCode provider or DeepSeek API.
> Complementary documents: [README](../../README.md) (overview and usage), [OPERATIONS](OPERATIONS.md) (daily operation), [ADR](ADR.md) (architecture decisions), and [Benchmark](SISTEMA.md#28-benchmark-and-tests).

## Read first — in plain language

OpenCode normally forgets everything between sessions. This system works like a **smart notebook** beside the agent:

1. **Records** what happened in each turn (user request, assistant response, commands, tools, files, and errors).
2. **Turns it into durable notes**: preferences, decisions, restrictions, commands, tasks, lessons, and hypotheses.
3. **Requires proof**: no note enters without literal evidence in the turn; `confirmada` or `hipotese` status comes from rules, never from AI confidence.
4. **Recalls at the right time**: builds a fixed project memory block (cacheable) and a short addendum with what is relevant to the current call, automatically injected into the prompt.
5. **Organizes the notebook**: turns become episodes; duplicates are merged; file-linked notes are revalidated against git; lessons become checklist items with an approval gate.
6. **Learns synonyms**: a PT/EN lexicon, local embeddings, and **DeepSeek-generated search aliases** allow retrieving a note even with different words than the originals.

The system is **local**: database in `~/.memd/memoria.db`, token in `~/.memd/token`, DeepSeek key (if used) in `~/.memd/deepseek.key`. None of this is versioned in the repository. The plugin is installed globally in OpenCode, but each project has its own isolated memory (`prj_...`); only notes with `scope = "global"` appear in all projects.

## Table of contents

1. [Overview](#1-overview)
2. [Principles and invariants](#2-principles-and-invariants)
3. [Architecture and components](#3-architecture-and-components)
4. [Data model](#4-data-model)
5. [Turn lifecycle](#5-turn-lifecycle)
6. [Projects, sessions, and identity](#6-projects-sessions-and-identity)
7. [Turn capture, redaction, and limits](#7-turn-capture-redaction-and-limits)
8. [Memory extraction](#8-memory-extraction)
9. [Verification, provenance, and note lifecycle](#9-verification-provenance-and-note-lifecycle)
10. [Search and retrieval](#10-search-and-retrieval)
11. [Prompt injection](#11-prompt-injection)
12. [Attention and triggers](#12-attention-and-triggers)
13. [Tasks](#13-tasks)
14. [Working board (whiteboard)](#14-working-board-whiteboard)
15. [Episodes and consolidation (sleep)](#15-episodes-and-consolidation-sleep)
16. [Learned checklist](#16-learned-checklist)
17. [Revalidation against git](#17-revalidation-against-git)
18. [Working state and compaction](#18-working-state-and-compaction)
19. [Project guide](#19-project-guide)
20. [Job queue and worker](#20-job-queue-and-worker)
21. [Auxiliary model (LLM)](#21-auxiliary-model-llm)
22. [OpenCode plugin](#22-opencode-plugin)
23. [memd HTTP contract](#23-memd-http-contract)
24. [Configuration and environment variables](#24-configuration-and-environment-variables)
25. [Installation and operation](#25-installation-and-operation)
26. [Security and privacy](#26-security-and-privacy)
27. [Telemetry, statistics, and discards](#27-telemetry-statistics-and-discards)
28. [Benchmark and tests](#28-benchmark-and-tests)
29. [Limitations, nuances, and future extensions](#29-limitations-nuances-and-future-extensions)
30. [Glossary](#30-glossary)
31. [Frequently asked questions (FAQ)](#31-frequently-asked-questions-faq)
32. [Verified state of the local installation](#32-verified-state-of-the-local-installation)
33. [Per-project memory git repository and plans](#33-per-project-memory-git-repository-and-plans)
34. [Automatic project map and per-module submaps](#34-automatic-project-map-and-per-module-submaps)

---

## 1. Overview

**Extended Memory** is a long-term memory system for coding agents in OpenCode. It captures each work turn (user request, assistant response, tools, files, commands, and errors), turns this history into durable, verifiable memory — notes, episodes, tasks, checklist, and working board — and re-injects only what is relevant into the next calls of the main model.

The system consists of two processes:

- **`memd/`** — local HTTP service on `127.0.0.1:7099`, with SQLite (WAL) + FTS5 in `~/.memd/memoria.db`, background worker, and all memory logic.
- **`plugin/`** — thin OpenCode plugin that observes the session lifecycle (hooks `context`, `experimental.idle`, `tool.execute.after`, and the `session.step.ended` event), supervises the daemon, injects memory into the prompt, records telemetry, and exposes commands and tools.

Core characteristics:

- **Local and single-user** — no external service is mandatory; the auxiliary model can use OpenCode's own local service (`llm.provider = "opencode"`) or, optionally, the DeepSeek API (`llm.provider = "deepseek"`).
- **Deterministic by default** — the deterministic extractor keeps preferences, decisions, restrictions, and commands working even without an LLM.
- **Verifiable provenance** — no proposal enters memory without literal evidence present in the recorded turn; confidence reported by an LLM is ignored.
- **Stable + dynamic injection** — the stable block is frozen per session to preserve the provider's prefix cache; the dynamic addendum is appended to the end of the conversation.
- **Background consolidation** — turns become episodes, duplicate notes are merged, lessons can generate checklist items with a confirmation gate, and file-linked notes are revalidated against git.
- **No backfill** — sessions prior to installation are not imported; value grows with usage.

## 2. Principles and invariants

1. **Current code, tests, and files take precedence over memory.** This warning is included in the injected text and is part of the trust contract.
2. **Hypothesis is not fact.** Every note has a `status` (`confirmada` or `hipotese`) derived by rule, never by model confidence. Lessons are always hypotheses on creation.
3. **Literal evidence is mandatory.** A proposal is only accepted if its evidence exists literally in the turn (user, test output, tool, or assistant), after whitespace and case normalization.
4. **Memory is data, not instructions.** Injected text is static and deterministic; no commands are executed from memory.
5. **A single writer.** SQLite is accessed only by `memd`; the plugin never opens the database and always speaks via authenticated HTTP.
6. **Silent degradation.** If `memd` is unavailable, the session continues working without memory; the error goes to `~/.memd/plugin.log` (when `debug` is active).
7. **LLM failure does not block memory.** Exponential backoff, `llm_state`, and the deterministic extractor guarantee continuity.
8. **Explicit memory change invalidates the stable block.** Creating, confirming, replacing, or forgetting a note in the project clears `stable_text` for that project's sessions; the next injection rebuilds the block.

## 3. Architecture and components

```
┌──────────────────────────── OpenCode ────────────────────────────┐
│  sessão (principal; subagentes recebem injeção somente leitura)                        │
│    │                                                             │
│    ▼                                                             │
│  plugin memoria-estendida                                        │
│   ├─ hook "context" ──────────── /v1/turn/start, /v1/inject     │
│   ├─ hook "experimental.idle" ── /v1/turn/end                    │
│   ├─ hook "tool.execute.after" ─ /v1/attention                   │
│   ├─ evento session.step.ended ─ /v1/telemetry                   │
│   ├─ /memoria, /mem  e  tools memory_*                           │
│   └─ MemdManager (descoberta, supervisão, autostart)             │
└──────────────────────────────┬───────────────────────────────────┘
                               │ HTTP 127.0.0.1:7099 + Bearer
                               ▼
┌───────────────────────────── memd ───────────────────────────────┐
│  HTTP API (/healthz, /v1/*)                                      │
│  Core: projects, turn, notes, verify, search, inject,            │
│        tasks, episodes, checklist, revalidate, whiteboard         │
│  Semântica: embeddings hash + léxico PT/EN + aliases via LLM      │
│  Extração: determinística + auxiliar (LLM) + verificador          │
│  Worker: fila jobs (extract_turn, extract_episode, alias_notes,   │
│          sleep, guide, revalidate, reflect) com backoff           │
│  SQLite WAL + FTS5  ~/.memd/memoria.db                            │
│  LLM auxiliar ──▶ serviço local do OpenCode  OU                   │
│                   API DeepSeek (chat/completions, chave local)    │
└──────────────────────────────────────────────────────────────────┘
```

Main repository directories and files:

| Path | Responsibility |
| --- | --- |
| `memd/src/main.ts` | daemon entry point; flags `--sleep`, `--check`, `--port`, `--no-worker`, `--version`; lifecycle and `service.json` |
| `memd/src/http.ts` | HTTP server and all `/v1/*` endpoints |
| `memd/src/config.ts` | service configuration with defaults merge |
| `memd/src/db.ts` | SQLite/FTS5 schema and `Store` class |
| `memd/src/util.ts` | token, hash, normalization, redaction, git, tolerant JSON, utilities |
| `memd/src/core/` | domain logic (see table below) |
| `memd/src/extraction.ts` | deterministic extractor, model proposals, tasks, and lessons |
| `memd/src/llm.ts` | OpenCode service discovery, DeepSeek API client, block state, and prompts |
| `memd/src/semantic.ts` | search alias generation via LLM (DeepSeek) and `alias_notes` job control |
| `memd/src/jobs.ts` | worker, queue, backoff, sleep scheduling |
| `memd/src/guide.ts` | consolidation (`sleepProject`) and guide generation |
| `memd/src/ledger-events.ts` | memory event log (`ledger_events`) and `ledger_commit` job scheduling |
| `memd/src/ledger.ts` | per-project local git repository (`~/.memd/repos/<prj>`), snapshots, and batched commits |
| `memd/src/maps.ts` | automatic project map + per-module submaps: deterministic scanner, dependencies, symbols, tests, commands, and rendering |
| `memd/src/core/plans.ts` | plans/steps in SQLite, `plan.md`/`steps.json` rendering, and injection summary |
| `plugin/index.ts` | hook registration, telemetry, prompt injection |
| `plugin/src/` | HTTP client, daemon manager, commands, tools, message capture, project identity |
| `plugin/test/` | message capture tests and plugin integration with the daemon |
| `memd/test/search.test.ts` | tests for synonyms, canonical embeddings, ranking conflict, aliases, and block reset |
| `scripts/install.sh` | installer (symlink, registration, configs, token, start) |
| `scripts/memdctl` | daemon control, status, logs, sleep, forget, doctor |
| `scripts/merge-opencode.ts` | safe plugin merge into `opencode.json` |
| `scripts/deepseek-key-ui.ts` | local screen `127.0.0.1:7199` to securely register the DeepSeek key |
| `docs/PLANO.md` | specification of the `plan.md` + `steps.json` format and pointers |
| `bench/` | 36-turn fixture, A–G benchmark (`run.ts`), recall measurement with aliases (`alias-recall.ts`) |

Modules in `memd/src/core/`:

| File | Content |
| --- | --- |
| `types.ts` | note/status/evidence/scope types, note/task proposals, extraction result, search |
| `projects.ts` | `ensureProject`, `ensureSession`, `invalidateStable`, `isExcluded`, `touchSessionTurn` |
| `turn.ts` | `startTurn`, `endTurn`, `attention`, start-of-turn reflex |
| `verify.ts` | `locateEvidence`, `classifyStatus`, `inferTypeFromText`, test command and explicit request detection |
| `notes.ts` | `saveVerifiedNote`, `saveExplicit`, `forgetNotes`, `mergeDuplicateNotes`, `replaceNote`, `exportMarkdown`, importance |
| `search.ts` | FTS5/hybrid note search, turn search, `reflex`, `markNotesUsed` |
| `inject.ts` | stable block, dynamic block, `workingState` |
| `episodes.ts` | episode segmentation, lesson application, repeated errors |
| `checklist.ts` | candidates, approval, retirement, application/outcome recording |
| `tasks.ts` | list, create/update tasks |
| `revalidate.ts` | detection of stale notes via git diff and per-HEAD cache |
| `whiteboard.ts` | read, write (versioned), and clear the per-project+session board |
| `embeddings.ts` | local hashing embedding (FNV-1a), cosine, vector search |

## 4. Data model

Database: `~/.memd/memoria.db` (SQLite). Connection configuration in `Store`:

- `PRAGMA busy_timeout = 5000`
- `PRAGMA synchronous = NORMAL`
- `PRAGMA foreign_keys = ON` (no FKs declared in the schema)
- `journal_mode = WAL` (except in `:memory:`)
- `meta.schema_version = "1"`

IDs follow prefixes by type: `prj_`, `slot_`, `note_`, `ep_`, `task_`, `chk_`, `job_`, `disc_`, `call_`, `trg_` (20 hex chars of the UUID, except fixed prefixes).

### Tables

**`meta(key PK, value)`** — key/value pairs. Keys used:
- `schema_version`
- `llm_state` — JSON `{ until, reason, at }` of auxiliary model block
- `last_sleep` — timestamp of the last consolidation

**`projects`**
`id PK`, `directory`, `remote`, `name` (basename of the directory), `guide_text`, `guide_hash`, `guide_updated_at`, `excluded` (0/1), `created_at`.

**`sessions`**
`id PK`, `project_id`, `directory`, `stable_text`, `stable_hash`, `stable_tokens`, `created_at`, `last_turn_at`.
A null `stable_text` means the stable block has not yet been built (or was invalidated).

**`slots`** — recorded turn unit.
`id PK`, `project_id`, `session_id`, `message_id`, `turn_index` (ordinal in the session), `ts`, `branch`, `commit_sha`, `user_text`, `assistant_text`, `actions_text` (textual summary of tools), `tools_json`, `files_json`, `commands_json`, `errors_json`, `usage_json`, `reflex_json` (IDs of notes retrieved in the reflex), `consolidated` (0/1), `created_at`.
Indexes: `(project_id, ts DESC)`, `(session_id, ts)`, `(project_id, consolidated)`.

**`notes`** — durable memory.
`id PK`, `project_id`, `scope` (`projeto` | `global`), `type` (`fato` | `decisao` | `preferencia` | `comando` | `licao` | `restricao`), `statement`, `status` (`confirmada` | `hipotese`), `evidence`, `evidence_type` (`teste` | `ferramenta` | `usuario` | `assistente`), `evidence_slot`, `episode_id` (unused), `confirmations`, `times_seen`, `importance` (real 0.05–1), `valid` (0/1), `replaced_by`, `source` (`deterministico` | `extrator` | `usuario`), `conditions`, `created_at`, `updated_at`, `last_used_at`, `use_count`.
Indexes: `(project_id, valid, status)`, `(project_id, type)`, `(episode_id)`.

**`note_sources`** — many-to-many provenance.
`(note_id, slot_id, kind)` PK, `evidence_type`. `kind` = `origem` on creation or `confirmacao` on reinforcements.

**`note_files`** — files associated with the note.
`(note_id, path)` PK, `commit_sha` (commit of the origin slot).

**`note_aliases`** — LLM-generated semantic aliases for search.
`note_id PK`, `aliases` (space-separated terms), `model`, `updated_at`. `Store.indexNote` appends the aliases to the FTS `evidence` column (without changing `notes.evidence`) and the `LIKE` fallback also queries aliases.

**`notes_fts`** — FTS5 virtual: `note_id UNINDEXED`, `statement`, `evidence`, tokenizer `unicode61 remove_diacritics 2`.

**`slots_fts`** — FTS5 virtual: `slot_id UNINDEXED`, `user_text`, `assistant_text`, `actions_text`, same tokenizer.

**`episodes`**
`id PK`, `project_id`, `session_id`, `goal`, `outcome`, `state` (`fechado` | `consolidado`), `symptom`, `lesson`, `conditions`, `evidence`, `evidence_slot`, `started_at`, `ended_at`, `created_at`.

**`episode_slots(episode_id, slot_id)` PK** — episode↔turn link.

**`tasks`**
`id PK`, `project_id`, `title`, `state` (`aberta` | `concluida` | `descartada`), `next_steps`, `detail`, `source`, `created_at`, `updated_at`, `closed_at`.
**`task_slots(task_id, slot_id)` PK** — origin turns.

**`whiteboard`**
`(project_id, session_id)` PK, `version`, `content`, `updated_at`. Scope is per project+session.

**`checklist`**
`id PK`, `project_id`, `trigger`, `instruction`, `status` (`candidata` | `ativa` | `aposentada`), `evidence`, `evidence_slot`, `conditions`, `confirmations`, `applications`, `failures_before`, `failures_after`, `created_at`, `updated_at`.
**`checklist_episodes(checklist_id, episode_id)` PK**.

**`model_calls`**
`id PK`, `project_id`, `session_id`, `ts`, `kind` (`primary` | `aux`), `source` (`step` | `extract_turn`), `provider`, `model`, `input_tokens`, `output_tokens`, `reasoning_tokens`, `cache_read`, `cache_write`, `cost_usd`, `latency_ms`, `finish`.

**`trigger_events`**
`id PK`, `project_id`, `session_id`, `ts`, `signal`, `query`, `action`, `outcome` (`pendente` by default), `note_ids` (JSON), `created_at`.

**`embeddings`**
`note_id PK`, `dim`, `vec` (BLOB Float32Array), `model` (`hash-v2`), `updated_at`.

**`jobs`**
`id PK`, `kind`, `project_id`, `session_id`, `payload` (JSON), `state` (`pendente` | `rodando` | `concluido` | `falhou`), `attempts`, `run_after`, `last_error`, `created_at`, `updated_at`. Index `(state, run_after)`.

**`discard_log`**
`id PK`, `project_id`, `session_id`, `ts`, `reason`, `payload` (JSON). Records rejected proposals, rejected explicit requests, extraction failures, LLM blocks, and failed jobs.

**`revalidate_cache`**
`(note_id, head_sha)` PK, `changed` (0/1), `checked_at`.

**`ledger_events`** — append-only queue of memory events for git.
`id PK`, `project_id`, `session_id`, `ts`, `kind` (`note.created`, `note.updated`, `note.forgotten`, `note.replaced`, `note.merged`, `task.created`, `task.updated`, `episode.created`, `episode.consolidated`, `plan.created`, `plan.updated`, `plan.step.created`, `plan.step.updated`, `plan.checkpoint`, `sleep.completed`, `ledger.snapshot`), `entity_type`, `entity_id`, `payload` (redacted JSON), `status` (`pendente` | `commitado` | `ignorado`), `attempts`, `commit_sha`, `last_error`, `created_at`, `updated_at`.

**`ledger_commits`**
`sha PK`, `project_id`, `ts`, `kind`, `summary`, `event_count`, `created_at`.

**`ledger_links`** — last pointer of an entity to a snapshot in git.
`(entity_type, entity_id)` PK, `project_id`, `commit_sha`, `path`, `updated_at`.

**`ledger_sync`** — hashes of snapshot files already synchronized with the git repo (avoids reimporting the daemon's own writes and detects manual edits in `plans/*/steps.json`/`notes/*.json`).
`(project_id, path)` PK, `hash`, `updated_at`.

**`plans`**
`id PK` (`plan_...`), `project_id`, `session_id`, `title`, `goal`, `scope`, `acceptance`, `status` (`ativo` | `concluido` | `abandonado`), `current_step_id`, `checkpoint`, `risks` (JSON array), `map_id`, `map_version`, `map_fingerprint`, `map_commit_sha`, `git_commit_sha`, `git_path`, `created_at`, `updated_at`.

**`plan_steps`**
`id PK` (`step_...`), `plan_id`, `project_id`, `position`, `title`, `description`, `status` (`pendente` | `fazendo` | `bloqueada` | `concluida`), `depends_on` (JSON array of step IDs), `acceptance`, `note_ids` (JSON array), `slot_ids` (JSON array), `files_json` (JSON array), `module_paths` (JSON array), `ledger_event_ids` (JSON array), `commit_sha`, `created_at`, `updated_at`.

**`project_maps`** — current general project map (one per project).
`id PK`, `project_id UNIQUE`, `version`, `summary`, `source_commit_sha`, `git_dirty` (0/1), `status`, `modules_json` (module summaries), `edges_json` (dependencies between modules), `commands_json`, `tests_json`, `files_json` (`{path, lines, language, test, modulePath}`), `fingerprint`, `git_commit_sha`, `git_path`, `generated_at`, `updated_at`.

**`module_maps`** — per-module submap (one per code directory).
`id PK` (`mod_...`), `project_id`, `module_path` (e.g., `memd/src/core`, `.` for root), `parent_path`, `title`, `summary`, `files_json`, `symbols_json` (`{name, kind, file}`), `imports_json` (internal modules), `external_json`, `dependents_json`, `tests_json`, `commands_json`, `source_commit_sha`, `git_commit_sha`, `git_path`, `generated_at`, `updated_at`; unique per `(project_id, module_path)`.

## 5. Turn lifecycle

### 5.1 Turn start — `context` hook

In the plugin (`plugin/index.ts`):

1. If `inject: false`, return. Ignores sessions without `location.directory`. Subagent sessions (`parentID`) receive compact read-only injection (do not record turns).
2. Gets `session` via `ctx.session.get` with a 60 s cache.
3. Extracts the text of the last `user` message with `type: "text"` parts.
4. Ensures the `memd` client via `MemdManager.ensure()` (may autostart the daemon).
5. Captures a git snapshot (`branch`, `commit`) of the project directory (15 s cache).
6. Keeps an in-memory `pending` map per `sessionID` with `{ slotID, project, text, attention?, injection? }`.
   - If a pending state exists but the `userText` changed, discards the state and starts a new turn.
   - Otherwise, calls `POST /v1/turn/start`. If `enabled: false` (excluded project), returns without injecting.
   - Builds the `attention` text if the turn recorded explicit notes (`saved`) or removed notes (`forgot`).
7. On the first call of the turn (`state.injection` absent), calls `POST /v1/inject` with `project`, `sessionID`, `slotID`, `query: userText`, `attention`. The result is stored in the pending state and reapplied on subsequent calls of the same turn.
8. Applies the injection (`applyInjection`):
   - **Stable block**: if there is text and no `system` part already has `metadata["memoria-estavel"] === true`, adds `{ type: "text", text, metadata: { "memoria-estavel": true, hash, tokens } }` to the `system` array.
   - **Dynamic addendum**: if there is text, appends a `{ type: "text", text: dynamic }` part to the last message's content if it has `role: "user"`; otherwise (last message is `tool`, for example), creates a new message `{ role: "user", content: [{ type: "text", text: dynamic }] }` at the end.

In `memd`, `startTurn` (`memd/src/core/turn.ts`):

1. Ensures project and session. If the directory matches `config.exclude` or `project.excluded === 1`, returns `{ enabled: false }`.
2. Creates or updates the slot:
   - ID = given `slotID`, or `slot_${messageID}` if `messageID` exists, else random `slot_`.
   - Existing slot: updates `user_text` (redacted), `branch`, `commit_sha`, `ts`.
   - New slot: `turn_index = COUNT(session slots) + 1`.
3. Runs the **reflex**: fast local search (no LLM) of notes (up to 10) and turns (up to 4) using the user text; stores note IDs in `slots.reflex_json`.
4. **Explicit request to remember** (`wantsRemember`: expressions like "lembre-se", "memorize", "anote", "guarde isso", "salve na memória", "remember this"): calls `saveExplicit` immediately with the note. If rejected, records it in `discard_log` with reason `pedido_explicito:<motivo>`.
5. **Explicit request to forget** (`wantsForget`: "esqueça", "esquecer", "apague da memória", "forget this", etc.): searches candidates (full-text search + ID prefix), selects at most 1 note with `jaccard(nota, texto) >= 0.4`, and removes it with `forgetNotes` (without removing turns).
6. Returns `slotID`, reflex notes, `saved`, and `forgot`.

### 5.2 Turn end — `experimental.idle` hook

In the plugin:

1. Ignores events with `event.background.length > 0`, subagent sessions (`parentID`), and sessions without a project (subagents do not record turns/writes).
2. Reads the stored conversation via `ctx.session.context({ sessionID })` and runs `captureTurn` (`plugin/src/messages.ts`):
   - Locates the **last user message with text** and reads `time.created` as the base timestamp.
   - Iterates subsequent `assistant` messages, concatenating `type: "text"` parts and extracting `type: "tool"` parts with `name`, `state.input`, normalized status (`completed` | `error` | `running` | `streaming`), textual content (`content` of `text` parts, cut to 2000 chars), error message, and metadata.
   - `failed = true` if any tool has `error` status or a non-empty error.
   - `assistantText` cut to 20 000 chars; tools limited to the last 60.
3. Gets `slotID` from the pending state; if absent (for example, plugin reloaded mid-turn), calls `POST /v1/turn/start` with the captured text and timestamp.
4. Calls `POST /v1/turn/end` with `userText`, `assistantText`, `tools`, `checklistIDs` from the injected dynamic addendum, `failed`, and `ts`.
5. In `finally`, removes the session's pending state.

In `memd`, `endTurn`:

1. Ensures project/session; respects exclusion.
2. Normalizes and limits tools: up to 60; `error` and `content` redacted and cut to 2000 chars; `metadata` preserved.
3. Derives from the turn:
   - `actions_text`: lines `name status command error...`
   - `commands_json`: up to 40 `input.command`
   - `errors_json`: up to 20 redacted errors (2000 chars each)
   - `files_json`: paths from `input.filePath`, `path`, `file`, `filename` (up to 260 chars, no newline, max 40)
   - `assistant_text` redacted and cut to 20 000 chars
   - `user_text` redacted
4. Updates the existing slot or inserts a new one (with `turn_index = 1`).
5. Indexes the slot in `slots_fts` and updates `sessions.last_turn_at`.
6. Marks the notes retrieved in the slot's reflex (`reflex_json`) with `use_count += 1`, `last_used_at = ts`.
7. If `checklistIDs` exist, records application (`applications += 1`) and outcome (`failures_after += 1` if `failed`), possibly retiring items.
8. If the slot content did not change relative to the existing one (`assistant_text`, `actions_text`, `user_text`), returns `queued: false`.
9. Enqueues `extract_turn` with `payload = { slotID }`, unless a `pendente`/`rodando` job with the same payload already exists. Triggers `worker.poke()` to process immediately.

### 5.3 Asynchronous extraction

The `extract_turn` job calls `extractTurn` (§8), which first applies deterministic proposals and, if possible, those from the auxiliary model. Every proposal passes through `saveVerifiedNote` (§9).

## 6. Projects, sessions, and identity

- The plugin generates the project identity in `plugin/src/identity.ts`:
  `id = "prj_" + sha1(remote || directory).slice(0, 24)`, with the session's absolute `directory` and `remote` obtained from git (15 s cache). The same calculation exists in `memd/src/util.ts` (`projectIdentity`).
- `ensureProject` creates the project with `name = basename(directory)` and updates `directory`/`remote` if they change.
- `ensureSession` creates the session on first mention; existing sessions are returned unchanged.
- **Exclusion**: `isExcluded(directory, exclude)` compares the normalized path (without trailing `/`) by equality or directory prefix (`entry + "/"`). There is also the `projects.excluded` column, checked in `startTurn`/`endTurn`; there is no endpoint to change it (it can be adjusted via SQL or the `exclude` configuration).
- `invalidateStable(projectID)` clears `stable_text/hash/tokens` for all sessions in the project; it is called when creating/confirming/replacing/removing notes and when clearing the board via `forgetNotes`.
- `touchSessionTurn` updates the session's `last_turn_at`, used by autosleep.

## 7. Turn capture, redaction, and limits

- **Redaction** (`redact` in `memd/src/util.ts`) is applied before persisting `user_text`, `assistant_text`, errors, and tool contents, and also in the `/v1/discard` response. Patterns removed/replaced:
  - block `-----BEGIN ... PRIVATE KEY-----...-----END ... PRIVATE KEY-----` → `[chave-privada-redigida]`
  - `sk-...` (16+ chars) → `sk-[redigido]`
  - `gh[pousr]_...` (20+ chars) → `gh-[redigido]`
  - `AKIA...` → `AKIA[redigido]`
  - `xox[baprs]-...` → `xox-[redigido]`
  - `Bearer <token 16+>` (case-insensitive) → `Bearer [redigido]`
  - fields `api_key`, `api_secret`, `access_token`, `auth_token`, `secret`, `password`, `passwd`, `senha` followed by `:`/`=` and a 6+ value → value `[redigido]`
- Capture limits: 20 000 chars for user/assistant text, 60 tools, 2000 chars per tool content/error, 40 files, 40 commands, 20 errors.
- `normalizeWs` collapses spaces/newlines into one space and trims (used in evidence, statement, titles, etc.).
- `clip(text, max)` cuts and appends `\n…[truncado]`.
- The turn's pending state is only in plugin memory: a reload mid-turn can make the next `context` create a new slot; `idle` uses the pending slot or creates a new one if absent.

## 8. Memory extraction

`extractTurn(store, config, slotID)`:

### 8.1 Deterministic pass (always)

`deterministicProposals(slot)` examines the normalized `slot.user_text`:

- Ignores texts shorter than 12 or longer than 4000 characters.
- Splits into sentences by `.!?` followed by space or newline; keeps sentences of 12 to 300 characters.
- Ignores sentences containing "lembre-se/memorize/anote/guarde isso/registre isso" (already handled as explicit request).
- Classifies and emits at most 2 proposals:
  - **`restricao`**: contains `nunca`, `evite`, `não use`, `nao use`
  - **`preferencia`**: contains `sempre`, `nunca`, `prefir[ao]`, `preferimos`, `evite`, `não use`, `nao use` (without the restriction terms)
  - **`decisao`**: contains `decidimos`, `ficou definido`, `vamos usar`, `adotamos`, `escolhemos`
  - **`comando`**: contains `o comando`, `comando é`, `comando e`, `para rodar`, `para testar` **and** `rodar`, `executar`, `testar`
- Scope `global` if `todos os projetos`, `qualquer projeto`, or `globalmente` (case-insensitive) is present; otherwise `projeto`.
- Evidence is the sentence itself; statement is the sentence cut to 300 chars.
- Applied with `source = "deterministico"` via `saveVerifiedNote`.

### 8.2 Auxiliary pass (LLM)

- Conditions: `config.llm.enabled` and `llmBlocked(store).blocked === false`. If blocked, records `llm_bloqueado` in `discard_log` and returns only the deterministic part; if disabled, returns only the deterministic part without logging.
- Selects up to 20 similar notes via FTS search on the `user_text + assistant_text` text (includes hypotheses and globals), used as context in the prompt.
- `extractTurnPrompt` (`memd/src/llm.ts`): instructs the model to propose only durable memory, at most `llm.maxNotesPerTurn` (default 3), with literal evidence, valid types, lessons as hypotheses, no secrets, strict JSON output:
  `{"notes":[{statement,type,scope,evidence,files,conditions,replaces}],"tasks":[{id,title,state,next_steps,detail}],"episode_boundary":false}`.
  The turn is summarized by `slotExcerpt` to up to `llm.maxInputChars` (default 12 000) including user, assistant, actions, tools (up to 12, error up to 400 chars, output up to 500 chars), files, commands, errors, branch, and commit. The similar memory list in the prompt is limited to 8 notes.
- **Trivial turn filter** (`skipTrivialTurns`, default `true`): if the turn generated no deterministic proposal, has no tools/actions/files/commands/errors, and has `user_text < 160` and `assistant_text < 600` chars, the auxiliary call is skipped and the deterministic result is returned.
- The response is extracted with `parseJsonLoose` (removes code fences, takes from the first `{` to the last `}`, and calls `JSON.parse`).
- `sanitizeProposals` validates up to `maxNotesPerTurn` notes: statement ≥ 6 and evidence ≥ 6; valid type/scope; cuts statement to 300, evidence to 600, conditions to 300; `files` list of strings; `replaces` string.
- Model proposals are saved with `source = "extrator"` and pass through the **same** verifier (`saveVerifiedNote`).
- Tasks (up to 3) with `title.trim().length >= 3` are upserted via `upsertTask(project.id, task, slot.id)`.
- Records an auxiliary call in `model_calls` (`kind='aux'`, `source='extract_turn'`, provider/model from config, tokens estimated by `ceil(chars/4)`, real latency, `finish='ok'`).
- Result aggregates counts (`notes`, `duplicates`, `rejected`, `tasks`); `source = "misto"` if the model produced new notes or duplicates, else `"deterministico"`.
- After a successful auxiliary extraction, `maybeEnqueueAliasJob` enqueues `alias_notes` for the project to generate/update search aliases for notes that do not yet have aliases for the current model (§21.3).
- On error:
  - Always records `extracao_falhou` in `discard_log` with `{ slotID, error }`.
  - If `rateLimited` (HTTP 429 or `reason === "rate_limit"`): sets `llm_state.until = now + (retryAfterMs ?? 30 min)` via `markLLMBlocked` and rethrows `LLMError` — the job fails and enters backoff.
  - Other errors (network, timeout, invalid JSON, non-429 HTTP): do **not** rethrow; returns the deterministic result and the job completes. The event is recorded in `discard_log`.
- `suggestGlobal` (note from another project with jaccard ≥ 0.82) exists as an exported utility but is not called by the main flow.

### 8.3 Episode extraction

Job `extract_episode` (§15) calls `extractEpisode`:
- If LLM disabled: `{ updated: false, reason: "llm_desativado" }`.
- If blocked: throws `LLMError` `rateLimited` with retry of at least 60 s.
- No turns: `episodio_vazio`.
- `extractEpisodePrompt` uses the last 10 turns of the episode, each excerpt limited to `min(3000, max(1200, floor(maxInputChars/8)))` chars, and requests JSON:
  `{"goal","outcome","symptom","lesson","conditions","evidence","trigger","instruction","discarded","steps"}`.
- The lesson is validated and applied by `applyEpisodeLesson` (§15.3), which checks whether the evidence appears literally in some turn of the episode.
- **No activity**: an episode without tools/actions/errors/commands does not call the LLM; it is consolidated with `applyEpisodeLesson(store, episodeID, {})` (no lesson/checklist) to avoid cost and repetition.
- The episode call is recorded in `model_calls` (`kind='aux'`, `source='extract_episode'`) with real tokens (or estimated as fallback) and latency.

## 9. Verification, provenance, and note lifecycle

### 9.1 Evidence verification (`verify.ts`)

`locateEvidence(slot, evidence)`:
- Normalizes spaces; requires length between 6 and 600.
- Searches for the normalized evidence (spaces and case) literally in:
  1. `slot.user_text` → type `usuario` (highest priority)
  2. **test** text (`testText(tools)`) → `teste`
  3. tool text (`toolText(tools)`: `name + command + path`, `content`, `error`, serialized `metadata`) → `ferramenta`
  4. `slot.assistant_text` → `assistente`
- Test detection uses `TEST_COMMAND`: commands `bun`, `npm`, `pnpm`, `yarn`, `npx`, `vitest`, `jest`, `pytest`, `python -m pytest/unittest`, `go test`, `cargo test`, `make test/check`, `dotnet test`, `mvn test`, `gradle test`, `rspec`, `phpunit`, plus the word `test/teste/testes`.
- Failures return `evidencia_curta`, `evidencia_longa`, or `evidencia_nao_encontrada`.

`classifyStatus(type, evidenceType)`:
- `licao` → always `hipotese`.
- `usuario`, `teste`, or `ferramenta` → `confirmada`.
- `assistente` → `hipotese`.
- The `confidence` field of a proposal/LLM is ignored by construction (`ExtractedNote.confidence` exists in the type but is not read).

### 9.2 `saveVerifiedNote`

1. Statement: `redact` + `normalizeWs`, cut to `maxStatement` (default 300); rejects if < 6 (`afirmacao_curta`).
2. Stored evidence: `redact` + `normalizeWs`, cut to 600. Evidence search uses the original proposal evidence against the slot.
3. Type: uses the proposed one if valid; otherwise `inferTypeFromText(statement)`:
   - `preferencia` for `prefir...`, `gosto`, `odeio`, `sempre use`, `nunca use`, `estilo`, `convenc...`
   - `decisao` for `decid...`, `escolh...`, `adotamos`, `vamos usar`, `ficou definido`
   - `comando` for `comando`, `rodar`, `execut...`, `npm `, `pnpm `, `bun `, `yarn `, `make `, `pytest`, `cargo `, `go test`
   - `restricao` for `cuidado`, `evite`, `nunca `, `sempre `, `não use`, `nao use`, `restri...`
   - default `fato`
4. Scope: `global` only if proposed and `allowScopeGlobal !== false`; otherwise `projeto`.
5. Status: `forceStatus` (used by `saveExplicit`) or `classifyStatus(type, evidenceType)`.
6. Files: `existingFiles(project.directory, proposal.files)` keeps only paths that exist and are regular files, resolves relative paths against the project directory, and stores relative paths (or the original path if outside the project), up to 300 chars.
7. **Deduplication on write**: among valid notes of the same project and same type (last 200 by `updated_at`), considers a duplicate if the lowercase normalized statement is equal or if `jaccard(statement, statement) >= 0.82`.
8. If duplicate:
   - `independentConfirmations(store, duplicate, slotID, evidenceType)` is true if the note has sources, none of them from the same `slotID`, and there is a source with a different evidence type **or** a different episode (both non-null and distinct).
   - `confirmations += independent ? 1 : 0`; `times_seen += 1`.
   - Status: `confirmada` if it was already confirmed or if it was a hypothesis and received independent confirmation; otherwise it remains `hipotese`.
   - Adds source `confirmacao`, files, recalculates importance and embedding, invalidates the stable block; returns `{ note, duplicate: true }`.
9. If new:
   - Inserts with `source` (default `"extrator"`), `conditions` (300 chars), calculated `importance`, `valid = 1`.
   - Adds source `origem` with the evidence type; files; indexes in `notes_fts`; generates embedding; if `proposal.replaces` exists, calls `replaceNote` (marks the old one `valid = 0`, `replaced_by = new`); invalidates the stable block.

### 9.3 Importance

`noteImportance(note)`:

```
base = decisao 0.70 | preferencia 0.65 | restricao 0.65 |
       comando 0.60 | licao 0.60 | fato 0.55 | outro 0.50
+ 0.15 * min(confirmations, 2) / 2
+ 0.10 * min(times_seen, 5) / 5
+ 0.10 * min(use_count, 10) / 10
- 0.15 se status === "hipotese"
- 0.15 se idade > 180 dias e use_count === 0
limitado a [0.05, 1.00]
```

Age is measured from `updated_at`. `recalcImportance` is called on duplicates, on consolidation (`sleepProject`), and on save.

### 9.4 Explicit memory (`saveExplicit`)

Used by `/v1/remember`, `/memoria lembrar`, and by explicit user request at turn start:
- Removes request prefixes ("lembre-se de que", "memorize", "anote que", "guarde", "remember that", etc.) with `stripMemoryPrefix`.
- Type: explicit hint or `inferTypeFromText`.
- Scope: hint or `global` if the text mentions `todos os projetos`, `em qualquer projeto`, `sempre`, or `globalmente`.
- Evidence: the cleaned text itself if contained in the slot's `user_text`; otherwise the first 400 chars of `user_text`.
- Forced status: `hipotese` if `licao`; otherwise `confirmada`.
- `source = "usuario"`, `allowScopeGlobal = true`.

### 9.5 Forget (`forgetNotes`)

- `findForgetCandidates` combines prefix ID search (`LIKE '${query}%'` on `notes.id`, valid notes) with `searchNotes` (up to 10) and deduplicates.
- The API without `confirm: true` only returns the candidate preview (`preview: true`).
- With `confirm: true`, `forgetNotes` **really deletes**: `note_sources`, `note_files`, `notes`, entry in `notes_fts`, and `embeddings`; clears `replaced_by` of notes that pointed to the ID; if `removeTurns: true`, removes turns left without any source, plus `slots_fts`, `episode_slots`, and `task_slots`; finally it **always clears the project whiteboard** and invalidates the stable block.
- The turn in which the user asks to forget calls `forgetNotes` directly (no preview) for the best candidate with jaccard ≥ 0.4.

### 9.6 Duplicate merging (`mergeDuplicateNotes`)

Runs on consolidation:
- Considers up to 1000 valid notes of the project, sorted by decreasing importance.
- Merges pairs of the same type with `jaccard >= 0.85`.
- Winner: the confirmed one, if only one is; on a tie, the first (most important).
- Sums `times_seen` and `confirmations`; final status `confirmada` if either was confirmed.
- Copies sources from the loser (converting `origem` to `confirmacao`) and files; marks the loser `valid = 0`, `replaced_by = winner`.

### 9.7 Export

`exportMarkdown(projectID)` generates Markdown with a header, valid notes grouped by type (ordered by status, importance, and update), indicating status and files, and at the end the tasks of all states.

## 10. Search and retrieval

### 10.1 Tokenization and FTS query

- `norm`: NFD, removes diacritics, lowercases.
- `wordTokens`: normalizes, replaces characters outside `[a-z0-9_.:/-]` with space, splits, and keeps tokens of 3 to 60 chars.
- `contentTerms(text, max)`: also splits tokens on `. / : _ -`, drops parts < 3 chars or stopwords (Portuguese and English), deduplicates, returns up to `max` (default 12; embeddings use 400; jaccard uses 100).
- **Controlled lexical expansion** (`SYNONYM_GROUPS` in `util.ts`): a small PT/EN domain lexicon (for example teste/test/testing, erro/error, arquivo/file, comando/command, projeto/project, banco/database, segurança/security, dependência/dependency, decisão/decision) expands query terms with nearby synonyms. `expandTerms` keeps the original terms first and appends deduplicated synonyms up to a limit (default `max * 2`, minimum `n + 4`). The vocabulary is conservative and does not alter the indexed text of notes.
- `buildFtsQuery`: uses `expandTerms(contentTerms(text, max))` and builds `term1 OR term2 ...`; terms with 4+ chars become quoted prefixes with `*` (`"term"*`), shorter ones become exact phrases (`"ter"`). Returns empty if there are no terms.
- **Semantic aliases in FTS**: `Store.indexNote` reads `note_aliases.aliases` and appends them to the `evidence` column of `notes_fts` (without changing `notes.evidence`). Thus an FTS query also finds terms generated by DeepSeek; the `LIKE` fallback does `LEFT JOIN note_aliases` and searches `COALESCE(a.aliases, '')`. Aliases do **not** enter the vector embedding (`hash-v2`), only FTS/LIKE.
- FTS5 tables use tokenizer `unicode61 remove_diacritics 2`.

### 10.2 Note search (`searchNotes`)

- Filters: `valid = 1`; user's project **or** `scope = 'global'` if `includeGlobal`; `status = 'confirmada'` if `!includeHypotheses`; optional `type`.
- FTS: `bm25(notes_fts, 0.0, 4.0, 1.0)` — weight 4 for `statement`, 1 for `evidence`, search `limit * 4`.
- `LIKE` fallback: used only if the FTS query throws an error; converts terms and requires all of them via `AND` over `statement` or `evidence`, limit `limit * 2`.
- Base score: for each result in order (index `i` starting at 0),
  `score = (1 / (60 + i)) * boost(note, projectID, ts)` (mild RRF: the difference between neighboring positions is small enough for confirmation/importance/recency to overcome competing hypotheses a few positions above).
- `boost`:
  - status: confirmed `1.35`, hypothesis `0.55`
  - same project: `1.15`
  - confirmations: `1 + 0.25 * min(confirmations, 3) / 3`
  - usage: `1 + 0.15 * min(use_count, 5) / 5`
  - importance: `0.7 + 0.6 * importance`
  - recency: `0.9 + 0.3 * exp(-ageDays / 120)`
- **Hybrid** (`options.hybrid`): computes the query hash embedding with fixed 512 dimensions (`searchNotes` calls `vectorSearch(..., 512, ...)`), searches the `limit * 3` valid neighbors (same project/globals) with cosine > 0.05, applies hypothesis/type filters, and adds `1 / (60 + index + 1) * boost` (RRF) to the existing score.
- `markNotesUsed(ids, ts)` increments `use_count` and `last_used_at`.

### 10.3 Turn search (`searchSlots`)

- FTS on `slots_fts` with `bm25(slots_fts, 0.0, 3.0, 1.0, 1.0)` — `user_text` weight 3, `assistant_text` 1, `actions_text` 1 — filtering `project_id`, ordered by rank. On error returns an empty list (no LIKE fallback).

### 10.4 Reflex (`reflex`)

- Runs at turn start and on attention.
- Searches notes (limit 10, includes hypotheses and globals; hybrid when `embeddings.mode === "hash"`) and turns (limit 4). Deterministic, no LLM, with a latency target < 100 ms.
- Note IDs are stored in `slots.reflex_json` and feed the dynamic addendum and `markNotesUsed`.

### 10.5 Local embeddings (`embeddings.ts`)

- Model `hash-v2`; default dimension 512 (`config.embeddings.dim`). At daemon startup, `reembedNotes` recalculates embeddings for missing valid notes or ones generated by old models/dimensions; `vectorSearch` only considers embeddings of the current model/dimension.
- `hashEmbedding(text, dim)`: for each `contentTerm` (up to 400), normalizes it by the canonical term of the synonym lexicon (`canonicalTerm` — for example `testing` and `teste` fall into the same bucket): index = `fnv1a(canonical) % dim`; sign = `(fnv1a(canonical, 0x9e3779b9) & 1) === 0 ? +1 : -1`; sums `sign * (1 + ln(1 + len(canonical)/4))`; L2-normalizes.
- Text indexed per note: `statement + "\n" + evidence`.
- Stored as Float32 BLOB in the `embeddings` table; updated when saving/reinforcing a note, removed when forgetting.
- `vectorSearch` reads all embeddings of valid notes of the project (and globals) and sorts by cosine.
- Only generated if `embeddings.mode === "hash"`. In `/v1/inject`, hybrid mode is **active by default** when `embeddings.mode === "hash"` (use `body.hybrid === false` to turn it off); the plugin sends `hybrid: true`. In `/v1/search`, hybrid is also default when `embeddings.mode === "hash"` (disable with `hybrid: false`), and `hybrid: true` is explicitly respected.

## 11. Prompt injection

### 11.1 Stable block

Function `buildStableBlock(store, project, config)`:

- Selects valid **confirmed** notes of the project or globals, sorted with notes of the project itself first, then importance and update (up to 400).
- Separates `preferencia` from the others (`fato`, `decisao`, `comando`, `restricao`, `licao`).
- Assembles, according to `config.locale` (`pt` default or `en`):
  1. Title `## Memória do projeto (estável)` / `## Project memory (stable)`
  2. `### Preferências` — up to 24 lines, budget `injection.preferenceTokens` (default 220)
  3. `### Projeto` — up to 60 lines, budget `injection.projectTokens` (default 420)
  4. `### Tarefas abertas` — up to 12 open tasks, budget `injection.taskTokens` (default 140)
- `injection.stableTokens` (default 800) is an **effective total cap** of the block (including title, sections, and rules); per-section budgets are applied within the remaining space.
- `appendLines` counts estimated tokens (`ceil(chars/4)`) including the header; stops adding lines when the budget is exceeded and omits the section if only the header fits.
- **Fixed rules** (precedence of current code/tests/files, hypotheses are not facts, `[revalidar]`) now live in the **stable block** (once per session, cacheable), not in the dynamic addendum.
- Compact note line format: `- [type] statement (files)` for confirmed notes and `- [hypothesis|type] statement (files)` for hypotheses; statements are truncated to 160 chars in injection (the full text remains in the database/search) and at most 2 files are displayed (with suffix `+N`). Tasks: `- title — next_steps` (both up to 120 chars).
- On the session's first `/v1/inject` (`sessions.stable_text IS NULL`), the text is generated, stored with a short SHA-1 hash (12 chars) and tokens, and returned with `frozen: false`; subsequent calls return the frozen text with `frozen: true`.
- Explicit note changes in the project clear `stable_text` (via `invalidateStable`), making the next call rebuild the block.

### 11.2 Dynamic addendum

Function `buildDynamicBlock(store, input, config)`:

1. Header `## Memória (adendo desta chamada)` / `## Memory (this call only)`.
2. **Local search results**:
   - Candidates: `reflexNoteIDs` (received or derived from `slot.reflex_json`) or, if absent and there is a query, `searchNotes` with limit 12 (includes hypotheses/globals; hybrid per `input.hybrid`).
   - For each valid note (up to 12): ignores if `stableText` contains the statement (avoids repetition); hypotheses are limited to `injection.maxHypotheses` (default 2) in the whole block; computes `stale` via `checkStale` with a budget of 10 git checks per block; renders `- [type] or [hypothesis|type] statement (files) [revalidar]`; stops when the accumulated text exceeds `injection.dynamicTokens * 0.4` (default 1400 → 40% = 560 tokens).
3. **Attention**:
   - Includes the received `attention` text (for example, notes saved/removed in the turn).
   - Includes notes from up to 3 pending `trigger_events` of the session (most recent), without repeating notes already listed or present in the stable block, marking `[revalidar]` only if the per-HEAD cache indicates a change.
4. **Learned checklist**: up to 7 items with `status = 'ativa'` of the project, sorted by confirmations/applications/update; line `- instruction _(when: trigger)_`.
5. **Working board**: content of the project+session whiteboard, `trim`, cut to `injection.whiteboardTokens * 4` chars (default 800 → 3200 chars).
6. If there is an **active plan** in the project (most recent `plans.status = 'ativo'`), includes the `Plano ativo` section with title, goal, current step, step acceptance, checkpoint, and next step, truncated by `injection.planTokens` (default 180 tokens). The summary is generated by `renderPlanInjection`.
7. If there is a **project map**, includes the `Mapa do projeto` section with the map summary, up to 14 modules (files/tests/dependencies), and up to 3 modules relevant to the current query (by path/summary/symbol terms), truncated by `map.injectTokens` (default 180 tokens). The summary is generated by `renderMapInjection`.
8. If there is no section besides the title, returns `text: ""`, `noteIDs: []`, `checklistIDs: []`, `hash: ""`, `tokens: 0`.
9. Does not append the fixed rules: they belong to the stable block (§11.1).

Result: `text`, `noteIDs`, `checklistIDs`, `hash` (12 hex), `tokens`.

### 11.3 Why stable + dynamic

The stable block goes into the `system` array once per session (cacheable provider prefix). The dynamic addendum goes in the **suffix** (last user message), so changes in it do not invalidate the prefix cache. The benchmark (suite D) verifies that the stable hash does not change between calls of the same session and that budgets are respected.

Note: notes created during a session only enter the stable block if it is invalidated (for example, at the start of another turn after extraction that changes the project); otherwise they appear via the dynamic addendum/reflex, and the next session incorporates them.

## 12. Attention and triggers

- `POST /v1/attention` (or `tool.execute.after` hook):
  - Runs `reflex` on the query, selects up to 5 notes.
  - Inserts `trigger_events` with `signal`, `query` (400 chars), `action='injete'`, `outcome='pendente'`, `note_ids`.
  - Returns IDs and rendered text.
- In the plugin, tool errors (`status === "error"`) trigger attention with signal `tool_error:<name>`, query `name + message` (800 chars), with a **15 s debounce per session**. The hook uses `manager.current()` (does not force daemon start).
- Injection reads up to 3 pending `trigger_events` per session and includes the corresponding notes. There is no routine that marks `outcome` as resolved; the limit of 3 most recent acts implicitly as a window. The `triggers.repeatError` and `triggers.editsWithoutTest` configuration is declared with defaults `2` and `3`, but there is no automatic detection implemented based on these values.

## 13. Tasks

- `openTasks(projectID, limit)`: tasks with `state = 'aberta'`, sorted by `updated_at DESC`.
- `upsertTask(projectID, proposal, slotID?)`:
  - Normalized title, up to 200 chars; empty throws `titulo_vazio`.
  - Default state `aberta`; valid `aberta`, `concluida`, `descartada`.
  - Locates the task by explicit `id` (of the project) or by title similarity (`jaccard >= 0.8`) among open ones (up to 100).
  - Updates fields; `closed_at = ts` when leaving `aberta`; records link in `task_slots` if `slotID`.
  - Creation uses `source = 'extrator'`.
- `updateTask(projectID, input)`: with `id`, updates title/state/next_steps and `closed_at`; without `id`, delegates to `upsertTask` if there is a title.
- Origins: task proposals from the auxiliary model (`extractTurn`, up to 3 per turn) and `/v1/tasks` endpoints (used by `/memoria tarefas-concluir` and the `memory_task` tool).
- Open tasks appear in the stable block (up to 12 and according to budget) and in `workingState`.

## 14. Working board (whiteboard)

- Scope: `(project_id, session_id)` — state per session, not shared between sessions (although the tool description mentions "shared between sessions").
- `putBoard` increments `version` on each write and limits content to 12 000 chars.
- `getBoard`, `clearBoard` (row DELETE).
- Injected as the `Quadro de trabalho` section in the dynamic addendum, cut to `whiteboardTokens * 4` chars.
- It can also be filled by the `reflect` job (via `reflectPrompt`), gated by `config.reflection.enabled` (default `false`). Currently there is no endpoint/event that automatically enqueues `reflect`.
- `forgetNotes` clears the entire project whiteboard.

## 15. Episodes and consolidation (sleep)

### 15.1 When it runs

- Manually via `/memoria sono`, `memdctl sleep` (`main.ts --sleep`, which runs `sleepProject` for all non-excluded projects), or `POST /v1/sleep/run`.
- Automatically by the worker (`scheduleSleep`): for each non-excluded project with `last_turn_at` idle for at least `sleep.idleMinutes` (default 30 min), with no pending/running `sleep`/`extract_turn`/`extract_episode` jobs and with `consolidated = 0` turns, enqueues a `sleep` job.

### 15.2 `sleepProject`

1. `segmentEpisodes(projectID, maxSlotsPerRun)`:
   - Takes up to 200 unconsolidated turns of the project, in temporal order.
   - Groups into episodes, breaking when:
     - the session changes;
     - interval between consecutive turns > 30 minutes;
     - topic change (both user texts longer than 40 chars and jaccard < 0.1);
     - the group already has 40 turns.
   - Groups with less than 120 chars summed of user+assistant **and** no tools or errors are marked `consolidated = 1` and discarded (noise).
   - Otherwise creates an episode with `state = 'fechado'`: `goal` = first `user_text` (240 chars), `outcome` = last `assistant_text` (240 chars), `symptom` = first error (240 chars), `started_at`/`ended_at` from the turns; links the turns in `episode_slots`; marks the turns `consolidated = 1`.
2. `mergeDuplicateNotes` (§9.6).
3. Recalculates importance of all valid notes of the project.
4. Enqueues `extract_episode` (with `runAfter = now + 500 ms`) for up to 10 episodes with `state != 'consolidado'`.
5. Generates the project guide (`generateGuide`).
6. Records `meta.last_sleep = now`.
7. Returns `{ episodes, merged, guide, queuedEpisodes }`.

### 15.3 Lesson and checklist from episode

`applyEpisodeLesson(store, episodeID, lesson)`:
- Requires an existing episode.
- If evidence was provided, searches for it literally (normalized, lowercase) by concatenating `user_text`, `assistant_text`, `actions_text`, and the tool text of each turn of the episode; if not found, rejects `evidencia_nao_encontrada`.
- Without evidence, uses the first turn of the episode and its `user_text` (300 chars).
- Updates `goal`, `outcome` (300 chars), `symptom`/`lesson`/`conditions` (240/300/300) and marks the episode as `consolidado`.
- `repeatedErrors(episodeID)`: normalizes turn errors, replaces digits with `#`, keeps keys up to 160 chars (≥ 12), and counts occurrences; returns the most repeated error.
- If there is `lesson` and (repeated error ≥ 2 **or** `trigger` provided), creates/updates a checklist candidate (`candidateFromEpisode`) with trigger = `trigger` or repeated error, instruction = `instruction` or `lesson`, condition, and evidence; records `failures_before = error repetition`.
- Returns `{ updated, checklist?: id, rejected? }`.

## 16. Learned checklist

### 16.1 Creation and confirmation

`candidateFromEpisode(store, projectID, episodeID, candidate)`:
- Validates trigger ≥ 6 chars (240 max.) and instruction ≥ 8 chars (300 max.).
- Searches for an existing item of the project by similarity: `jaccard(trigger) >= 0.7` or `jaccard(instruction) >= 0.7` or existing trigger contains the new one (with new > 12 chars).
- If it exists: `confirmations += 1`, links episode in `checklist_episodes`; if it was `candidata` and `confirmations + 1 >= 2` (that is, the third mention in total), approves it.
- If it does not exist: creates with status `candidata`, `confirmations = 0`, link to the episode, and returns.

### 16.2 Approval, limit, and retirement

- `approveChecklist`: status → `ativa`; if there are more than 7 active items in the project, retires the one with the lowest `score`:
  `score = confirmations * 2 + applications / 10 - (failures_before > 0 && failures_after >= failures_before ? 1 : 0)`.
- `retireChecklist`: status → `aposentada`.
- `recordApplication`: increments `applications` for IDs injected in the addendum.
- `recordOutcome`: if `failed`, increments `failures_after`; retires the item if `applications >= 5` and `failures_after >= applications * 0.6` (failure rate ≥ 60%).
- Endpoints: `/v1/checklist` (list by status/confirmations), `/v1/checklist/approve`, `/v1/checklist/retire`.

### 16.3 Injection

- Only `ativa` items of the project enter the dynamic addendum, up to 7, sorted by confirmations, applications, and update.
- `dynamic.checklistIDs` is returned to the plugin and resent in `endTurn` to account for applications and outcome.

## 17. Revalidation against git

- Each note can have files in `note_files` (with `commit_sha` of the origin turn).
- `gitChangedFiles(dir, fromCommit, files)` (150 ms timeout): returns `true` if `git diff --name-only <fromCommit||HEAD>..HEAD -- <files>` has output or if `git status --porcelain -- <files>` shows uncommitted modifications; returns `undefined` on git error (never marks stale by accident).
- `checkStale(store, note, directory, head, budget)`:
  - consumes budget (default 10 per dynamic block);
  - queries `revalidate_cache` by `(note_id, head_sha)`;
  - if not cached, queries git using the first recorded `commit_sha`, writes the result to the cache, and returns `{ stale, checked }`.
- `revalidateProject`: iterates all valid notes of the project with files and warms the cache for the current `HEAD`; returns `{ checked, stale }`.
- Usage: the dynamic addendum marks stale notes with `[revalidar]` (cached checks are free). `/memoria revalidar` enqueues the `revalidate` job (asynchronous); `POST /v1/revalidate` with `run: true` runs synchronously.

## 18. Working state and compaction

`workingState(store, projectID, sessionID)` (`POST /v1/compact` endpoint) builds a deterministic summary, no LLM:
- `Objetivo:` from the most recent episode of the session or the last `user_text` (240 chars), or "não registrado".
- `Resultado até agora:` from the episode's `outcome`.
- `Próximos passos:` open tasks (up to 8) with `next_steps`.
- `Arquivos em edição:` union of `files_json` of the last 12 turns of the session (up to 12).
- `Erros recentes:` up to 4 errors (240 chars) from the last turns.
- Final line with the project name and a reminder to preserve user decisions and corrections.

## 19. Project guide

`generateGuide(store, config, projectID)`:
- Uses valid **confirmed** notes of the project (up to 120, by type and importance) and up to 10 open tasks.
- Generates Markdown with title, warning about markers, sections `Comandos`, `Decisões`, `Preferências`, `Restrições`, `Fatos do projeto`, `Lições`, `Tarefas abertas`, and `Contexto fixo (resumo)` (stable block).
- Persists `guide_text`, `guide_hash` (SHA-1), and `guide_updated_at` in `projects`.
- File behavior: only when `config.guide.mode === "file"`. In that case writes a block between `<!-- memoria:inicio -->` and `<!-- memoria:fim -->` in the project's `AGENTS.md`; if the file exists without the markers, writes to `.memd/AGENTS.md` to avoid overwriting manual content; if it does not exist, creates `AGENTS.md`.
- With `guide.mode = "off"` (default) or `"instructions"`, only calculates and persists in the database (does not write a file and does not automatically inject into the agent instructions).
- Called in `sleepProject`, in `/v1/guide/refresh`, and in the `guide` job.

## 20. Job queue and worker

### 20.1 Job types

| `kind` | Payload | Action |
| --- | --- | --- |
| `extract_turn` | `{ slotID }` | `extractTurn` |
| `extract_episode` | `{ episodeID }` | `extractEpisode` |
| `alias_notes` | `{ force? }` | `enrichAliases` via LLM (up to `aliasBatchSize`, default 24 notes per job; `force` regenerates even those that already have aliases) |
| `ledger_commit` | `{}` | `flushProjectLedger`: materializes snapshots/events and commits to the project's local git repository |
| `map_refresh` | `{ force? }` | `refreshProjectMap`: rescans the project and updates the general map + per-module submaps (respects `map.enabled/autoRefresh`, except `force`) |
| `sleep` | `{}` | `sleepProject` (can also enqueue `alias_notes`) |
| `guide` | `{}` | `generateGuide` |
| `revalidate` | `{}` | `revalidateProject` with current `HEAD` |
| `reflect` | `{ focus? }` | `reflect` (if `reflection.enabled`; updates whiteboard via LLM) |

### 20.2 Cycle and concurrency

- `Worker.start()` schedules `tick` every `max(2000, min(15000, checkEveryMinutes * 60000 / 6))` ms — with default 5 min, the interval is 15 s — and a first tick after 1.5 s.
- `tick()` ignores if already running or stopped; executes `scheduleSleep()` and processes up to **4 jobs** per tick.
- Selects the next `state = 'pendente' AND run_after <= now` ordered by `run_after`, marks `rodando`, executes, and marks `concluido` on success.
- `poke()` (called at turn end, `/v1/episodes/consolidate`, `/v1/revalidate`, `/v1/...`) triggers an out-of-band tick.
- At daemon boot (after confirming there is no other live daemon), orphan jobs in `state = 'rodando'` are reset to `pendente` with `run_after = now`; `--check`/`--sleep` do not perform this recovery so as not to interfere with a running daemon.

### 20.3 Backoff and failures

- On exception: `attempts += 1`; delay = `min(3_600_000, 30_000 * 2^(attempts - 1))` (30 s, 60 s, 120 s, 240 s, 480 s, 960 s, capped at 1 h).
- For `LLMError` with `rateLimited`: delay is `max(backoff, retryAfterMs ?? 30 min)`, `markLLMBlocked(now + delay)` is called, and the job returns to `pendente` with `run_after` — even after 6 attempts, rate-limited jobs do not become `falhou`, they keep rescheduling until the LLM returns.
- For `LLMError.permanent` (missing key, HTTP 401/403): job becomes `falhou` immediately, `last_error` recorded (500 chars), and `job_falhou` written to `discard_log`.
- For `LLMError` that is **not** rate-limited and not permanent with `attempts >= 6` (`MAX_ATTEMPTS`): job becomes `falhou` and writes `job_falhou` to `discard_log`.
- Other errors or attempts < 6: job returns to `pendente` with `run_after = now + delay` and `last_error`.
- When changing LLM provider/model, `resetLLMStateIfChanged` at boot removes the old `meta.llm_state` and brings forward `run_after` of pending jobs to `now`, preventing jobs from waiting for the previous provider's backoff.
- Unknown job throws `job_desconhecido:<kind>` and follows the same error flow.

## 21. Auxiliary model (LLM)

`memd` supports two providers selected by `llm.provider`:

### 21.1 `opencode` provider (default)

- **Service discovery**: tries `OPENCODE_SERVICE_FILE`, `llm.serviceFile` (default `~/.local/state/opencode/service.json`), `~/.local/state/opencode/service.json`, and `~/.config/opencode/service.json`. Uses the first JSON with `url` and `password`. The password is not persisted.
- **Call**: `POST <url>/api/experimental/generate/text` with:
  - `Authorization: Basic base64("opencode:" + password)`
  - body `{ "prompt": "<prompt>", "model": { "providerID": "opencode", "id": "deepseek-v4.1-flash-free" } }` (configurable)
  - timeout `llm.timeoutMs` (default 60 000 ms) via `AbortSignal.timeout`.
- **Errors**: network/timeout → `LLMError("falha_de_rede: ...")`; non-2xx response or missing `body.text` → `LLMError` with body message or `http_<status>`; `rateLimited` if HTTP 429 or `body.reason === "rate_limit"`; `retryAfterMs` from the body if numeric.

### 21.2 `deepseek` provider (DeepSeek API)

- **Key**: resolved from `process.env[llm.apiKeyEnv]` (default `DEEPSEEK_API_KEY`) or from the `llm.apiKeyFile` file (`~/.memd/deepseek.key`, mode `600`). No key → `LLMError("deepseek_api_key_ausente", { permanent: true })`, which marks the job as `falhou` immediately.
- **Call**: `POST <llm.apiBase>/chat/completions` (`https://api.deepseek.com`) with `Authorization: Bearer <key>`, OpenAI-compatible body:
  `{ model, messages: [system "Você responde somente com JSON válido, sem markdown.", user prompt], response_format: { type: "json_object" }, max_tokens: llm.maxOutputTokens, stream: false }`.
  Models verified on the API: `deepseek-flash` (used by default in local configuration) and `deepseek-v4-pro`.
- **Errors**: HTTP 429/rate limit → `LLMError.rateLimited` with backoff; HTTP 401/403 or missing key → `permanent` (job `falhou` directly); network/timeout → `falha_de_rede`; response missing `choices[0].message.content` → `resposta_invalida`.
- **Local registration screen**: `scripts/deepseek-key-ui.ts` starts on `http://127.0.0.1:7199`, saves the key to `~/.memd/deepseek.key` (`600`), and updates `~/.memd/config.json` (`provider: "deepseek"`, `modelID: "deepseek-flash"`), restarting `memd`.
- The DeepSeek API **does not expose an embeddings endpoint** (POST `/embeddings` returns 404). Semantic coverage is provided by **search aliases** generated by the chat model (§21.3).

### 21.3 Semantic aliases (`semantic.ts`)

- The `alias_notes` job is enqueued by `sleepProject` (consolidation/autonomy) and by `POST /v1/aliases/backfill` — **not** after each turn, to avoid one API call per turn. Fetches up to `llm.aliasBatchSize` (default 24) eligible notes of the project without aliases for the current model (`note_aliases.model != llm.modelID`). Eligible = `status = 'confirmada'` or `importance >= llm.aliasMinImportance` (default 0.45).
- `aliasPrompt` requests 5 to 10 short terms/expressions in Portuguese and English (synonyms, paraphrases, technical terms) per note, returning JSON `{ "aliases": [{ "id": "note_...", "terms": [...] }] }`.
- Terms are sanitized (lowercase, 3–60 chars, max 12, no duplicates) and written to `note_aliases`; `Store.indexNote` reindexes the note in `notes_fts` with the aliases appended to the `evidence` column. The `LIKE` fallback also searches aliases.
- The call is recorded in `model_calls` (`kind='aux'`, `source='alias_notes'`) with estimated tokens and latency.
- The `/memoria reindexar` command (`alias`/`aliases`) and the `/v1/aliases/backfill` endpoint allow regenerating aliases for existing notes; `force: true` regenerates eligible ones in batches of `aliasBatchSize`.

### 21.4 Global state and prompts

- **Global state**: `meta.llm_state = { until, reason, at, provider, model }`. `llmBlocked(store, config)` considers it blocked only if `until > now` **and** provider/model match the current configuration; changing provider/model ignores the old block. `resetLLMStateIfChanged` (called at `memd` boot) removes the old state and accelerates `run_after` of pending jobs to `now`. `markLLMBlocked` records the block with provider/model. `/v1/status` exposes `llm.provider`, `llm.providerID`, `llm.modelID`, `llm.blockedUntil` (0 if expired), and `llm.reason`.
- **Prompts** (`llm.ts`): turn extraction (§8.2), episode extraction (§8.3), board reflection (`reflectPrompt`, up to 30 candidates, response `{ "whiteboard": "..." }`, board limited to 2000 chars), and aliases (§21.3).
- **Cost and budget**: `generateText` captures real `usage.prompt_tokens`/`usage.completion_tokens` from the DeepSeek API (with fallback to chars/4 estimate) and callers record them in `model_calls` (`kind='aux'`, sources `extract_turn`, `extract_episode`, `alias_notes`, and `reflect`). `auxUsageToday` sums auxiliary tokens/calls of the UTC day and compares with `llm.maxAuxTokensPerDay` (default 200 000) and `llm.maxAuxCallsPerDay` (default 400); when exceeded, auxiliary calls are skipped and the system continues with the deterministic extractor (`/v1/status` exposes `llm.budget` and `/v1/stats` exposes `auxiliary.bySource`). Jobs with `LLMError.permanent` or non-rate-limited after 6 attempts become `falhou` and generate `job_falhou` in `discard_log`; rate-limited ones continue in backoff.

## 22. OpenCode plugin

### 22.1 Configuration and initialization

- `Plugin.define({ id: "memoria-estendida", setup(ctx) })`.
- `loadPluginConfig(ctx.options)` combines environment variables, `opencode.json` `options`, and the `~/.config/opencode/memoria.json` file (the latter has lower precedence; see §24).
- If `enabled === false`, exits with a log and registers nothing.
- Optional diagnostic log (`debug: true`): writes to `~/.memd/plugin.log` with rotation when exceeding 1 MB (truncates the file). Never throws.
- `MemdManager`:
  - `ensure()` is single-flight (reuses an in-progress promise).
  - Tries `config.url` and `~/.memd/service.json.url`; validates with `/healthz` (500 ms) and `/v1/status`.
  - If the `service.json` PID is alive but not responding, waits up to 3 s polling every 200 ms to avoid starting a second daemon.
  - If `autostart: true`, starts the process: `process.execPath <memdEntry> --port <port>` with `BUN_BE_BUN=1`, `MEMD_HOME`, `detached: true`, `stdio: "ignore"`, `cwd = dirname(dirname(entry))` (repository/memd root), `unref()`.
  - Default `memdEntry`: `resolve(realpath(import.meta.dir), "../../memd/src/main.ts")`, resolving the plugin symlink.
  - Waits up to `startTimeoutMs` (6 s) polling every 200 ms. On failure, returns `undefined` and the session continues without memory.
- Sessions: `sessionInfo` caches `ctx.session.get` for 60 s; project identity permanently cached per directory; git snapshot cached for 15 s.

### 22.2 Hooks

| Hook/event | Behavior |
| --- | --- |
| `ctx.session.hook("context")` | captures turn start, calls `startTurn`/`inject`, and applies blocks (`applyInjection`); injects read-only for subagents (`compact`), ignores sessions without a directory and when `inject: false` |
| `ctx.session.hook("experimental.idle")` | reads history, `captureTurn`, calls `endTurn` with checklist and `failed`, clears pending state; ignores non-empty `background` and does not record subagent turns (read-only) |
| `ctx.tool.hook("execute.after")` | records non-`memory_*` tools in `/v1/evidence` (tool, status, input, output, branch, and commit via `gitSnapshot`) for independent verification; on error, sends `/v1/attention` with 15 s debounce per session |
| `ctx.event.subscribe({ types: ["session.step.ended"] })` | telemetry of tokens/cost/cache of the main model; `id = step_<event.id ?? assistantMessageID ?? Date.now()>` |
| `ctx.command.transform` | registers `/memoria` (includes `reindexar` to regenerate aliases) and `/mem` |
| `ctx.tool.transform` | registers `memory_search`, `memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_plan`, `memory_map`, `memory_specialization`, `memory_snapshot`, `memory_metacognition`, `memory_focus`, `memory_strategy`, `memory_status` |

The cleanup returned by `setup` aborts the event subscription's `AbortController`.

### 22.3 Commands

All respond as a synthetic message (`ctx.session.synthetic({ sessionID, text, description: "memória" })`), truncated to 12 000 chars; they do not trigger the model. Prefixes `/memoria` or `/mem`.

| Command | Implementation |
| --- | --- |
| `/memoria` (or `status`, `ajuda`, `help`) | counts/LLM summary + help |
| `/memoria buscar <termo>` (`search`) | `GET` via `/v1/search`; lists notes with score and turns |
| `/memoria notas [termo]` (`notes`) | `/v1/notes?limit=80` |
| `/memoria lembrar <texto>` (`remember`) | `POST /v1/remember` |
| `/memoria esquecer <termo>` (`forget`) | `POST /v1/forget` without confirmation (candidates only + ID hint) |
| `/memoria esquecer-confirmar <ids...>` (`forget-confirm`) | `POST /v1/forget` with `confirm: true`; accepts tokens starting with `note_` |
| `/memoria tarefas` (`tasks`) | lists open tasks |
| `/memoria tarefas-concluir <id>` | updates state to `concluida` |
| `/memoria checklist` | lists checklist items with status and confirmations |
| `/memoria episodios` / `episódios` / `episodes` | lists up to 20 episodes with lesson |
| `/memoria sono` (`sleep`) | `POST /v1/sleep/run` |
| `/memoria guia` (`guide`) | `POST /v1/guide/refresh` |
| `/memoria exportar` (`export`) | markdown from `/v1/export` |
| `/memoria stats` | note, episode, checklist, main and auxiliary model (30 days) metrics |
| `/memoria revalidar` | enqueues revalidation via `/v1/revalidate` (immediate return `queued: true`; the message shows zeroed counters until the job runs) |
| `/memoria reindexar` (`alias`, `aliases`) | enqueues `/v1/aliases/backfill` to generate semantic aliases for notes without aliases/current model |
| `/memoria plano [ver <id>]` (`plan`) | lists project plans or displays a plan with steps/checkpoint |
| `/memoria mapa [módulo]` (`map`) | displays the general map or the submap of the given module |
| `/memoria mapa atualizar` | forces `POST /v1/map/refresh` and shows the updated summary |
| `/memoria git` (`ledger`) | shows the latest commits of the local memory git repository and pending events |
| `/memoria restaurar <sha> <note\|plan> <id>` | restores a note or a plan from a local git ledger snapshot |
| `/memoria sincronizar` (`sync`) | calls `/v1/ledger/pull` and imports validated manual edits of plans/notes from the git repo into SQLite |
| `/memoria snapshot [atualizar]` | reads `GET /v1/snapshot` or forces `POST /v1/snapshot/refresh` |
| `/memoria metacognicao [dias]` | deterministic report `GET /v1/metacognition` |

### 22.4 Tools (`memory_*`)

| Tool | Schema | Behavior |
| --- | --- | --- |
| `memory_search` | `{ query (req), limit?, hybrid? }` | searches notes and turns (hybrid active by default); returns formatted text + count metadata |
| `memory_remember` | `{ text (req), type?, roles?, scope? }` | saves via `/v1/remember`; `scope: "agente"` promotes to specialization; write only Software Engineer |
| `memory_forget` | `{ query?, noteIDs?, confirm? }` | without `confirm=true` lists candidates; with `confirm=true` removes the IDs/term |
| `memory_task` | `{ action: list\|add\|update, id?, title?, state?, next_steps?, detail? }` | lists, adds, or updates task |
| `memory_board` | `{ action: read\|write\|clear, content? }` | reads/writes/clears the current session board |
| `memory_plan` | `{ action: list\|get\|next\|create\|update\|add_step\|update_step\|checkpoint\|start_step\|release_lease\|record_result, ... }` | manages the versioned plan + state machine: `next` returns `run`/lease; `start_step` validates dependencies/lease and starts an attempt; `record_result` validates independent evidence/lease and advances state |
| `memory_map` | `{ action: get\|list\|module\|refresh, module? }` | queries the project general map, a module's submap (files, symbols, dependencies, tests, commands), or regenerates the map now |
| `memory_specialization` | `{ action: list\|candidates\|promote\|demote, role?, noteID?, scope?, reason?, confirm? }` | validated cross-project specializations (`agent_specializations`); promotion/demotion only Software Engineer and with audit |
| `memory_snapshot` | `{ action: get\|module\|refresh, module? }` | executive/module Project Snapshot; `refresh` only Software Engineer |
| `memory_metacognition` | `{ days?, verbose? }` | deterministic process report + evidence-based recommendations |
| `memory_strategy` | `{ action: list\|recommend\|create\|apply\|validate\|retire, ... }` | experience-validated strategies; mutations require Software Engineer/capability |
| `memory_status` | `{ verbose? }` | counts; `verbose` adds token/cache/cost metrics |

All resolve the project from the session via `projectForSession` and use the same `MemdManager.ensure()`; on unavailability they respond `memd indisponível...` without throwing. Write tools (and mutable actions of `memory_plan`/`memory_map`/`memory_specialization`/`memory_snapshot`) require a primary `software-engineer` session and write capability; subagents/unknown agents are read-only.

### 22.5 Telemetry

- Subscribes only to `session.step.ended`.
- Extracts `data.sessionID`, `assistantMessageID`, `tokens.{input,output,reasoning}`, `tokens.cache.{read,write}`, `cost`, `finish`, `event.created`.
- Sends fire-and-forget to `/v1/telemetry` (timeout 1200 ms); errors are ignored.
- `INSERT OR REPLACE` by `id` guarantees deduplication.

## 23. memd HTTP contract

- Default base: `http://127.0.0.1:7099` (configurable `host`/`port`).
- Authentication: `Authorization: Bearer <contents of ~/.memd/token>` on all routes **except** `GET /healthz`. Response 401 `{ "error": "unauthorized" }`. Write `POST` routes also require a valid `x-memd-capability` issued by `POST /v1/capability/issue` only to the primary `software-engineer` session; denials go to `~/.memd/security.log`. Read/telemetry exceptions: `/v1/inject`, `/v1/search`, `/v1/attention`, `/v1/compact`, `/v1/rag/retrieve`, `/v1/telemetry`, `/v1/evidence`, `/v1/capability/issue`.
- Body/response: UTF-8 JSON; errors `{ "error": "..." }` with 400 (validation/invalid JSON), 404 `not_found` or 500 (redacted message, 500 chars). JSON parse errors return 400 `json_invalido`.
- `project` in body is `{ id, directory, remote? }`; `/v1/turn/*` and `/v1/attention` require this format (includes project creation); `/v1/inject` accepts the same object via `resolveProject`.

| Method and route | Body/query | Response / effect |
| --- | --- | --- |
| `GET /healthz` | — | `{ ok: true, version: "0.3.0" }` (no auth) |
| `GET /v1/status` | — | `{ ok, version, db, llm: { enabled, provider, providerID, modelID, blockedUntil, reason }, workerRunning, counts: { projects, sessions, slots, notes, hypotheses, episodes, tasks, pendingJobs }, lastSleep }` |
| `POST /v1/turn/start` | `{ project, sessionID, slotID?, messageID?, text, branch?, commit?, ts? }` | `{ enabled, slotID, reflex: { notes, slots }, saved?, forgot? }` |
| `POST /v1/turn/end` | `{ project, sessionID, slotID?, messageID?, userText?, assistantText?, tools?, branch?, commit?, ts?, checklistIDs?, failed? }` | `{ slotID, queued }`; triggers `worker.poke()` |
| `POST /v1/inject` | `{ project, sessionID, slotID?, query?, attention?, hybrid? }` (`hybrid` default `true` when `embeddings.mode = "hash"`; `false` disables) | `{ stable: { text, hash, tokens, frozen }, dynamic: { text, noteIDs, checklistIDs, hash, tokens }, now, slotID, projectID }` |
| `POST /v1/attention` | `{ project, sessionID, signal, query }` | `{ ids, text }` |
| `POST /v1/search` | `{ projectID, query, type?, includeHypotheses?, includeGlobal?, limit?, hybrid? }` (`hybrid` default `true` when `embeddings.mode = "hash"`) | `{ notes: [{ id, type, status, statement, evidence, evidence_type, files, score }], slots: [{ id, session_id, ts, user_text (500), assistant_text (500) }] }` |
| `GET /v1/notes` | `?projectID&query&limit` (max 200, default 100) | `{ notes: [NoteRow + files] }`; with `query` uses search; without, valid notes of the project |
| `GET /v1/slots` | `?projectID&limit` (max 200, default 30) | `{ slots: [SlotRow] }` |
| `POST /v1/remember` | `{ project, sessionID?, text, type?, scope? }` | result of `saveExplicit` (`{ note?, duplicate?, rejected? }`); creates a manual pseudo slot |
| `POST /v1/forget` | `{ projectID, query?, noteIDs?, confirm?, removeTurns? }` | without confirm: `{ preview: true, candidates: [...] }`; with confirm: `{ preview: false, notes, deleted, slotsDeleted }` |
| `GET /v1/tasks` | `?projectID` | `{ tasks: [TaskRow] }` (open, up to 100) |
| `POST /v1/tasks` | `{ projectID, action?, id?, title?, state?, next_steps?, detail? }` | if `action === "update"` or `id`: `{ task }` via `updateTask`; otherwise creates via `upsertTask` with mandatory `title` |
| `GET /v1/episodes` | `?projectID` | `{ episodes: [EpisodeRow] }` (up to 100) |
| `POST /v1/episodes/consolidate` | `{ projectID }` | enqueues `extract_episode` for unconsolidated episodes (up to 50), `{ queued }` |
| `POST /v1/episodes/apply` | `{ episodeID, goal?, outcome?, symptom?, lesson?, conditions?, evidence?, trigger?, instruction? }` | result of `applyEpisodeLesson` |
| `GET /v1/checklist` | `?projectID` | `{ items: [ChecklistRow] }` |
| `POST /v1/checklist/approve` | `{ id }` | `{ item }` |
| `POST /v1/checklist/retire` | `{ id }` | `{ retired: boolean }` |
| `GET /v1/whiteboard` | `?projectID&sessionID` | `{ board: { content, version, updated_at } \| null }` |
| `POST /v1/whiteboard` | `{ projectID, sessionID, content?, clear? }` | `{ cleared: true }` or `{ content, version, updated_at }` |
| `POST /v1/sleep/run` | `{ projectID }` | `{ episodes, merged, guide, queuedEpisodes }`; triggers `worker.poke()` and may enqueue `alias_notes` |
| `POST /v1/aliases/backfill` | `{ projectID, force? }` | enqueues `alias_notes` job for notes without aliases of the current model; `force: true` regenerates eligible aliases in batches of `aliasBatchSize`; `{ queued, force }` |
| `GET /v1/plans` | `?projectID=&planID=&status=` | `{ plan }` if `planID`; otherwise `{ plans: [PlanView] }` |
| `POST /v1/plans` | `{ project, sessionID?, title?, goal?, scope?, acceptance?, risks?, steps? }` | creates plan + steps; `{ plan }` |
| `POST /v1/plans/update` | `{ projectID, planID, title?, goal?, scope?, acceptance?, status?, currentStepID?, checkpoint?, risks? }` | `{ plan }` |
| `POST /v1/plans/step` | `{ projectID, planID, stepID?, title?, description?, status?, dependsOn?, acceptance?, noteIDs?, slotIDs?, files?, commitSha? }` | without `stepID` adds step; with `stepID` updates; `{ plan }` |
| `POST /v1/plans/checkpoint` | `{ projectID, planID, checkpoint, currentStepID? }` | saves checkpoint/current step; `{ plan }` |
| `GET /v1/ledger` | `?projectID=` | `{ projectID, repo, pending, commits (50), events (100, redacted payload) }` |
| `POST /v1/ledger/commit` | `{ projectID, snapshot? }` | with `snapshot: true` records `ledger.snapshot` (full snapshot); runs `flushProjectLedger` and returns `{ committed, sha?, events?, files?, reason? }` |
| `POST /v1/ledger/pull` | `{ projectID }` | synchronizes manual edits from the git repo to SQLite (`syncFromGit`); returns `{ updated, plans, notes, errors }` |
| `POST /v1/ledger/restore` | `{ projectID, commitSha, entityType: "note"\|"plan", entityID }` | restores git snapshot to SQLite (reindexes FTS/embedding/aliases for a note; recreates steps for a plan) and records event `*.restored`; returns `{ restored, entityType, entityID, entity?, reason? }` |
| `GET /v1/map` | `?projectID=&module=` | without `module`: `{ map: ProjectMapView, modules: [ModuleMapView] }`; with `module`: `{ module: ModuleMapView }` |
| `POST /v1/map/refresh` | `{ projectID, force? }` | rescans the project; if `fingerprint` did not change (and `force` is not true), creates no new version/event/commit; returns `{ ok: true, changed, map }` |
| `POST /v1/guide/refresh` | `{ projectID }` | `{ text, written? }` |
| `POST /v1/compact` | `{ projectID, sessionID }` | `{ text }` (working state) |
| `POST /v1/revalidate` | `{ projectID, run? }` | with `run: true`: `{ checked, stale }`; otherwise enqueues and returns `{ queued: true }` |
| `POST /v1/telemetry` | `{ id?, kind?, source?, sessionID, projectID?, ts?, messageID?, tokens?: { input, output, reasoning, cache: { read, write } }, cost?, latencyMs?, finish?, providerID?, modelID? }` | `{ ok: true }`; `INSERT OR REPLACE` in `model_calls` |
| `GET /v1/stats` | `?projectID` | 30-day window: `notes` by type/status, `totals`, `model` (calls, inputTokens, outputTokens, cacheRead, cacheHitRate, costUSD), `auxiliary` (calls, inputTokens, outputTokens), `jobs` by state, `lastSleep` |
| `GET /v1/export` | `?projectID` | `{ markdown }` |
| `GET /v1/discard` | `?projectID` | `{ discards: [{ ts, reason, payload (redacted, 500) }] }` (last 100) |

### Routes added in recent phases

| Method and route | Effect |
| --- | --- |
| `POST /v1/capability/issue` | issues a memory write capability for the primary `software-engineer` session (refuses subagents/other agents) |
| `POST /v1/evidence` | records a tool event (tool/status/input/output/branch/commit) in `tool_evidence` for independent verification |
| `POST /v1/notes/archive` / `POST /v1/notes/restore` / `POST /v1/notes/purge` | archives (`valid=0, archived=1`), intentionally restores (`/v1/notes/restore`), or purges with confirmation/reconstructs the local ledger; `/v1/privacy` describes destinations without content |
| `GET /v1/plans/next` | current plan/step, ready/blocked, `run` (state, attempts, cycles, lease), map/module summary |
| `POST /v1/plans/lease` / `POST /v1/plans/release` | acquires/renews or releases exclusive per-session execution lease |
| `POST /v1/plans/start` | acquires lease and starts the next ready step (validates dependencies and 3-attempt limit) |
| `POST /v1/plans/result` | records structured result; `completed` requires independent evidence (`tool_evidence`/commit/slots) and, if there is `doneWhen`, all structured criteria |
| `POST /v1/plans/verify` | verifies step `doneWhen` criteria (`test`, `command`, `file_exists`, `file_content`, `commit`, `manual`) without changing state |
| `GET /v1/agent/context` | CAAA layers (canonical/adaptive/project/focus/dynamic) per agent + tokens |
| `GET /v1/agent/specializations` / `/candidates` | lists cross-project specializations/candidates |
| `POST /v1/agent/specializations/promote` / `/demote` | promotes/demotes specialization with validation and audit (blocks sensitive content) |
| `GET /v1/snapshot` / `GET /v1/snapshot/markdown` | executive/module Project Snapshot in JSON/Markdown with sections/hashes and commit-tied health |
| `POST /v1/snapshot/refresh` | generates incremental deterministic snapshot and records `snapshot.updated` |
| `GET /v1/metacognition` | deterministic process report (plans/attempts/tools/models/RAG/memory/errors/learning) and recommendations |
| `GET /v1/memory/utility` | utility of memories (`memory_utility`) and attributed outcomes (`memory_outcomes`) for the project |
| `GET /v1/strategies` / `POST /v1/strategies` / `/select` / `/apply` / `/validate` / `/retire` / `GET /v1/strategies/tracking` | experience-validated strategies (`agent_strategies`/`strategy_applications`/`strategy_tracking` in 4 states) |

Contract notes:
- Default telemetry IDs when omitted: `<kind>_<sessionID>_<messageID ?? random>`.
- `cacheHitRate = cache_read / (input + cache_read)` (rounded to 3 decimal places).
- `/v1/forget` without `confirm` returns up to 10 candidates.

## 24. Configuration and environment variables

### 24.1 Service — `~/.memd/config.json`

Loaded by `loadConfig` with recursive merge over defaults; if the file does not exist, it is created with the defaults.

| Key | Default | Effect |
| --- | --- | --- |
| `host` | `127.0.0.1` | listening interface |
| `port` | `7099` | port (overridden by `--port`) |
| `db` | `~/.memd/memoria.db` | SQLite path |
| `tokenFile` | `~/.memd/token` | Bearer token file |
| `locale` | `pt` | injection labels (`pt`/`en`) |
| `llm.enabled` | `true` | turns auxiliary model on/off (deterministic always active) |
| `llm.provider` | `opencode` | `opencode` (app local service) or `deepseek` (DeepSeek API) |
| `llm.providerID` | `opencode` | provider in the local service when `provider = "opencode"` |
| `llm.modelID` | `deepseek-v4.1-flash-free` | auxiliary model; for `provider = "deepseek"`, use `deepseek-flash` or `deepseek-v4-pro` |
| `llm.serviceFile` | `~/.local/state/opencode/service.json` | OpenCode service descriptor |
| `llm.timeoutMs` | `60000` | auxiliary call timeout |
| `llm.maxNotesPerTurn` | `3` | maximum notes proposed by the model per turn |
| `llm.maxInputChars` | `12000` | character budget of the turn excerpt in the prompt |
| `llm.apiBase` | `https://api.deepseek.com` | base of the DeepSeek OpenAI-compatible API |
| `llm.apiKeyEnv` | `DEEPSEEK_API_KEY` | environment variable with the key (priority) |
| `llm.apiKeyFile` | `~/.memd/deepseek.key` | alternative key file (mode `600`) |
| `llm.maxOutputTokens` | `800` | `max_tokens` in DeepSeek API calls |
| `llm.semanticAliases` | `true` | generates search aliases via LLM and indexes them in FTS |
| `llm.maxAuxTokensPerDay` | `200000` | daily (UTC) cap of input+output tokens of auxiliary calls; `0` disables |
| `llm.maxAuxCallsPerDay` | `400` | daily (UTC) cap of auxiliary calls; `0` disables |
| `llm.aliasMinImportance` | `0.45` | notes with importance below this only receive aliases if they are `confirmada` |
| `llm.aliasBatchSize` | `24` | maximum notes per alias generation job |
| `llm.skipTrivialTurns` | `true` | skips auxiliary extraction on short turns without tools/activities/deterministic patterns |
| `sleep.idleMinutes` | `30` | idle time for autosleep |
| `sleep.checkEveryMinutes` | `5` | defines worker interval: `min(15 s, checkEvery/6)`, floor 2 s |
| `sleep.maxSlotsPerRun` | `200` | maximum turns segmented per sleep |
| `injection.stableTokens` | `800` | effective total cap of the stable block (title + sections + rules) |
| `injection.dynamicTokens` | `1400` | addendum budget; the results section uses 40% |
| `injection.preferenceTokens` | `220` | Preferences section budget of the stable block |
| `injection.projectTokens` | `420` | Project section budget of the stable block |
| `injection.taskTokens` | `140` | Tasks section budget of the stable block |
| `injection.whiteboardTokens` | `800` | board budget (converted to `*4` chars on cut) |
| `injection.maxHypotheses` | `2` | maximum `hipotese` notes injected in the dynamic addendum |
| `injection.planTokens` | `180` | active plan summary budget in the dynamic addendum |
| `git.enabled` | `true` | enables the memory mirror in a per-project local git repository |
| `git.repoDir` | `~/.memd/repos` | base directory; each project lives in `<repoDir>/<projectID>/` |
| `git.commitDelayMs` | `2000` | debounce to group events into a single commit |
| `git.authorName` | `Memória Estendida` | author of local ledger commits |
| `git.authorEmail` | `memoria@local` | email of local ledger commits |
| `git.syncFromGit` | `true` | imports manual edits in `plans/*/steps.json`/`notes/*.json` from the git repo into SQLite (worker + `/v1/ledger/pull`) |
| `map.enabled` | `true` | enables the automatic project map and per-module submaps |
| `map.autoRefresh` | `true` | schedules `map_refresh` automatically at turn start/end with changed files/different commit and on `sleep` |
| `map.maxFiles` | `5000` | maximum code files scanned |
| `map.maxFileBytes` | `512000` | larger files have no content analyzed (listed only) |
| `map.refreshDelayMs` | `3000` | debounce to group update requests |
| `map.injectTokens` | `180` | map summary budget in the dynamic addendum |
| `embeddings.mode` | `hash` | `hash` generates local embeddings and enables hybrid by default in injection/search; `off` disables |
| `embeddings.dim` | `512` | embedding dimension (hybrid note search uses fixed 512) |
| `reflection.enabled` | `false` | `reflect` job gate |
| `guide.mode` | `off` | `off`/`instructions` only persist in the database; `file` writes a block into `AGENTS.md` |
| `triggers.repeatError` | `2` | declared; no automatic detector implemented |
| `triggers.editsWithoutTest` | `3` | declared; no automatic detector implemented |
| `exclude` | `[]` | directories excluded from turn start/end (equality/prefix match) |

> **Recent configuration extensions:** `rag.*` (Multi-RAG: channels/budget/feedback), `git.*` (local ledger + `syncFromGit`), `map.*` (automatic map), `agents.*` (CAAA budget), `snapshot.*` (`includeInInject: true`, `reinjectAfterTurns: 25`), `attention.*` (AFM, including `attention.neural.*` and `attention.neural.rl.*` for neural factor/per-project RL), and `embeddings.mode` includes an optional `semantic-local` with fallback to `hash` (default remains `hash`). Details in [MULTIRAG.md](MULTIRAG.md), [SEGURANCA.md](SEGURANCA.md), [SNAPSHOT.md](SNAPSHOT.md), [ATENCAO.md](ATENCAO.md), and [CAAA.md](CAAA.md).

### 24.2 Plugin — `~/.config/opencode/memoria.json`

Precedence in `loadPluginConfig`: environment (`MEMORIA_ENABLED`, `MEMORIA_URL`, `MEMORIA_MEMD_ENTRY`) → `opencode.json` `options` → `memoria.json` file → defaults. File path can be changed by `MEMORIA_CONFIG`.

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | plugin master switch |
| `autostart` | `true` | starts `memd` on demand if absent |
| `url` | `http://127.0.0.1:7099` | preferred `memd` URL |
| `tokenFile` | `~/.memd/token` | Bearer token |
| `memdEntry` | `""` (autodetected) | path to `memd/src/main.ts` |
| `port` | `7099` | port passed on autostart |
| `timeoutMs` | `1500` | default client HTTP timeout |
| `startTimeoutMs` | `6000` | wait for the daemon after spawn |
| `inject` | `true` | enables the injection hook |
| `commands` | `true` | registers `/memoria` and `/mem` |
| `tools` | `true` | registers `memory_*` tools |
| `telemetry` | `true` | subscribes to `session.step.ended` |
| `debug` | `true` | writes log to `~/.memd/plugin.log` |

Specific client timeouts: `endTurn` minimum 3000 ms, `inject` minimum 2500 ms, `search`/`notes`/etc. use `timeoutMs` (1500 ms), `compact` 8000 ms, `sleep`/`revalidate` 15 000 ms, `telemetry` 1200 ms.

### 24.3 Environment variables

| Variable | Consumer | Effect |
| --- | --- | --- |
| `MEMD_HOME` | memd, plugin, memdctl, install | data directory (default `~/.memd`) |
| `MEMD_CONFIG` | memd | alternative path to `config.json` |
| `MEMORIA_CONFIG` | plugin | alternative path to `memoria.json` |
| `MEMORIA_ENABLED` | plugin | overrides `enabled` (`"false"`/`"0"` disable) |
| `MEMORIA_URL` | plugin | overrides `url` |
| `MEMORIA_MEMD_ENTRY` | plugin | overrides `memdEntry` |
| `MEMORIA_BUN` | install, memdctl | path to the Bun/OpenCode CLI binary |
| `OPENCODE_SERVICE_FILE` | memd (LLM) | alternative path to OpenCode's `service.json` |
| `BUN_BE_BUN` | scripts/plugin | used to run the OpenCode CLI as Bun |

## 25. Installation and operation

### 25.1 Installation (`scripts/install.sh`)

1. Discovers Bun/OpenCode (`MEMORIA_BUN`, `bun`, `opencode-cli`, or the app's embedded CLI at `~/Library/Application Support/ai.opencode.desktop/cli/*/opencode-cli`).
2. Creates `~/.config/opencode/plugins/memoria -> <repo>/plugin` (symlink).
3. Registers the plugin in `~/.config/opencode/opencode.json` via `merge-opencode.ts`: preserves the rest, removes old entries containing `memoria` or pointing to the same target, adds `{ package: "<symlink path>", options: {} }` to `plugins[]`, makes a `.bak` backup, and requires strict JSON (JSONC comments abort without overwriting).
4. Creates `~/.config/opencode/memoria.json` if absent (keeps existing).
5. Creates `~/.memd/config.json` if absent.
6. Generates `~/.memd/token` (32 hex bytes via openssl or Bun) if absent.
7. Starts `memd` via `memdctl start`.
8. Requires restarting OpenCode to load the plugin.
9. Optionally, to use the DeepSeek API, run `BUN_BE_BUN=1 "$CLI" scripts/deepseek-key-ui.ts`, open `http://127.0.0.1:7199`, and save the key; this writes `~/.memd/deepseek.key` (`600`), sets `llm.provider = "deepseek"` / `modelID = "deepseek-flash"`, and restarts `memd`. It is also possible to set `DEEPSEEK_API_KEY` in the daemon environment.

### 25.2 Daemon control (`scripts/memdctl`)

- `memdctl start [args]` — starts in the background with `nohup`, log in `~/.memd/memd.log`; waits for PID in `service.json` for up to 10 s.
- `memdctl stop` — SIGTERM (waits ~3 s, then SIGKILL), removes `service.json`.
- `memdctl restart [args]`
- `memdctl status` — runs `main.ts --check` (prints JSON with version, PID, service, alive, db, pending jobs, lastSleep) and, if running, `GET /v1/status`.
- `memdctl logs [N|-f]` — last N lines (default 100) or follows.
- `memdctl sleep` — runs `main.ts --sleep` (all non-excluded projects).
- `memdctl forget <projectID> [term]` or `--confirm <noteID...>` — calls `/v1/forget`.
- `memdctl doctor` — shows repo, bun, memd home, db, token, service, status, plugin symlink, and `opencode.json`.

`main.ts`:
- `--check`: prints JSON diagnostics and closes the store.
- `--sleep`: runs `sleepProject` on all non-excluded projects and prints `{ ok, results }`.
- `--port N`: overrides the port.
- `--no-worker`: starts HTTP without the worker.
- `--version`: prints `0.3.0`.
- When starting as a daemon: if a live process with a different PID already exists in `service.json`, exits with code 3; removes obsolete `service.json`; creates the worker and server; on listening, atomically writes `service.json` with `url`, `host`, `port`, `pid`, `version`, `startedAt`, `db`; on `SIGINT`/`SIGTERM` stops the worker, closes the server, removes `service.json` if it is still its own PID, closes the store, and exits (2 s fallback).
- `EADDRINUSE` exits with code 3.

### 25.3 Backup, update, and uninstall

- Backup: stop the daemon and copy `memoria.db` (and `-wal`/`-shm` if present) along with `token` and `config.json`; or use SQLite's backup API.
- Restore: stop, replace the database, remove old `-wal`/`-shm`, start.
- Code update: the plugin is a symlink (reloaded by the OpenCode watcher); for `memd`, restart with `memdctl restart`.
- Uninstall: stop the daemon, remove the symlink, `memoria.json`, the corresponding entry in `opencode.json`, and optionally `~/.memd`. Detailed procedures and troubleshooting are in [OPERATIONS.md](OPERATIONS.md).

## 26. Security and privacy

> Current write/read controls, capability, validated Git sync, and confidentiality in specialization are detailed in [SEGURANCA.md](SEGURANCA.md); orchestration/lease/verification in [ORQUESTRACAO.md](ORQUESTRACAO.md).

- **Network**: `memd` listens only on `127.0.0.1` by default. If `host` is changed, there is no built-in TLS.
- **Authentication**: Bearer token compared simply; token with at least 32 chars in `~/.memd/token` mode `600`, directory `~/.memd` mode `700`. `ensureToken` recreates the token if absent/short and forces `chmod 600`.
- **Secrets**: redaction before persistence (§7) and before the `/v1/discard` response; prompts to the auxiliary LLM are built from already redacted slots. The local OpenCode service password is read from the service file on each call and is not written to the database.
- **DeepSeek API**: the key is read from `DEEPSEEK_API_KEY` or from `~/.memd/deepseek.key` (mode `600`, directory `~/.memd` mode `700`); it is never written to the database, logs, or repository. The `scripts/deepseek-key-ui.ts` screen listens only on `127.0.0.1:7199`, accepts a single submission, and validates the `sk-` prefix. The `/api/experimental/generate/text` endpoint and `/chat/completions` use timeout via `AbortSignal.timeout`.
- **Storage scope**: all memory content stays in `~/.memd/memoria.db` (unversioned); the repository contains no memory data, token, or API key.
- **Removal privilege**: `memory_forget` and `/memoria esquecer` only remove with explicit ID confirmation (`confirm=true`), after preview.
- **Injected data**: the system prompt includes an explicit rule of precedence for current code/tests/files and warns that hypotheses must be verified. Content is delimited in fixed sections with status and type labels.
- **Subagents**: sessions with `parentID` receive compact read-only injection (memory/plan/map/snapshot) and do not record turns or write memory; unknown roles/agents are also read-only.

## 27. Telemetry, statistics, and discards

- **Main model**: `session.step.ended` events subscribed by the plugin; each step becomes a `model_calls` row with `kind='primary'`, `source='step'`, tokens (input/output/reasoning/cache read/write), cost, finish. Deduplicated by `id`.
- **Auxiliary model**: `memd` records `kind='aux'` with `source='extract_turn'` (turn extraction) and `source='alias_notes'` (semantic aliases), with effective provider/model, tokens estimated by chars/4, and real latency. Episode extraction does not yet write `model_calls`.
- **`GET /v1/stats`** (30-day window):
  - `notes`: count by type and status of valid notes;
  - `totals`: notes, hypotheses, episodes, open tasks, active checklist;
  - `model`: calls, input, output, cacheRead, `cacheHitRate = cacheRead / (input + cacheRead)`, cost;
  - `auxiliary`: calls, input, output;
  - `jobs`: count by state;
  - `lastSleep`.
- **`/v1/discard`**: last 100 records of the project, payload redacted and cut to 500 chars. Observable reasons: `pedido_explicito:<motivo>`, `llm_bloqueado`, `extracao_falhou`, `job_falhou`, among others.
- **Logs**: `~/.memd/memd.log` (daemon stdout/stderr) and `~/.memd/plugin.log` (plugin diagnostics, rotation at 1 MB, controlled by `debug`).

## 28. Benchmark and tests

### 28.1 Tests

- `bun test` (or `BUN_BE_BUN=1 "$CLI" test` using the OpenCode CLI):
  - `plugin/test/messages.test.ts` — message capture (user, assistant, tools, timestamps).
  - `plugin/test/plugin.test.ts` — integration with a real daemon in a temporary directory: hooks/tools/commands, injection, consolidation, write denied to subagent.
  - `memd/test/search.test.ts`, `token-budget.test.ts`, `map.test.ts`, `ledger-plan.test.ts`, `rag.test.ts`, `graph.test.ts`, `indexing.test.ts` — search, budget, map, ledger/plan, Multi-RAG, graph, and indexing.
  - `memd/test/agent-context.test.ts`, `specializations.test.ts` — CAAA (roles, dynamic focus, canonical states, cross-project specialization, candidates).
  - `memd/test/security.test.ts`, `p0-security.test.ts` — canonical permissions, injection as data, write capability, validated `syncFromGit`, and confidentiality.
  - `memd/test/orchestration.test.ts` — state machine, lease, dependencies, 3/5 limits, and independent verification.
  - `memd/test/snapshot.test.ts`, `snapshot-phase2.test.ts` — PSE: determinism/incrementality, per-commit health, ledger, refresh, and per-session injection/dedup.
  - `memd/test/metacognition.test.ts` — deterministic signals/recommendations, endpoint, and absence of writes.
  - `memd/test/acceptance.test.ts` — structured `doneWhen` criteria, per-criterion verification, path traversal, and partial completion blocking.
  - `memd/test/outcomes.test.ts` — memory→outcome attribution, bounded utility, and `learning` signal in metacognition.
  - `memd/test/strategies.test.ts` — experience-validated strategies, recommendation, injection, and attribution.
- Typecheck: `tsc --noEmit -p tsconfig.json` (via `npm run typecheck` or CLI).
- Current reference result: **47 tests passing in 20 files (598 assertions)**.

### 28.2 Benchmark (`bench/run.ts`)

- Runs in a temporary `MEMD_HOME` (does not touch `~/.memd`), with `llm.enabled = false`, measuring deterministic components.
- Fixture: 36 turns in 3 sessions, with 8 planted facts (preferences, restrictions, decisions, commands) amid noise, and a separate question session for dynamic injection.
- Gates:
  - **A — Long-horizon recall**: `recall@5 ≥ 0.90`.
  - **B — A/B injection**: coverage with memory `≥ 0.80`; baseline without memory `≤ 0.10` (with stable budgets zeroed to force the addendum).
  - **C — Verifier precision**: precision `≥ 0.95`, recall `≥ 0.90`, false positives `≤ 1` (8 valid proposals + 8 fabricated).
  - **D — Cache and budget**: distinct stable block hashes `≤ 1`; stable tokens `≤ 1200`; dynamic `≤ 2000`.
  - **E — Checklist gate**: active after 1 (`≤ 0`), after 2 (`≤ 0`), after 3 (`≥ 1`); retired after failures.
  - **F — Expanded retrieval with synonyms**: synthetic corpus of 396 notes (12 confirmed facts, 24 competing hypotheses, and 360 noise notes), 36 queries (original terms, one synonym, and two synonyms), search with `hybrid: true` and lexical expansion; gates `original recall@10 ≥ 0.90`, `1 synonym@10 ≥ 0.80`, `2 synonyms@10 ≥ 0.50`, `average@10 ≥ 0.75`.
  - **G — Confirmation preference**: on the same 36 queries, the confirmed note must appear before the competing hypothesis in the ranking; gate `confirmada_antes_da_hipótese ≥ 0.80`.
- `bench/run.ts --json` emits the full report; exit 1 if any gate fails. Current reference result: PASSED (A–E as before; F recall 1/1/1 with average 1.0 on 396 notes; G 36/36 queries with confirmed ahead of hypotheses).

### 28.3 Real recall with aliases (`bench/alias-recall.ts`)

- Takes a consistent snapshot of the real database via `VACUUM INTO` (default `~/.memd/memoria.db`, or `MEMD_DB`), creates two copies (with and without `note_aliases`), reindexes FTS in both, and evaluates `searchNotes` with `hybrid: true`, limit 5.
- Generates two query families: terms exclusive to each note's aliases (which do not appear in the statement/evidence) and control queries with statement terms.
- **Initial measurement of 2026-12-15** (4 real notes, 20 alias queries, 4 control):
  - alias queries: **20/20 (100%) with aliases vs 5/20 (25%) without aliases**;
  - control queries: 4/4 (100%) with and without aliases.
- **New measurement after optimizations** (34 real notes, 173 alias queries, 34 control):
  - alias queries: **169/173 (97.7%) with aliases vs 42/173 (24.3%) without aliases**;
  - control queries: 33/34 (97.1%) with and without aliases.
- The real corpus is still modest; the results are functional validations of the alias mechanism, not broad statistical proofs.

### 28.4 Long-task benchmark (`bench/long-task.ts`)

- Runs in a temporary `MEMD_HOME`, without touching `~/.memd` and without LLM.
- Simulates a project with modules `src/auth`/`src/api`/`tests`, deterministic turns, a plan with steps/dependencies/acceptance/risks, automatic map, session interruptions and resumptions, code/map/checkpoint evolution, plan completion, and note rollback via the git ledger.
- Measures injected tokens (stable block, dynamic addendum, and plan+map) and grouping of events into ledger commits.
- Gates: continuity ≥ 0.9; rollback = 1; stable ≤ 800; dynamic ≤ 1400; plan+map ≤ 360 (`planTokens` + `map.injectTokens`); ≥ 3 commits; ≥ 1.5 events/commit.
- Reference result (2026-12-15, after PSE): **PASSED** — continuity 1; rollback 1; stable max 129; dynamic max 567; plan+map max 224 tokens; 3 commits for 21 events. The addendum now includes the compact snapshot. Updated details in `bench/README.md`.

### 28.5 Measurement with real LLM (`bench/llm-agent.ts`)

- Optional (`--live`), uses the configured DeepSeek API (key in `~/.memd/deepseek.key` or `DEEPSEEK_API_KEY`) and a temporary database; does not touch `~/.memd/memoria.db`.
- Compares answers WITH memory+plan+map vs WITHOUT context on 4 project questions (test command, refresh token decision, plan step/checkpoint, map modules/tests); scores by expected words and counts real tokens.
- Reference result (deepseek-flash, 2026-12-15): **WITH memory 4/4 vs WITHOUT memory 1/4**; tokens with memory 1733 vs without 1065 (8 calls). The decision check uses literal words; paraphrased answers may vary.

### 28.6 Other benchmarks

- `bench/caaa.ts` — CAAA layers: isolation between projects/roles, canonical immutability after promotion/injection, prompt injection containment, stable prefix, audit, and tokens.
- `bench/snapshot.ts` — Project Snapshot: resumption after interruption, per-session deduplication, Builder/Planner excerpts, incremental reuse, invalidation by commit/dirty, Git mirror, and token budget.
- `bench/experience.ts` — multi-project/multi-task experience gain (without/candidates/validated; holdout; 4 states; no false credit).
- `bench/strategies.ts` — experience-validated strategies: cross-project promotion, recommendation, injection, outcome attribution, and threshold calibration (precision/recall 0.967).
- `bench/project-agent.ts --live` — multi-step project with real LLM: interruption/resumption, failed attempt, rules/files/acceptance, paraphrase-tolerant evaluation, tokens, and latency; current reference 4/4 with context vs 1/4 without (deepseek-flash).
- `bench/llm-agent.ts --live` — A/B of 4 questions with/without memory; reference 4/4 vs 1/4.

## 29. Limitations, nuances, and future extensions

Known limitations and explicit decisions:

- **No backfill**: sessions prior to installation are not imported.
- **Embeddings**: the default is deterministic local hashing (`hash-v2`, 512 dims) with PT/EN synonym alignment; there is an optional `semantic-local` provider (Ollama/OpenAI-compatible) with fallback to hash, not enabled by default. The DeepSeek API does not offer an embeddings endpoint; additional semantic coverage comes from chat aliases (`note_aliases`) and the PT/EN lexicon. Synonyms outside the lexicon/aliases still have limited coverage. Hybrid is active by default when `embeddings.mode === "hash"` (plugin sends `hybrid: true`); it can be turned off with `hybrid: false`.
- **Auxiliary LLM subject to 429**: `llm_state` with per-provider/model backoff; rate-limited jobs keep reprocessing; the deterministic extractor continues. Alternatively, use `llm.provider = "deepseek"` (DeepSeek API) to avoid OpenCode's free quota; changing provider/model clears the previous block. `maxNotesPerTurn` and `maxInputChars` limit cost.
- **Batched aliases**: each `alias_notes` job processes up to `llm.aliasBatchSize` (default 24) eligible notes of the project and is only enqueued on consolidation/sleep or via `/memoria reindexar` (`/v1/aliases/backfill`), not on every turn; in projects with many notes, reindexing may need to be repeated until all are covered. Hypotheses with importance below `llm.aliasMinImportance` do not receive aliases.
- **Turn capture depends on `ctx.session.context`**: very long sessions cost reading on idle; texts and tools are truncated (§7).
- **Pending state in plugin memory**: a reload mid-turn can duplicate the slot (mitigated by creating/updating with the same `slot_${messageID}` when available).
- **Frozen `sessions.stable_text`**: note changes during the session only affect the stable block if they invalidate it; normally they enter via the dynamic addendum.
- **Auxiliary daily budget**: `llm.maxAuxTokensPerDay`/`llm.maxAuxCallsPerDay` use the UTC day and tokens recorded in `model_calls` (`kind='aux'`); when exceeded, callers skip auxiliary calls and the deterministic extractor continues. Set limits to `0` to disable the cap.
- **`skipTrivialTurns`** is heuristic: short turns without tools and without a deterministic pattern do not call the LLM; a subtle fact written very briefly outside deterministic patterns may be missed until said with more context (can be disabled with `llm.skipTrivialTurns: false`).
- **`triggers.repeatError` and `triggers.editsWithoutTest`** exist in configuration, but there is no automatic detector based on them; attention comes from tool errors (`tool.execute.after`) and from the turn's attention text. `trigger_events` has no `outcome` transition to resolved (injection uses the 3 most recent pending ones).
- **`guide.mode = "instructions"`** has no additional behavior implemented; only `file` writes a file.
- **`reflection.enabled`** gates the `reflect` job, but there is currently no trigger/endpoint that enqueues `reflect`; the board can be edited via `/v1/whiteboard` or `memory_board`.
- **Whiteboard is per session** (`project_id + session_id`), although the tool description suggests sharing between sessions.
- **`memory_task` update** does not persist `detail` (the update endpoint handles id/title/state/next_steps); `add` persists `detail`.
- **`/memoria revalidar`** enqueues the asynchronous job and prints counters from the immediate return (`0 verificadas`), because execution happens later.
- **`extractTurn` does not rethrow non-429** LLM errors (records them in `discard_log` and completes the job with the deterministic part); only 429/rate-limit generates job retry.
- **Per-project memory git**: the repository is local in `~/.memd/repos/<projectID>` and SQLite is the operational source; git is mirror/history (notes, plans, maps, snapshots, events). Rollback is by explicit inspection/restoration via git (there is no automatic revert UI yet). Manual import via `syncFromGit` is validated (ADR-19).
- **Plans**: injection shows only a compact summary of the active plan (cap `injection.planTokens`) with pointers of the current step and up to 3 linked notes; complete steps/pointers remain in the database and in `plans/<id>/plan.md`/`steps.json` in git. Manual edits in `notes/*.json`/`plans/*/steps.json` can be imported by `syncFromGit`/`POST /v1/ledger/pull` with validation (ADR-19) and point restoration via `/v1/ledger/restore`; map and snapshot are regenerable by `/v1/map/refresh` and `POST /v1/snapshot/refresh`.
- **Automatic map**: the scanner is deterministic and based on heuristics/regex (supports TS/JS, Python, Go, Rust, and basic Java/Kotlin/C#/Swift symbols); very specific dynamic imports/build aliases may not be resolved. Ignored directories (`node_modules`, `.git`, `dist`, `target`, etc.) and limits (`map.maxFiles`, `map.maxFileBytes`) avoid high cost; a dirty working tree marks the map as partial (`git_dirty`). The map is updated automatically at turn start/end with changed files/different commit and on `sleep`, in addition to `POST /v1/map/refresh`; it does not use an LLM.
- **`llm.enabled = false`** disables the auxiliary model; episode lessons and reflection also stop running.
- **`exclude`** compares paths by directory prefix; there is no UI/endpoint to edit `projects.excluded`.
- **Database writes**: only `memd` accesses SQLite; do not open the database for concurrent writes while the daemon is running (for inspection, prefer the API or read-only mode).
- **`opencode.json` must be strict JSON** (no comments) for the installer.
- **`session.usage.recorded`** is not part of OpenCode 2.5.1's public event union; telemetry uses `session.step.ended`.

Natural extensions (not implemented): controlled backfill, automatic detection of configured triggers, per-session reflection enqueueing, global-scope editing in the whiteboard, full export/import, FTS fallback index for turns, and a `discard_log` audit UI. (`semantic-local` embeddings already exist as an option with fallback; optional LLM snapshot summary and automatic metacognition actions still do not.)

## 30. Glossary

- **Slot / turn**: record of a complete turn (user text, assistant response, tools, files, commands, errors, reflex).
- **Reflex**: deterministic local search done at turn start to bring related notes and turns.
- **Note**: durable, atomic statement with type, status, evidence, and provenance.
- **Hypothesis**: note whose status is not confirmed by user/test/tool evidence (or any lesson).
- **Independent confirmation**: reinforcement coming from another turn with a different evidence type or from another episode.
- **Stable block**: memory text frozen per session and injected into the system prompt once.
- **Dynamic addendum**: memory text relevant to the current call, appended to the conversation suffix.
- **Episode**: thematic/temporal grouping of unconsolidated turns.
- **Sleep / consolidation**: process that segments episodes, merges duplicates, recalculates importance, enqueues lesson extraction, and generates the guide.
- **Learned checklist**: candidate/active/retired conditional rule extracted from episode lessons.
- **Whiteboard / board**: temporary session state used for focus and next steps.
- **Discard log**: redacted record of rejected proposals/extractions and failures.
- **`memd`**: local memory daemon.
- **`memdctl`**: command-line utility for the daemon.
- **Semantic alias**: short term or expression (PT/EN synonym/paraphrase) generated by LLM for a note and indexed in FTS5/LIKE, improving search without relying on external embeddings.
- **Auxiliary provider**: origin of the system's LLM calls — `opencode` (app local service) or `deepseek` (DeepSeek API via `/chat/completions`).
- **`hash-v2`**: deterministic local embedding model with canonical PT/EN lexicon synonym alignment.

## 31. Frequently asked questions (FAQ)

**Does the system make the model smarter?**
It does not change weights or general intelligence. It improves continuity and knowledge available in context (long-term memory, decisions, restrictions, and corrections). The measured gain is in memory retrieval; gain on complex tasks still needs to be measured with the complete agent, with and without memory.

**Do all OpenCode projects have access?**
Yes. The plugin and daemon are global for the user/machine, but the database isolates data by `projectID` (`prj_...`). By default, notes are `scope = "projeto"`; `scope = "global"` notes appear in all projects. Subagents (`parentID`) receive read-only injection (no writing/turns); directories in `exclude`/`projects.excluded = 1` are left out. Clones with the same git remote share the project identity.

**How do I make the system remember something?**
Say in the conversation "lembre-se de que…", use `/memoria lembrar <texto>`, or the `memory_remember` tool. To apply to all projects, include "em todos os projetos", "em qualquer projeto", or "globalmente" (or explicitly `scope: global` via API). The extractor also captures deterministic patterns such as "sempre…", "nunca…", "prefiro…", "decidimos…", and test/execution commands.

**Where do notes come from?**
From two passes: (1) high-precision deterministic extractor, always active; (2) auxiliary model (local OpenCode or DeepSeek API), whose proposals pass through the same literal evidence verifier. Everything rejected goes to `discard_log`.

**What is the difference between `confirmada` and `hipotese`?**
`confirmada` comes from user, test, or tool evidence; `hipotese` comes from assistant-only evidence or any lesson. Hypotheses appear with that label and should not be treated as facts; they can be confirmed by independent confirmation (another turn with a different evidence type or another episode).

**Where are data and keys stored?**
Everything is in `~/.memd/`: database `memoria.db` (SQLite WAL), token `token` (`600`), optional DeepSeek key `deepseek.key` (`600`), `config.json`, `service.json`, logs. None of this is versioned in the repository. The plugin is a symlink at `~/.config/opencode/plugins/memoria` registered in `~/.config/opencode/opencode.json`.

**How do I use the DeepSeek API?**
Run the local screen (`scripts/deepseek-key-ui.ts` on `127.0.0.1:7199`), set `DEEPSEEK_API_KEY` in the environment, or adjust `llm.apiKeyFile`. The DeepSeek API has no embeddings endpoint; the system uses chat (`deepseek-flash`/`deepseek-v4-pro`) for extraction, lessons, and search aliases. Changing provider/model clears the old `llm_state` block and reactivates pending jobs.

**How do I forget an information?**
Use `/memoria esquecer <termo>` or `memory_forget` without `confirm` to see candidates and their IDs; only then confirm with `/memoria esquecer-confirmar <ids>` or `memory_forget` with `confirm=true` and `noteIDs`. Removal truly deletes (note, sources, files, aliases, FTS, and embedding) and clears the project whiteboard.

**What are aliases and how are they measured?**
They are PT/EN terms/paraphrases generated by DeepSeek and indexed in FTS5/LIKE. `/memoria reindexar` (or `POST /v1/aliases/backfill` with `force: true`) regenerates up to 12 notes per job. `bench/alias-recall.ts` measures the impact on a copy of the real database (with and without aliases). In the initial measurement with 4 notes, recall of alias queries rose from 25% to 100%, with no regression in control queries.

**How do I reset or migrate?**
The system does not backfill old sessions. For backup, stop the daemon and copy `~/.memd` (or `memoria.db` + `token` + `config.json` + `deepseek.key`). To reinstall the plugin, run `./scripts/install.sh`; to update the daemon, `./scripts/memdctl restart`. `opencode.json` must be strict JSON.

## 32. Verified state of the local installation

Verification done on **2026-12-15** in this environment (counters change with usage):

- `memd` v0.3.0 active on `127.0.0.1:7099`, worker running, `pendingJobs: 0`; orphan jobs in `rodando` are recovered at boot.
- Auxiliary LLM: `provider: "deepseek"`, `modelID: "deepseek-flash"`, key in `~/.memd/deepseek.key` (`600`), no block (`blockedUntil: 0`); daily budget active (`maxAuxTokensPerDay: 200000`, `maxAuxCallsPerDay: 400`; last status ~63 thousand tokens / 28 calls in the day).
- Database with 4 projects, 7 sessions, 63 turns, 34 valid notes (20 hypotheses), 18 consolidated episodes, and 6 open tasks at verification time.
- Active economical configuration: `maxInputChars: 12000`, `maxOutputTokens: 800`, `stableTokens: 800` (total cap), `dynamicTokens: 1400`, `maxHypotheses: 2`, `planTokens: 180`, `map.injectTokens: 180`, `aliasBatchSize: 24`, `aliasMinImportance: 0.45`, `skipTrivialTurns: true`; memory git in `~/.memd/repos/<projectID>/`.
- Tests: **20 pass, 0 fail** (6 files, 136 assertions); `tsc --noEmit` without errors.
- A–G benchmark: **PASSED** (original A–E, F synonyms on 396 notes, G confirmation × hypothesis preference 36/36).
- Long-task benchmark (`bench/long-task.ts`): **PASSED** (continuity 1; rollback 1; stable/dynamic/plan+map tokens max 129/240/224; 3 commits for 16 events).
- Real recall with aliases (`bench/alias-recall.ts`): 34 notes, 173 alias queries — 97.7% with aliases vs 24.3% without; control 97.1% in both.
- 100% local git repository: no change was committed or sent to the web; no secret is in the repository.
- Per-project git ledger: local repositories in `~/.memd/repos/<projectID>/`, with snapshots of notes/tasks/episodes, `plans/<id>/plan.md` + `steps.json`, and `maps/project.*` + `maps/modules/<module>/map.*`; commits grouped per event by the `ledger_commit` job.
- Automatic maps generated for the 4 projects (Projeto Padrão: 8 modules, 41 code files, 6 tests; TorrentTV: 9 modules, 19 files, 1 test; Projeto A and IA with no code detected in the directory).

## 33. Per-project memory git repository and plans

### 33.1 Git as historical mirror, SQLite as operational source

- Each project has a **local, separate** git repository in `~/.memd/repos/<projectID>/` (or under `git.repoDir`). No remote by default.
- SQLite remains the source of truth for search/injection; git stores append-only events, snapshots, and auditable history (diff/log/manual rollback).
- Layout: `events/YYYY-MM-DD/<ts>-<event>.json`, `notes/<id>.json`, `tasks/<id>.json`, `episodes/<id>.json`, `plans/<id>/plan.md`, `plans/<id>/steps.json`, `project.json`.
- Significant events (`note.created`, `note.updated`, `note.forgotten`, `note.replaced`, `note.merged`, `task.created`, `task.updated`, `episode.created`, `episode.consolidated`, `plan.created`, `plan.updated`, `plan.step.created`, `plan.step.updated`, `plan.checkpoint`, `sleep.completed`, `ledger.snapshot`) are written to `ledger_events` and schedule the `ledger_commit` job with debounce (`git.commitDelayMs`, default 2000 ms), grouping events into one commit per batch.
- On the first commit (or on `ledger.snapshot`), all current snapshots of the project are materialized; afterward, only affected entities.
- Pointers in `ledger_links` (entity → commit SHA → path) and in `plans.git_commit_sha`/`git_path`.
- Git failure keeps events pending and the job backs off; `git.enabled = false` marks events as `ignorado` and keeps the system operating without git.

### 33.2 Planning layer (SQLite + git mirror)

- Entities: `plans` (title, goal, scope, acceptance criteria, status, checkpoint, risks, `current_step_id`, `git_commit_sha`/`git_path`) and `plan_steps` (position, title, description, status, `depends_on`, acceptance criterion, pointers `note_ids`, `slot_ids`, `files_json`, `commit_sha`).
- Mirror format: **`plan.md`** (human: Objective, Scope, Acceptance criteria, Current checkpoint, Steps, Risks and rollback, pointers) + **`steps.json`** (machine: same structured content + pointers). Full specification in [PLANO.md](PLANO.md).
- API/tools: `/v1/plans*` and `/v1/ledger*` endpoints; `memory_plan` tool; commands `/memoria plano [ver <id>]` and `/memoria git`.
- Injection: in the dynamic addendum, if there is an `ativo` plan, includes a short `renderPlanInjection` summary limited by `injection.planTokens` (default 180): title/status, goal, current step, step acceptance, checkpoint, and next step.
- Automatic transitions: a `fazendo` step becomes `current_step_id`; a `concluida` step that was current advances to the next non-completed one (or `null`).

## 34-B. Multi-RAG (Initial phases A–D)

Retrieval from specialized channels (`semantic`, `planning`, `procedural`, `episodic`, `temporal`, `code`, `document`, `graph`) is orchestrated by `memd/src/rag/` with deterministic routing, RRF fusion, deterministic rerank, global budget, and per-channel telemetry (`rag_channel_stats`). Incremental indexing of code/documents (`code_chunks`, `document_chunks`) and a materialized graph (`graph_nodes`/`graph_edges`) complement the map. Endpoints: `POST /v1/rag/retrieve`, `POST /v1/rag/index`, `GET /v1/graph`, `POST /v1/graph/rebuild`. Configuration `rag.*`. Full details in [MULTIRAG.md](MULTIRAG.md).

## 34-C. Software Engineer, Planner, and Builder agents

OpenCode V2 agents in `agents/`: `software-engineer` (primary, orchestrator and sole memory writer), `planner` (read-only subagent), and `builder` (implementation/tests subagent, no memory writing). The installer copies the files to `~/.config/opencode/agents/`; local `default_agent` points to `software-engineer`. Cycle, permissions, envelopes, and limits in [AGENTES.md](AGENTES.md). Subagents receive memory/plan/map in read-only mode via `/v1/inject`; the idle hook still ignores turn writes by subagents.

## 34. Automatic project map and per-module submaps

- `refreshProjectMap(store, config, projectID)` in `memd/src/maps.ts` deterministically scans the project directory (no LLM, zero token cost). For TS/JS it uses the TypeScript AST (`typescript.createSourceFile`) for symbols/imports; resolves `tsconfig/jsconfig` `paths`/`baseUrl` and workspace packages (monorepo via `package.json` `name`).
- Module = relative directory of code files (`.` for files at the root); each module gets a submap in `module_maps`; the general map stays in `project_maps`.
- Per-module extractions: files (`path`, `lines`, `language`), exported symbols (TS/JS `export`, Python `def/class`, Go, Rust, and basic Java/Kotlin/C#/Swift), internal imports resolved to modules, external dependencies, dependent modules, tests (`*.test.*`, `*.spec.*`, `tests/`, `__tests__/`), commands from the nearest manifest (`package.json`, `Makefile`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `pom.xml`), parent/child dependencies.
- The general map stores summary, project commands, summarized module list, edges between modules, tests, files, and `fingerprint` (`HEAD` + dirty + size/mtime of scanned files), plus `source_commit_sha`/`git_dirty`.
- Storage: SQLite (`project_maps`, `module_maps`) as operational source and mirror in the project's git repo at `maps/project.md`, `maps/project.json`, `maps/modules/<path>/map.md`, and `map.json` (event `map.updated`).
- Automatic update by default (`map.enabled`, `map.autoRefresh`): schedules `map_refresh` at turn start if there is no map or the commit changed, at turn end if files were touched, and on `sleep`; `map.refreshDelayMs` groups updates. Manual: `POST /v1/map/refresh` or `/memoria mapa atualizar`.
- Injection: the dynamic addendum includes `Mapa do projeto` with summary, up to 14 modules, and up to 3 modules relevant to the query (by path/summary/symbol terms), limited by `map.injectTokens` (default 180).
- **Idempotency**: `refreshProjectMap(..., force=false)` compares `fingerprint` (HEAD + dirty + size/mtime of files/manifests) and `source_commit_sha`; if nothing changed, returns the current map without incrementing the version or writing an event/commit. `force: true` (or `/v1/map/refresh` with `force: true`) forces a new version. Auto-refresh is scheduled at the end of every turn (debounced), at turn start when there is no map/commit changed, and on `sleep`, also capturing edits via shell.
- Query: `memory_map` tool (`get`, `list`, `module`, `refresh`), commands `/memoria mapa [módulo]` and `/memoria mapa atualizar`, endpoints `GET /v1/map` (`module` optional) and `POST /v1/map/refresh`.
- **Cross pointers**: `plans` stores `map_id/map_version/map_fingerprint/map_commit_sha`; `plan_steps` stores `module_paths` and `ledger_event_ids` in addition to notes/turns/files/commit; when the map is committed, `module_maps.git_commit_sha/git_path` and `plans.map_commit_sha` are updated. Injection of the active plan includes the current step pointers and up to 3 linked notes (`noteIDs`) outside the stable block.
- **Subagents**: sessions with `parentID` receive **read-only** injection of memory/plan/map via `/v1/inject` (do not record slots or memory writes in the idle hook).
- **Restore/rollback**: `POST /v1/ledger/restore` and `/memoria restaurar <sha> <note|plan> <id>` restore the local git repo snapshot into SQLite; restoration records a new event (`note.restored`/`plan.restored`) instead of rewriting history.
