# ADR — Architecture decisions of Extended Memory v0.3

> **Language:** [English](ADR.md) | [Português](../ADR.md)

Status: accepted and implemented. Context: v0.3 architecture ("Extended Memory for Vibe Coding Agents"), single-user, local, OpenCode 2.5.x.

## ADR-01 — Separate `memd` daemon instead of memory inside the plugin process

**Decision.** Memory lives in its own local service (`memd/`), speaking HTTP on `127.0.0.1:7099` with a Bearer token, rather than inside the plugin process.

**Reasons.** The extraction/consolidation worker must continue after a session ends and survive plugin reloads; fault isolation and independent tests; the possibility of running `memdctl sleep` offline; SQLite in WAL mode accessed by a single writer.

**Consequences.** The plugin must discover the service (`~/.memd/service.json`), supervise it when absent and degrade silently when unavailable. `scripts/memdctl` and the installer manage the lifecycle.

## ADR-02 — SQLite + FTS5 as the primary index

**Decision.** `~/.memd/memoria.db` in WAL mode, with FTS5 (`notes_fts`, `slots_fts`) as the primary search index. Local embeddings via hashing (512 dims) provide hybrid search via RRF only when `embeddings.mode = "hash"` and the client requests `hybrid`.

**Reasons.** Zero external dependencies, transactional, portable, fast for a local corpus. FTS5 covers exact terms and code; hashing covers surface variations at no network cost.

**Consequences.** No external semantic embeddings; unknown tokens rely on FTS/reflex. The decision is reversible by keeping the embeddings column already present in the schema.

## ADR-03 — Deterministic verifier as the single source of trust

**Decision.** No confidence field produced by an LLM is accepted. `saveVerifiedNote` requires the evidence to exist literally (normalized by spaces and case) in the recorded turn (`locateEvidence`), classifies the evidence type (user > test > tool > assistant) and derives status by rule (`classifyStatus`): lessons become a hypothesis; user/test/tool evidence confirms; assistant-only evidence becomes a hypothesis. Independent confirmation requires a different turn and a different evidence type or a different episode.

**Reasons.** LLM proposals are noisy; verifiable provenance is a v0.3 requirement and allows measuring precision in the benchmark (suite C).

**Consequences.** The auxiliary model only adds value when it cites real excerpts; unsupported proposals are rejected and recorded in `discard_log` (redacted). The system remains useful with `llm.enabled=false`.

## ADR-04 — Deterministic extractor always active + queued auxiliary model with backoff

**Decision.** `extractTurn` always applies `deterministicProposals` (high-precision patterns: always/never/prefer/we decided/command, sentences of 12–300 characters). Then it tries the auxiliary model if enabled and not blocked. Jobs use the `jobs` queue, exponential backoff (30 s × 2^(n−1), cap 1 h, 6 attempts), `llm_state` in `meta`, and a `poke` at the end of the turn to process without waiting for the next cycle.

**Reasons.** The free model suffers `429`; without the deterministic path memory would stop. Backoff avoids a storm of calls and preserves quota.

**Consequences.** Deterministic notes may be more literal than the model's paraphrases; merging/deduplication (`jaccard ≥ 0.82` or normalized equality) consolidates overlaps when the model returns.

## ADR-05 — Auxiliary model via the local OpenCode service

**Decision.** `memd` calls `POST /api/experimental/generate/text` of the local OpenCode service with Basic auth `opencode:<password>`, reading `~/.local/state/opencode/service.json` (fallback `~/.config/opencode/service.json`), using `deepseek-v4.1-flash-free` (provider `opencode`). The model format is `{providerID, id}`.
**Note:** the code default remains `opencode`, but the current local installation uses `llm.provider = "deepseek"` / `deepseek-flash` (ADR-05 kept as a historical decision; see §21.2 of SISTEMA).

**Reasons.** Requires no additional API key; reuses the subscription/credential already configured by the user; it is the path supported by the app.

**Consequences.** The daemon depends on the local service being up for the auxiliary model; when the app closes, the deterministic path continues and jobs wait for later/backoff. The call has a configurable 60 s timeout.

## ADR-06 — Stable block frozen per session + dynamic addendum at the end

**Decision.** On the first `/v1/inject` of a session, the stable block (`## Memória do projeto (estável)`) is assembled with per-section budgets and persisted in `sessions.stable_text`/`stable_hash`/`stable_tokens`. The plugin injects it as a marked system part (`metadata["memoria-estavel"] = true`), a single time in the `system` array. The dynamic addendum (`## Memória (adendo desta chamada)`) is recomputed on every call, excludes notes whose statement already appears in the stable block, and is appended to the end of the last user message (or to a new `user` message if the last one is a `tool`).

