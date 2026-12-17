# OPENCODE WITH EXTENDED MEMORY — v0.3

**Language:** [English](README.md) | [Português](README.pt-BR.md)

**Go beyond the context window.**

*Extended Memory for Vibe Coding Agents*

**The same OpenCode, now with Extended Memory.** This repository is not a fork or a different OpenCode client: it is the OpenCode you already use, plus the `plugin/` plugin and the local `memd/` service (SQLite + FTS5), which add persistent memory across sessions without replacing OpenCode. The plugin registers in `~/.config/opencode` and `memd` runs locally on `127.0.0.1:7099`.

Implementation of the **Extended Memory v0.3** architecture for OpenCode: a thin plugin (`plugin/`) and a local memory service (`memd/`) on SQLite + FTS5, with deterministic injection, verifiable provenance, background consolidation and gated benchmarks.

The system is **local, single-user and with no mandatory LLM dependency**: the deterministic extractor keeps preferences, decisions, constraints and commands alive even when the auxiliary model is unavailable. When available, the configured auxiliary model (OpenCode's local service or the DeepSeek API — the current local installation uses `deepseek-flash`) proposes notes, tasks and lessons, but every proposal goes through the deterministic verifier (the evidence must exist verbatim in the recorded turn).

> **Full documentation:** [docs/en/SISTEMA.md](docs/en/SISTEMA.md) describes in detail the architecture, data model, turn lifecycle, extraction, verification, search, injection, consolidation, HTTP API, configuration and limitations. The Multi-RAG architecture (semantic/planning/procedural/episodic/temporal/code/document/graph channels, incremental indexing and budget) is in [docs/en/MULTIRAG.md](docs/en/MULTIRAG.md). The **Software Engineer**, **Planner** and **Builder** agents are described in [docs/en/AGENTES.md](docs/en/AGENTES.md) and defined in `agents/`; the **canonical/adaptive/dynamic (CAAA)** layered architecture is in [docs/en/CAAA.md](docs/en/CAAA.md); the write-boundary, validated-sync and confidentiality controls are in [docs/en/SEGURANCA.md](docs/en/SEGURANCA.md); the state machine/lease/verification is in [docs/en/ORQUESTRACAO.md](docs/en/ORQUESTRACAO.md); the Project Snapshot Engine is in [docs/en/SNAPSHOT.md](docs/en/SNAPSHOT.md); the deterministic metacognition is in [docs/en/METACOGNICAO.md](docs/en/METACOGNICAO.md); experience-validated strategies are in [docs/en/ESTRATEGIAS.md](docs/en/ESTRATEGIAS.md); the Attention & Focus Manager (AFM) is in [docs/en/ATENCAO.md](docs/en/ATENCAO.md); the multi-session continuity experiment is in [docs/en/CONTINUIDADE.md](docs/en/CONTINUIDADE.md). The versioned plan format (`plan.md` + `steps.json`) is in [docs/en/PLANO.md](docs/en/PLANO.md). Daily operation in [docs/en/OPERATIONS.md](docs/en/OPERATIONS.md) and decisions in [docs/en/ADR.md](docs/en/ADR.md).

- **Per-project git ledger**: significant events (notes, tasks, episodes, plans, checkpoints) are grouped and versioned in a separate local git repository per project at `~/.memd/repos/<projectID>/`.
- **Versioned plans**: active plan with goal, acceptance criteria, steps with dependencies/pointers, checkpoint and risks; source in SQLite, mirrored to `plans/<id>/plan.md` + `steps.json` and summarized in the dynamic addendum (`injection.planTokens`). Use `memory_plan`, `/memoria plano` or `/memoria git`.
- **Automatic project map**: overall map + per-module submap (files, symbols, internal/external imports, dependents, tests, commands), scanned deterministically without LLM and updated by default on use, on `sleep` or via `/memoria mapa atualizar`; mirrored to `maps/` in the project's git repo and injected as a short summary (`map.injectTokens`). Use `memory_map` or `/memoria mapa [módulo]`.

## Installation

```bash
./scripts/install.sh
```

The installer:

1. creates the symlink `~/.config/opencode/plugins/memoria -> <repo>/plugin`;
2. registers the plugin in `~/.config/opencode/opencode.json` (preserves the rest and makes a `.bak` backup);
3. creates `~/.config/opencode/memoria.json` (plugin configuration) and `~/.memd/config.json`;
4. generates the local token at `~/.memd/token` (mode `600`);
5. starts the `memd` daemon on `127.0.0.1:7099`.

Restart OpenCode after installing. **There is no backfill** of old sessions: memory starts from new turns.

Requirements: OpenCode 2.5.x (the Bun embedded in the app is used by the installer; if needed, set `MEMORIA_BUN=/path/to/bun`).

## How it works

```
user ─▶ OpenCode ─▶ memoria-estendida plugin ──HTTP+Bearer──▶ memd (127.0.0.1:7099)
                       │  context hook                         │  SQLite WAL + FTS5
                       │  experimental.idle                    │  jobs/worker
                       │  session.step.ended telemetry         │  deterministic + auxiliary extractor
                       └  /memoria, memory_* tools            └  ~/.memd/memoria.db
```

- **Turn start** (`context` hook): the plugin registers the turn at `/v1/turn/start` (extracts explicit remember/forget requests and reflection notes) and requests injection at `/v1/inject`.
- **Stable block**: built once per session and frozen in `sessions.stable_text`; it is injected as a system part (`## Memória do projeto (estável)`), preserving the prompt cache prefix.
- **Dynamic addendum**: built on every call and appended to the **end of the last message** (or in a new user message if the last one is `tool`), containing only relevant notes that are not in the stable block, alerts, active checklist and work board. Because it is a suffix, it does not invalidate the prefix cache.
- **Turn end** (`experimental.idle`): reads the stored conversation via `ctx.session.context`, captures assistant text and tools, and sends `/v1/turn/end`. `memd` queues `extract_turn` and processes it immediately (worker with `poke`).
- **Extraction**: a high-precision deterministic pass (always/never/prefer/we decided/command) and, if the auxiliary model is available, a call to `deepseek-v4.1-flash-free` via OpenCode's local service. Every note requires verbatim evidence in the turn (user, test, tool or assistant; the last two become hypotheses where applicable).
- **Consolidation (sleep)**: after inactivity (`sleep.idleMinutes`) or via `/memoria sono`, turns become episodes, duplicate notes are merged, notes linked to files are revalidated against git, and the learned checklist is nominated/activated/retired.
- **Telemetry**: `session.step.ended` records main model tokens/cost/cache in `model_calls` (deduplicated by id). Auxiliary model calls are recorded by `memd` itself (`kind='aux'`).

## Day-to-day usage

### Commands

| Command | Effect |
| --- | --- |
| `/memoria` | status, counts and help |
| `/memoria buscar <termo>` | search notes and turns (FTS5 + lexical expansion + local hybrid by default) |
| `/memoria notas [termo]` | list project notes |
| `/memoria lembrar <texto>` | record an explicit note |
| `/memoria esquecer <termo>` | show candidates (nothing is removed) |
| `/memoria esquecer-confirmar <ids...>` | remove the given notes |
| `/memoria tarefas` | open tasks |
| `/memoria tarefas-concluir <id>` | complete a task |
| `/memoria checklist` | learned checklist |
| `/memoria episodios` | consolidated episodes |
| `/memoria sono` | run consolidation now |
| `/memoria guia` | regenerate the project guide |
| `/memoria exportar` | export memory as Markdown |
| `/memoria stats` | memory, token, cache and cost metrics |
| `/memoria revalidar` | queue git-based revalidation of notes |
| `/memoria reindexar` | generate semantic aliases for eligible notes |
| `/memoria plano [ver <id>]` | list plans or show a plan |
| `/memoria mapa [módulo]` / `/memoria mapa atualizar` | query or regenerate the project map |
| `/memoria snapshot [atualizar]` | read the executive Project Snapshot or force an update |
| `/memoria metacognicao [dias]` | evidence-based process report |
| `/memoria git` | history of the project's local Git ledger |
| `/memoria restaurar <sha> <note\|plan> <id>` | restore a snapshot from the ledger |
| `/memoria sincronizar` | import validated manual edits from the ledger (`syncFromGit`) |

Command output is delivered as a synthetic message in the session (does not trigger the model).

### Tools exposed to the agent

- `memory_search` — searches verified notes, hypotheses and previous turns.
- `memory_remember` — records an explicit durable note (optional `type`, `roles`, `scope`); write restricted to the Software Engineer.
- `memory_forget` — lists candidates; only removes with `confirm=true` and IDs.
- `memory_task` — lists, creates or updates project tasks.
- `memory_board` — reads, writes or clears the durable work board.
- `memory_status` — state and metrics (optionally `verbose`).
- `memory_plan` — versioned plan + state machine (`next`, `start_step`, `release_lease`, `record_result`, `checkpoint`, ...).
- `memory_map` — overall/module project map (`refresh` requires the Software Engineer).
- `memory_specialization` — cross-project specializations (`list`, `candidates`, `promote`, `demote`).
- `memory_snapshot` — executive/module Project Snapshot (`get`, `module`, `refresh`).
- `memory_metacognition` — deterministic process report and evidence-based recommendations.
- `memory_focus` — deterministic Attention & Focus Manager: candidate window, hysteretic selection, re-evaluation by verified progress, suspension with checkpoint/Task Snapshot, resume with stale detection, and exploration budget.
- `memory_strategy` — experience-validated strategies (`list`, `recommend`, `create`, `apply`, `validate`, `retire`).

## Configuration

`~/.config/opencode/memoria.json` (plugin):

```json
{
  "enabled": true,
  "autostart": true,
  "url": "http://127.0.0.1:7099",
  "port": 7099,
  "tokenFile": "~/.memd/token",
  "memdEntry": "/path/to/repo/memd/src/main.ts",
  "inject": true,
  "commands": true,
  "tools": true,
  "telemetry": true,
  "debug": true
}
```

`~/.memd/config.json` (service): `llm`, `sleep`, `injection` (token budgets), `embeddings` (`hash`/`off`/optional `semantic-local` with fallback), `rag` (Multi-RAG), `git` (local ledger + validated sync), `map` (automatic map), `agents` (CAAA budgets), `snapshot` (PSE, `includeInInject: true` by default), `reflection.enabled` (default `false`), `guide.mode` (`off`/`file`/`instructions`), `triggers`, `exclude`.

The auxiliary provider can be OpenCode's local service (`llm.provider: "opencode"`) or the DeepSeek API (`llm.provider: "deepseek"`). To use the DeepSeek API, run `BUN_BE_BUN=1 "$CLI" scripts/deepseek-key-ui.ts`, open `http://127.0.0.1:7199` and save the key (it is stored at `~/.memd/deepseek.key`, mode `600`, outside the repository). Configuration example:

```json
{
  "llm": {
    "enabled": true,
    "provider": "deepseek",
    "modelID": "deepseek-flash",
    "apiBase": "https://api.deepseek.com",
    "apiKeyFile": "~/.memd/deepseek.key",
    "semanticAliases": true
  }
}
```

With `semanticAliases: true`, `memd` uses the chat model to generate search aliases (PT–EN synonyms/paraphrases) for eligible notes (confirmed or importance ≥ `aliasMinImportance`) in batches (`aliasBatchSize`), during consolidation or via `/memoria reindexar` — not on every turn. Auxiliary extraction also has economic caps by default (`maxInputChars: 12000`, `maxOutputTokens: 800`, `maxAuxTokensPerDay: 200000`, `maxAuxCallsPerDay: 400`, `skipTrivialTurns: true`), and injection has an overall cap (`stableTokens: 800`, `dynamicTokens: 1400`, `maxHypotheses: 2`). The DeepSeek API has no embeddings endpoint.

Useful environment variables: `MEMD_HOME` (default `~/.memd`), `MEMD_CONFIG`, `MEMORIA_CONFIG`, `MEMORIA_ENABLED`, `MEMORIA_URL`, `MEMORIA_MEMD_ENTRY`, `MEMORIA_BUN`.

## Operation

Day-to-day control is done via `scripts/memdctl`:

```bash
./scripts/memdctl status     # health + /v1/status
./scripts/memdctl doctor     # installation diagnostics
./scripts/memdctl logs 100   # last lines of ~/.memd/memd.log
./scripts/memdctl restart
./scripts/memdctl sleep      # manual consolidation
./scripts/memdctl forget <projectID> <termo>
./scripts/memdctl forget <projectID> --confirm note_... 
```

The plugin also keeps a lightweight log at `~/.memd/plugin.log` (1 MB rotation) when `debug: true`.

Details in [docs/en/OPERATIONS.md](docs/en/OPERATIONS.md). Architecture decisions in [docs/en/ADR.md](docs/en/ADR.md).

## Development and verification

The repository does not assume `bun` on `PATH`; use the CLI embedded in OpenCode (adjust the path for your version):

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" test                 # tests (unit + integration with a real daemon)
BUN_BE_BUN=1 "$CLI" x tsc --noEmit -p tsconfig.json
BUN_BE_BUN=1 "$CLI" bench/run.ts         # gated benchmark (A–G)
BUN_BE_BUN=1 "$CLI" bench/long-task.ts   # long-task benchmark (plan+map+ledger+cost)
BUN_BE_BUN=1 "$CLI" bench/caaa.ts        # CAAA: isolation, roles, security, tokens
BUN_BE_BUN=1 "$CLI" bench/snapshot.ts    # Project Snapshot: resume, dedup, invalidation, ledger
BUN_BE_BUN=1 "$CLI" bench/llm-agent.ts --live     # optional: A/B measurement with a real LLM (DeepSeek)
BUN_BE_BUN=1 "$CLI" bench/project-agent.ts --live # optional: multi-step project + interruption/resume
BUN_BE_BUN=1 "$CLI" bench/ab-opencode.ts --live    # optional: real A/B conventional OpenCode vs architecture
```

Structure:

```
memd/src/            local service (HTTP, SQLite/FTS5, core, extraction, jobs)
  db.ts              schema and Store
  http.ts            HTTP contract /v1/*
  main.ts            daemon, --sleep, --check
  core/              notes, verify, search, inject, turn, checklist, episodes, revalidate...
  extraction.ts      deterministic + auxiliary extractor and verifier
  jobs.ts            worker with exponential backoff and auto-sleep
plugin/              OpenCode plugin (V2)
  index.ts           context/idle/telemetry/tool hooks
  src/               client, daemon supervisor, commands, tools, messages
bench/               A–G benchmarks, long-task, CAAA, snapshot, LLM/project-agent
scripts/             install.sh, memdctl, merge-opencode.ts
docs/                operations and ADR
```

## Evaluation results

- `bench/ab-opencode.ts --live` (real 4-arm pilot, `cart` task, deepseek-flash): baseline 1.0; memory-only 0.5; architecture without strategies 0.4; architecture + validated strategy **1.0** (+0.6 gain over the architecture without strategies; cost/tokens below baseline in this sample). `auth` task validated in the strategy arm: 1.0. In earlier runs the baseline sometimes got it right by inference and sometimes failed (variability); this is not yet statistical superiority.
- `bench/project-agent.ts --live`: 4/4 with context vs 1/4 without context on resume/rules/implementation (paraphrase-tolerant evaluation).
- `bench/strategies.ts`: 15/15; synthetic calibration with precision/recall 0.967 (60 strategies × 8 trials); attribution across 4 states (recommended→selected→applied→verified) with no credit for recommendations that were not applied.
- `bench/experience.ts`: 11/11 gates; holdout of 8 tasks/2 projects — without strategies 3/8, candidate strategies 3/8, validated strategies 8/8 (complex 5/5), with no undue credit (deterministic decision simulation).
- `bench/attention.ts` (AFM): 10/10 gates; 3 scenarios — without AFM 0/6 tasks completed and 12 wasted attempts; with AFM 6/6 completed, 3 checkpoints, 3 resumes preserving attempts, stale detection, peripheral signals and exploration budget respected (deterministic decision simulation).
- `bench/attention-calibration.ts`: 11/11 gates; a "thrashing" history suggests `hysteresis 12→15`, `weights.switchCost -0.7→-0.84`, `explorationBudget 3→2`; a healthy history suggests no adjustment; config is never changed automatically.
- `bench/attention-sim.ts`: 10/10 gates; learns attention from 11,708 synthetic counterfactual examples (80 training projects/60 holdout); light logistic regression improves completion from 50.6% → 54.7% (+4.1 p.p.) and utility −4.915 → −4.682 vs the deterministic score; it recovers a positive `unblock` and a negative `switchCost` (synthetic simulation, real validation pending).
- `bench/attention-nn.ts` (combined synthetic dataset: 6,748 main projects + 1,220 additional = **7,968 projects**; total cost ~US$ 11.68 in synthetic data, namely US$ 9.8915 + pilots ~US$ 0.094 + US$ 1.6949 additional; 1,997 calls; 11 rejected batches): 12 domains (max share 8.4%), 10 stacks (10.1%), 12 task types (13.2%), criticality 15.7%, duplicates 10.1%, missing findings 0.24%; split 5,608 train / 1,166 validation / **1,194 holdout**, 90,000 examples, MLP 10→24→1: deterministic AFM 48.2% → AFM + neural factor (weight 7) **49.1%** completion, utility 2.618 → 2.672, productivity 72.1% → 72.7%, capturing 75.2% of the oracle's gain (49.4%); Brier ~1.5e-5; **19/19 gates**. Model deployed at `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`), with the factor **active in the live configuration** (`enabled:true`, `shadow:false`, `weights.neural:7`) and verified in `/v1/focus/candidates` (`neural` ~0.27–0.31). It remains experimental: real quality validation is limited and rollback is configurable.
- **Per-project online RL:** per-project neural residual adapter (`attention_rl_state`, `memd/src/core/attention-rl.ts`) initialized at zero, updated with verified rewards (`progressDelta`/reconsideration), with `learningRate 0.05`, `maxAbsWeight 0.5`, `maxAdjustment 0.25`, L2 and clamps; enabled in the live config (`attention.neural.rl.enabled=true`), without changing the global model. Isolation/limit/disable tests; full suite **54 pass, 0 fail, 727 assertions** + plugin **10 pass, 44 assertions**. Still no real evidence of consistent gain; monitor drift.
- `bench/continuity-opencode.ts --live` with the free model `opencode/deepseek-v4.1-flash-free` (cart, neural factor active): without continuity 1.0 / 17 steps / 64,212 tokens / $0 / 97.6 s; with continuity **1.0 / 10 steps / 30,067 tokens / $0 / 80.5 s** (−53.2% tokens, −7 steps, −17.1 s; the cost gate does not apply since both are $0). Compared to paid deepseek with continuity (26,894 tokens, $0.006431, 33.9 s): the free model is slower, zero cost and similar tokens. Report: `bench/results/continuity-opencode-free-cart.json`.
- `bench/continuity-opencode.ts --live` with `CONT_TASK=ledger CONT_NEURAL=on` (deepseek-flash): without continuity 0.33 / 9 steps / 15,916 tokens / $0.004340 / 21.3 s; with continuity **1.0 / 12 steps / 26,403 tokens / $0.006683 / 38.8 s** (quality gain of +0.67, but more tokens/time; efficiency gates failed because of that). Report: `bench/results/continuity-opencode-ledger-neural.json`.
- `bench/continuity.ts` (multi-session continuity): 11/11 gates; session 2 resumed with memory/plan/snapshot/stale Task Snapshot recovers contract+checkpoint+next action and reaches 100% acceptance vs 40% without continuity, with 619 context tokens (deterministic simulation).
- `bench/continuity-opencode.ts --live` (cart, deepseek-flash, real pilot): both acceptance 1.0 (ceiling effect); with continuity it used **60.7% fewer tokens** (26,894 vs 68,401), **−6 steps**, **−US$ 0.009121 (≈58.6% lower cost)** and **−8.2 s**; 11/11 efficiency/resume gates. Recorded pilot cost US$ 0.021983, within the US$ 0.30 cap.
- `bench/continuity-suite.ts` (3 scenarios × 2 repetitions): **10/10 gates**; cart 1.0 vs 0.4; ledger 1.0 vs 0.33; requirement change 1.0 vs 0.38; average delta +0.63; max context 650 tokens. Live test with the neural factor active in a temporary memd: acceptance 1.0, 14 steps, 29,217 tokens, US$ 0.007323 (no quality gain on this simple task; integration validated).
- The other deterministic benchmarks (`run`, `long-task`, `caaa`, `snapshot`) pass as regression.

Central limitation: there is no multi-project/multi-task benchmark demonstrating that strategic learning improves future decisions. Details and a proposal for tracking states (recommended→selected→applied→verified) are in [docs/en/ESTRATEGIAS.md](docs/en/ESTRATEGIAS.md).

## Known limitations

- No backfill: sessions from before installation are not imported.
- OpenCode's free auxiliary model may respond `429` (usage limit). In that case `memd` marks `llm_state` with exponential backoff (up to 1 h), discards the attempt in `discard_log` and keeps operating with the deterministic extractor. Alternatively, use `llm.provider: "deepseek"` with the DeepSeek API (`deepseek-flash`/`deepseek-v4-pro`); switching provider/model automatically clears the old block.
- Default embeddings are deterministic local hashing (`hash-v2`, 512 dims) with PT/EN synonym alignment; hybrid search is active by default when `embeddings.mode = "hash"`. There is an optional `semantic-local` provider (Ollama/OpenAI-compatible) with fallback to hash, but the default remains `hash`; synonyms outside the lexicon/aliases still have limited coverage.
- `session.usage.recorded` is not part of the public event union in OpenCode 2.5.1; the plugin subscribes to `session.step.ended` (main model) and `memd` records its own auxiliary calls.
- `opencode.json` must be strict JSON (the installer does not parse JSONC with comments; it makes a `.bak` backup before changing it).
- No verification against external MCP/embeddings servers: the scope is local and single-user.