**Reasons.** Preserve the provider's prompt cache (stable prefix identical byte-for-byte throughout the session) while timely information (notes relevant to the request, trigger alerts, checklist, board) arrives in the suffix. Injecting into the context rather than into a cache table keeps the contract deterministic and testable.

**Consequences.** New notes created during the session do not enter that session's stable block (they appear via the dynamic block/reflex); the next session incorporates them. Benchmark D verifies `stableHashes = 1` and budgets.

## ADR-07 — Turn capture in `context` and `experimental.idle`

**Decision.** `startTurn` runs in the `context` hook (first user message of that turn; the per-session pending state avoids duplication while the text is unchanged). `endTurn` runs on `experimental.idle`, ignoring sessions with `background.length > 0` and subagents (`parentID`). Capture reads `ctx.session.context` and extracts user text, assistant texts and tools, marking `failed` when any tool has an error. Tool errors (`tool.execute.after` with `status: "error"`) generate an attention event with a 15 s debounce.

**Reasons.** Idle payloads do not carry the full history; `ctx.session.context` is the consistent source. Avoid duplicate work in subagents and auxiliary calls.

**Consequences.** In very long sessions, reading the history on idle costs memory/time; capture limits texts (20k user/assistant, 60 tools, 2k per content). `pending` is in plugin memory: a reload in the middle of a turn can create a second slot on the next `context`; idle uses the pending slot (or creates one if absent).

## ADR-08 — Token telemetry via `session.step.ended`

**Decision.** The plugin records tokens/cost/cache of the main model via `session.step.ended` to `/v1/telemetry`, with `INSERT OR REPLACE` per event/message id. Auxiliary calls are recorded by `memd` itself in the `model_calls` table (`kind='aux'`, `source='extract_turn'`). The `session.usage.recorded` event is not part of the public event union of OpenCode 2.5.1 (`OpenCodeEvent`), so it is not subscribed to.

**Reasons.** Measure the impact on the cache (suite D/statistics) without double counting; keep the typed event contract.

**Consequences.** `session.usage.updated` (per-session aggregate, ephemeral) is not used to avoid double counting. Auxiliary cost is estimated by `memd` (approximate tokens via characters/4).

## ADR-09 — Checklist learned with gate and retirement

**Decision.** Episode lessons may nominate checklist items (`checklist`, status `candidata`). An item is only activated after two additional confirmations (three mentions in total) and at most 7 active items per project; items applied at least 5 times with a failure rate ≥ 60% are retired (`recordOutcome`). Checklist injection only occurs for `ativa` items. `reflection.enabled` and `guide.mode` start turned off as activation gates.

**Reasons.** Learned rules can be noisy; requiring confirmation and removing ineffective rules limits harm. Suite E measures the gate.

**Consequences.** The checklist takes at least three episodes to help; users can approve manually via `/v1/checklist/approve` (and retire via `/retire`).

## ADR-10 — Commands and tools in the plugin, synthetic output

**Decision.** `/memoria` and `/mem` are registered via `ctx.command.transform`; the response is sent with `ctx.session.synthetic({sessionID, text, description:"memória"})`, never inside idle. `memory_*` tools are registered via `ctx.tool.transform` with JSON Schema and perform HTTP calls to `memd`. `memory_forget` requires `confirm=true` to remove.

**Reasons.** Commands should not spend a model turn; tools give the agent explicit and auditable access; privilege separation on removal.

**Consequences.** Output is truncated at 12k characters. The user needs ID confirmation to remove notes.

## ADR-11 — Installation via symlink and global configuration

**Decision.** `scripts/install.sh` creates a symlink at `~/.config/opencode/plugins/memoria`, registers `{ "package": "<absolute path of the symlink>", "options": {} }` in `plugins[]` of `opencode.json` via `scripts/merge-opencode.ts` (backup `.bak`), materializes `memoria.json` and `~/.memd/config.json` and starts the daemon.

**Reasons.** Facilitates updates (just `git pull`/checkout); absolute path avoids relative resolution ambiguity; programmatic merge preserves third-party settings.

**Consequences.** `opencode.json` must be strict JSON; JSONC with comments aborts the installer without overwriting. The symlink is local to the machine.

## ADR-12 — No backfill

**Decision.** Sessions and messages existing before installation are not imported. Memory starts empty and learns from new turns.

**Reasons.** Explicit user decision; avoids bulk ingestion of old data with token cost and low-provenance noise.

**Consequences.** Value grows with use; the initial `stable_text` is minimal. There is no historical import command.


## ADR-13 — Specialized Multi-RAG retrieval
Eight specialized channels (semantic, episodic, procedural, temporal, code, document, planning, graph) with deterministic routing, RRF fusion, deterministic rerank, global budget (`rag.maxContextTokens`) and redistribution across channels.

## ADR-14 — Software Engineer orchestration
V2 agents: `software-engineer` (primary, orchestrator and sole memory writer), `planner` (read-only subagent) and `builder` (implementation/testing subagent). Explicit envelopes, step validation with evidence and per-tool permissions.

## ADR-15 — Adaptive canonical identity CAAA
Four layers: canonical (`agents/*.md` + audited hash version), specialization (`agent_specializations`), project (project notes filtered by `agent_roles`) and dynamic focus (`agent_states.dynamic_json` derived from plan/step/checkpoint).

## ADR-16 — Cross-project learning
Explicit promotion of validated notes to role/global specialization (`promoteSpecialization`), with deterministic candidates, sensitive-content protection, demotion without deleting the note, and ledger auditing; never autopromotes.

## ADR-17 — Per-agent write control
Only the exact primary agent `software-engineer` receives write capability (`POST /v1/capability/issue`, in-memory TTL). Write POST routes require `x-memd-capability`; the plugin denies write tools to Planner/Builder/unknowns; subagents receive only read-only context; denials audited in `~/.memd/security.log`.

## ADR-18 — Execution state machine
`plan_runs`, `plan_step_attempts` and `tool_evidence` control states (`planning`, `executing`, `blocked`, `completed`), dependencies, 3 attempts/step, 5 cycles without progress, exclusive lease per session and independent completion verification (tool/commit/slots).

## ADR-19 — Validated bidirectional SQLite/Git sync
`syncFromGit` imports manual edits only as `scope=projeto`, with valid type/evidence, without reviving forgotten/archived notes, without removing notes by file, and with structural validation of plans; rejections go to `discard_log` (`sync_rejected`).

## ADR-20 — Adaptive retrieval feedback
`rag_feedback` adjusts boosts per channel in a limited way (0.9–1.1) and the `rag_channel_stats` telemetry measures usage/tokens; metacognition exposes channels with low utility.

## ADR-21 — Project Snapshot Engine
Deterministic snapshot at three levels (executive, modules, Multi-RAG on demand), derived from SQLite, with sections versioned by hash, incremental reuse, health tied to commit/evidence, mirror in `snapshot/` in the Git ledger, automatic refresh and compact injection per role with per-session deduplication.

## ADR-22 — Deterministic metacognition
Process report derived from plans/attempts/tools/models/RAG/memory/tasks/errors (`GET /v1/metacognition`, tool `memory_metacognition`) with evidence-based recommendations and no self-mutation of identity, permissions or specializations.

## ADR-23 — Attention & Focus Manager (AFM)
Deterministic layer inside `memd` to manage attention/focus: window of up to 6 candidates derived from `plan_steps`/`tasks`, score explainable by configurable factors, 7-state machine (`OBSERVE/SELECT/FOCUS/REASSESS/SUSPEND/RESUME/EXPLORE`), hysteresis and switch cost, mandatory checkpoint and Task Snapshot (`task_snapshots`) before suspending/switching, resumption with stale detection by commit, exploration budget and `attention_decisions` trail. Progress derives only from `doneWhen` criteria/evidence; suspending/resuming preserves attempts and orchestration limits. Routes `GET/POST /v1/focus/*` (writes only with capability) and tool `memory_focus`; compact injection opt-in.

## ADR-24 — Peripheral attention, snapshot and AFM metacognition
Deterministic monitor without LLM (`scanAttentionSignals` in the worker tick and via `POST /v1/focus/scan`) keeps `attention_signals` deduplicated (stagnation, blockers, critical tasks, tool errors, stale snapshot, blocked run) with automatic resolution and explicit acknowledgment. Signals enter the compact injection and the versioned `focus` section of the Project Snapshot, with immediate refresh on focus mutations. Metacognition aggregates `signals.attention` and recommends reviewing signals, excessive switches, stale snapshots and suspended tasks; deterministic benchmark `bench/attention.ts` validates the policy (10/10 gates).

## ADR-25 — Advisory calibration of the AFM
`getAttentionCalibration` (`GET /v1/focus/calibration`, action `calibration` of `memory_focus`) evaluates `attention_decisions` in order per session/agent, measures whether switches/resumptions were followed by verified progress before the next focus change, and suggests limited adjustments to `hysteresis`, `weights.switchCost`, `maxSuspendedPerAgent` and `explorationBudget` (with `minSamples`, defaults and `applied: false`). Metacognition exposes `signals.attention.calibration` and recommends `calibrar_atencao`; no configuration is changed automatically. Benchmark `bench/attention-calibration.ts` validates against thrashing/healthy histories (11/11 gates).

## ADR-26 — Attention learning with synthetic counterfactual data
`bench/attention-sim.ts` generates synthetic projects with a DAG and observable factors, samples counterfactual outcomes for all candidates via a simulator with true weights distinct from the default, trains offline a lightweight logistic regression with standardization/L2 and evaluates on a holdout of disjoint seeds against the deterministic policy and an oracle. Reference result: 11,708 examples, completion 50.6% → 54.7% (+4.1 p.p.), utility −4.915 → −4.682, 10/10 gates. The model is experimental and is not used in production; synthetic data validates the pipeline, it does not replace shadow mode and a real holdout.

## ADR-27 — Neural attention factor with weight in the AFM
The neural network does not replace the deterministic policy: `attention-neural.ts` produces a factor `neuralAttention(factors) ∈ [0,1]` from the 10 observable AFM factors, and the score becomes `(Σ w_i factor_i + w_neural * neuralAttention) * 100`, with `attention.neural.enabled=false`, `attention.neural.shadow=true` (shadow mode does not change the score) and `weights.neural=0` by default, with silent fallback if the model is missing. The pipeline `bench/attention-data-gen.ts` + `bench/attention-nn.ts` generates synthetic projects via DeepSeek with a hard cost cap, stratified/anti-bias sampling (domain/stack/topology/task types, repaired topology, limited criticality), trains a lightweight MLP on counterfactual labels and calibrates the weight on validation, measuring holdout and auditing the distribution. A ~US$ 0.10 pilot generated 28 accepted projects and 53.3% → 56.7% completion on the holdout. Initial full run: 6,748 projects / US$ 9.8915; additional US$ 1.70 run: 1,220 projects / US$ 1.6949; combined dataset with **7,968 projects**, 90,000 examples, 5,608 train / 1,166 validation / 1,194 holdout. Holdout: deterministic AFM 48.2% → neural factor (weight 7) 49.1% completion, utility 2.618 → 2.672, productivity 72.1% → 72.7%, capturing 75.2% of the oracle's gain; 19/19 gates (completion ceiling relative to the oracle). Combined model deployed to `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`) and active in the live config with `enabled:true`, `shadow:false`, `weights.neural:7`; code default remains disabled/shadow. Real quality validation is still limited.

## ADR-28 — Multi-session continuity experiment
`bench/continuity.ts` simulates session interruption with decision/plan/checkpoint/Task Snapshot and a commit that makes the snapshot stale; it compares session 2 without memory vs with stable injection + Project Snapshot + resumption. Result: 100% vs 40% acceptance, 619 context tokens in the continuity arm, 11/11 gates. It is deterministic validation of the protocol. The live pilot in two OpenCode sessions (`bench/continuity-opencode.ts --live`) passed 11/11 gates: both arms had acceptance 1.0, but with continuity there was a 60.7% reduction in tokens, 6 steps, ~58.6% in cost (US$ 0.009121) and 8.2 s, within the US$ 0.30 cap (recorded spend US$ 0.021983). Ceiling effect: the contract was also resolved without memory; the proven live gain is in efficiency/resumption.

## ADR-29 — Per-project contextual RL/bandit for the neural factor
The global neural factor can be complemented by an online linear residual adapter per project (`attention_rl_state`), initialized at zero, updated with verified rewards (`progressDelta`/reconsideration) via advantage against an EMA baseline, with learning rate, L2 decay and clamps. The global model is frozen; each project learns only its own bounded adjustment in `clamp(neuralGlobal + RL, 0, 1)`. Config `attention.neural.rl` (off by default in code; can be enabled in config). Current live deployment: `attention.neural.rl.enabled=true` with `learningRate 0.05`, `maxAbsWeight 0.5`, `maxAdjustment 0.25`; isolation, bound and disable tests in `attention.test.ts` (7 tests; total suite 54 pass / 727 assertions).

## ADR-30 — Combined model, live activation and comparison with the free OpenCode model
The additional synthetic dataset of US$ 1.70 (1,220 projects, 306 calls, 1 rejected batch) was combined with the main one (7,968 total projects) and the global model was retrained: on the 1,194-project holdout, deterministic AFM 48.2% → neural factor (weight 7) 49.1% completion, utility 2.618 → 2.672, capturing 75.2% of the oracle's gain, 19/19 gates. The model was deployed to `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`) and activated in the live config (`shadow:false`, weight 7) with per-project RL enabled. In the live `cart` continuity run, the free model `opencode/deepseek-v4.1-flash-free` with continuity used 53.2% fewer tokens than without continuity (30,067 vs 64,212), 7 steps and 17.1 s less, with zero cost (the cost gate does not apply); in `ledger`, with the neural factor active, continuity had 1.0 vs 0.33 acceptance, but with more tokens/time (efficiency gates failed because of that). Decision: use the free model for iteration/measurements without API cost, keep paid deepseek for final quality tasks when necessary, monitor RL/neural factor in real use with rollback via config (`enabled:false`/`shadow:true`) and do not treat synthetic gain as production proof.

## ADR-31 — Evidence tied to the working copy (P0-01)
Introduces `project_workspaces` and `workspace_id` in `sessions`, `plan_step_attempts` and `tool_evidence`, with `worktree_fingerprint` of HEAD + relevant files (includes dirty tree). Criterion verification and snapshot health use the attempt's effective directory/workspace; evidence from another copy or another workspace does not validate the step. `recordPlanResult` requires the session to own the last attempt, preventing late reports after lease expiration/takeover. Legacy evidence with an empty workspace remains in history as unvalidated until re-checked. Coverage: `memd/test/evidence-workspace.test.ts` (01A–01F).

## ADR-32 — Uniform forgetting and data boundary (P0-02)
Ambiguous forgetting requests (natural language, command, tool or API) only preview candidates; confirmation requires explicit `noteIDs` and affects only the target and its references, preserving the board. Forgotten global notes are marked in all projects to prevent re-import. Archiving, intentional restoring, forgetting and purging have distinct effects documented in `OPERATIONS.md`/`SEGURANCA.md`. New diagnostic `GET /v1/privacy` lists destinations and data types without content/secrets, and restricted mode (`privacy.restricted` / `privacy.restrictedProjects`) blocks external calls from memd, including pending jobs, keeping deterministic extraction and local hash. Coverage: `memd/test/privacy-forget.test.ts` (02A–F).

## ADR-33 — Deduplication preserves requirement changes (P1-03)
Note deduplication no longer merges records when numeric values/units or polarity/negation diverge (`semanticSignatureCompatible`). `saveVerifiedNote` compares candidates only within the same `type`+`scope`, marks semantic conflicts as `contestada` (without adding confirmation), preserves sources and requires a valid `replaces` for explicit traceable replacement (`note.replaced`). `supportCheck` treats missing or inverted value/polarity as a hard conflict, keeping the note as `hipotese` when the literal evidence does not support the claim. Coverage: `memd/test/dedup-requirements.test.ts` (03A–03C).

## ADR-34 — Context budget, separate exposure and strategy credit in 4 states (P1-05)
**Decision.** (05A/05B) The essential plan block in the addendum has a reserved budget and smart truncation, preserving goal, step, acceptance criteria/`doneWhen`, checkpoint and next action; exposure (`retrieval_usage`) is recorded separately from declared use. (05C) Strategies follow the funnel `recommended → selected → applied → verified` in `strategy_tracking`: recommendation/injection does not generate credit; the Planner indicates the strategy in the report and the Software Engineer persists `select` (restricted write) and declares in `appliedStrategyIDs` in `record_result` only the strategies actually applied; only those receive an outcome after the step is accepted; idempotent resend with the same `idempotencyKey` does not duplicate counters, applications, `memory_outcomes` or tracking. (05D) `ESTRATEGIAS.md`, `METACOGNICAO.md` and `AGENTES.md` were unified under that rule, separating for notes/checklists **exposure** (`retrieval_usage`) from **demonstrated use** (e.g., `checklist.applications`) and **result** (`memory_outcomes`/`memory_utility`), making explicit that correlation does not prove causality and does not promote/retire automatically.

**Reasons.** Avoid undue credit for a mere recommendation, duplication on replay and promotion/retirement decisions based on exposure instead of use/result.

**Consequences.** Strategies are only credited when declared as applied; the auditable history is in `strategy_tracking` and `strategy_applications`. Evidence: `memd/test/context-budget-exposure.test.ts` (05A/05B), `memd/test/strategy-funnel.test.ts` (05C: A credited, B only recommended without credit, idempotent replay without duplication), `memd/test/strategies.test.ts` (includes `recommended_only_no_credit` in the bench), full suite `82 pass / 0 fail` (30 files, 1046 expectations) and `tsc --noEmit` clean.
