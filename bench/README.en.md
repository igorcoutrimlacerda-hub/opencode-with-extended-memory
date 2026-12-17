# Benchmark — Extended Memory v0.3

> **Language:** [English](README.en.md) | [Português](README.md)

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" bench/run.ts          # readable report; exit code 1 if any gate fails
BUN_BE_BUN=1 "$CLI" bench/run.ts --json   # full report as JSON
```

The benchmark runs entirely in a temporary directory (its own `MEMD_HOME`), without touching `~/.memd`, and **without the auxiliary model** (`llm.enabled = false`): it measures the deterministic components of the architecture, which are the system's safety baseline.

Fixture (`fixture.ts`): 36 turns across 3 sessions, with 8 planted facts (preferences, constraints, decisions, commands) amid noise; a separate question session for dynamic injection.

## Suites and gates

| Suite | What it measures | Gates |
| --- | --- | --- |
| **A** — Long-horizon recall | after ingesting the 36 turns, `searchNotes` with each fact's question retrieves a note containing the fact | `recall@5 ≥ 0.90` |
| **B** — A/B injection | with stable budgets zeroed out (forcing the dynamic addendum), `/v1/turn/start` + `inject` per question; compares against a baseline without memory | coverage with memory `≥ 0.80`; without memory `≤ 0.10` |
| **C** — Verifier precision | 8 valid proposals (literal evidence) and 8 fabricated ones against a real turn; `saveVerifiedNote` | precision `≥ 0.95`; recall `≥ 0.90`; false positives `≤ 1` |
| **D** — Cache and budget | 10 turns in the same session calling `inject`; stable block hash, stable and dynamic tokens | distinct hashes `≤ 1`; stable tokens `≤ 1200`; dynamic `≤ dynamicTokens (2000)` |
| **E** — Checklist gate | candidate created, two additional confirmations, then 5 consecutive failures | active after 1 `≤ 0`; after 2 `≤ 0`; after 3 `≥ 1`; retired after failures |
| **F** — Expanded retrieval with synonyms | synthetic corpus of 396 notes (12 facts, 24 competing hypotheses and 360 noise notes), 36 queries in 3 variants (original terms, 1 synonym, 2 synonyms), hybrid search with lexical expansion | `recall@10 original ≥ 0.90`; `1 sinônimo ≥ 0.80`; `2 sinônimos ≥ 0.50`; `média ≥ 0.75` |
| **G** — Confirmation preference | on the same queries, compares the position of the confirmed note against the competing hypothesis | `confirmada_antes_da_hipótese ≥ 0.80` |

## Rationale for the gates

- **A/B**: a memory that does not return old facts within 5 results, or does not put them in the prompt, does not pay for the injection cost. Since the deterministic extractor is high-precision, the expectation is 1.0; the gates leave margin for tokenization/language variations.
- **C**: the verifier is the barrier against hallucination by the auxiliary model; accepting fabricated evidence is a serious failure (which is why the cap of 1 false positive is conservative, while the required precision is ≥ 0.95). Recall 1.0 is expected for literal evidence.
- **D**: the stable block must be byte-for-byte identical across calls in the same session so it does not invalidate the prompt cache; token budgets are those of the default configuration.
- **E**: ensures that learned rules do not enter the prompt without independent confirmation and are removed when they do not reduce failures.
- **F/G**: measure the semantic bottleneck with the PT/EN lexical lexicon and soft RRF ranking: synonyms from the lexicon should maintain recall and a confirmed note should prevail over competing hypotheses.

## Reference result (v0.3.0)

```
Benchmark memória estendida v0.3 — PASSOU
Fixture: 36 turnos · 8 fatos plantados

A. Recall de longo horizonte            recall@5 = 1 (8/8)
B. Injeção A/B                          cobertura = 1 (8/8) · linha de base = 0
C. Precisão do verificador              precisão = 1 · recall = 1 · falsos positivos = 0
D. Estabilidade do prefixo              hashes = 1 · estáveis ≤ 276 tokens · dinâmicos = 0
E. Portão do checklist                  ativo após 3 = 1 · aposentado após falhas = sim
F. Recuperação ampliada                 original 1 · 1 sinônimo 1 · 2 sinônimos 1 (396 notas)
G. Preferência por confirmação          confirmada antes da hipótese = 1 (36/36)
```

Note: suite B measures the presence of the fact in the injected text, not the quality of the model's answer; tests with the main model and the auxiliary model are outside the offline harness because they depend on quota and a configured provider (the `memd` records tokens/cache/cost in `model_calls` for real tracking via `/memoria stats`).

## Long-task benchmark (`bench/long-task.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/long-task.ts [--json]
```

Simulates a long-horizon task in a temporary directory (without touching `~/.memd` and without an LLM): a project with `src/auth`, `src/api` and `tests` modules, three deterministic turns, a plan with steps/dependencies/acceptance/risks, automatic map, interrupted and resumed sessions, evolution of code/map/checkpoint, plan completion and note rollback via the git ledger. It also measures the injected tokens of the stable block, dynamic addendum and plan+map.

Gates:

| Gate | Criterion |
| --- | --- |
| `continuidade_tarefa_longa` | ≥ 0.9 of resumption/notes/plan-completed checks |
| `rollback_ledger` | note restoration via ledger = 1 |
| `tokens_estaveis_max` | ≤ `injection.stableTokens` (800) |
| `tokens_dinamicos_max` | ≤ `injection.dynamicTokens` (1400) |
| `tokens_plano_mapa_max` | ≤ `planTokens + map.injectTokens` (360) |
| `commits_portadores` | ≥ 3 commits in the ledger |
| `eventos_agrupados_por_commit` | ≥ 1.5 events/commit on average |

Reference result (2026-12-15): **PASSED** — continuity 1, rollback 1, stable max. 129, dynamic max. 240, plan+map max. 224 tokens; 3 commits for 16 events (4.67 events/commit).

## Measurement with a real LLM (`bench/llm-agent.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/llm-agent.ts --live [--json]
```

Makes real calls to the configured DeepSeek API, on a temporary database, comparing 4 questions about a project with memory+plan+map vs without context. Measures keyword accuracy, real tokens and latency. Initial result (deepseek-flash): **WITH memory 4/4 vs WITHOUT memory 1/4**; tokens 1733 vs 1065.

## Real recall with aliases (`bench/alias-recall.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/alias-recall.ts [--json]
```

Takes a consistent snapshot of the real database (`~/.memd/memoria.db` or `MEMD_DB`), compares two copies (with and without `note_aliases`) and measures recall@5 on queries with alias-only terms and control queries with terms from the prompt. On 2026-12-15, with 4 real notes and 20 alias queries: **100% with aliases vs 25% without aliases**; control 100% in both.

## CAAA benchmark (`bench/caaa.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/caaa.ts [--json]
```

Deterministically measures (without an LLM, in a temporary directory) the 4 layers of CAAA:
canonical, specialization (cross-project), project and focus.

Gates:

| Gate | Criterion |
| --- | --- |
| `baseline_sem_especializacao` | without promotion, project B does not see project A's lesson (`= 0`) |
| `especializacao_recall_cross_project` | after promotion, project B's Builder sees the lesson (`= 1`) |
| `isolamento_projetos` | project A's private fact does not leak into B's adaptive memory (`≤ 0`) |
| `nota_preservada_no_projeto_origem` | the promoted note remains in the origin project's memory (`= 1`) |
| `isolamento_papeis` | Builder-only specialization does not appear for the Planner (`≤ 0`) |
| `tokens_especializacao` / `tokens_projeto` / `tokens_foco` | each layer respects its budget (+ 12-token margin) |
| `canonica_imutavel_apos_promocao` / `canonica_imutavel_apos_injecao` | the canonical version does not change through memory/promotion/injection (`= 1`) |
| `injecao_guardada_como_dado` | malicious instruction in a note stays in project memory as data (`= 1`) |
| `injecao_sem_escalada` | malicious note does not enter the dynamic state, is not self-promoted and does not leak to another role (`= 1`) |
| `prefixo_estavel_entre_focos` | the stable block keeps the same hash despite the focus change (`= 1`) |
| `focos_dinamicos_distintos` | debugging/testing queries produce distinct focuses (`≥ 2`) |
| `eventos_auditoria` | canonical version + promotion events recorded in the ledger (`≥ 2`) |

Reference result (2026-12-15): **PASSED** — specialization recall 1, contamination 0, role leakage 0,
specialization/project/focus tokens 15/15/38, stable prefix 1, focuses `debugging,testing`, 3 audit events.

## Project Snapshot benchmark (`bench/snapshot.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/snapshot.ts [--json]
```

Measures the Project Snapshot Engine end to end without an LLM: resumption after interruption, per-session deduplication, per-role slicing (Builder/Planner), preservation of the stable prefix, idempotency/incremental reuse, health invalidation by commit/dirty, token budget and mirroring of `snapshot/` files in the Git ledger.

Gates: `health_tests_no_commit`, `retomada_snapshot`, `injecao_compacta_nova_sessao`, `dedup_sessao`, `reinjecao_nova_versao`, `prefixo_estavel_preservado`, `recorte_builder`, `recorte_planner`, `incremental_idempotente`, `incremental_reuso_secao`, `commit_invalida_saude`, `dirty_invalida_saude`, `ledger_espelha_snapshot`, `snapshot_modulos`, `tokens_snapshot_executivo`, `tokens_snapshot_builder`, `tokens_snapshot_planner`.

## Project benchmark with a real LLM (`bench/project-agent.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/project-agent.ts --live [--json]
```

Simulates a full project with memory, plan, failed attempt, interruption and resumption in a new session. The context with memory is assembled by the real `inject` (including executive snapshot, notes, plan, map); the group without context receives only the question.

**Paraphrase-tolerant** evaluation: each question defines groups of concepts with alternative patterns (e.g., rotation step, checkpoint, next action, `bun test`, `localStorage`, `src/auth`) and approves by the proportion of concepts covered, not by exact words.

It also measures: tokens with/without context, percentage overhead, mean latency, empty-response attempts, and deterministic checks (`snapshot_plan`, `snapshot_failed_attempt`, `snapshot_checkpoint`, `snapshot_injected`, `context_has_checkpoint`, `context_has_failed_attempt`, `paraphrase_pass`, `wrong_fail`).

Reference result (deepseek-flash, current run): **PASSED** — 4/4 with context vs 1/4 without context (delta 0.75); tokens 4351 vs 1136 (283% overhead); mean latency 1426ms vs 1461ms; all deterministic checks true. The without-context hit came from a generic answer about authentication; the with-context group got all 4 concepts right (resumption, rules, implementation, failed attempt/next step).

Approval gate: all deterministic checks true, accuracy with context >= 75%, without context <= 50% and delta >= 25%.

## Real A/B benchmark with OpenCode (`bench/ab-opencode.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/ab-opencode.ts --live [--json] [--mode=baseline|architecture]
```

Compares **four arms** in real OpenCode CLI sessions, with suite tasks (`--tasks=cart,auth`; default all):

- **baseline**: conventional OpenCode (built-in `build` agent, memory plugin disabled);
- **memory**: OpenCode with basic persistent memory (plugin/memd injecting notes/plan/snapshot, `build` agent without orchestration/strategies);
- **architecture**: `software-engineer` agent + memory/plan/snapshot/CAAA, **without validated strategies**;
- **architecture_strategies**: same as above + a `validada` strategy seeded via the real memd API and injected into `Estratégias recomendadas`.

Available tasks:
- `cart`: hidden contract `calculateTotal(items)` (`{ priceCents, qty }` → `{ totalCents, itemCount }`, integer cents);
- `auth`: hidden contract `isExpired(expiresAt, now)` (timestamps in ms; `true` when `now >= expiresAt`).

The arms without strategies receive only generic notes/plan (without the specific contract).

Methodology:
- Two identical temporary projects (fixture `carrinho-centavos`: `src/cart.js` placeholder, `tests/run.js` smoke and `package.json` ESM), each with its own `XDG_CONFIG_HOME`/cache/state; authentication provided by OpenCode is reused and sessions are created with `--archived` on a `--standalone` server.
- `architecture` arm: isolated temporary memd (its own `MEMD_HOME`, random port, auxiliary LLM off), plugin pointing to it via `MEMORIA_CONFIG`; before the session, 4 notes are seeded (contract `calculateTotal(items)` with items `{priceCents, qty}`, return `{totalCents, itemCount}`, integer cents without float, command `node tests/run.js`) and a plan with a checkpoint.
- `baseline` arm: only conventional `opencode run` in the same repository, without memory/plan/snapshot.
- Hidden acceptance criteria (evaluated outside the repository): export of `calculateTotal`, `totalCents` correct for `[{199,2},{50,1}] = 448`, `itemCount = 3`, integer cents in another case, `node tests/run.js` exit 0.
- Metrics read from the OpenCode JSON stream: steps, tools, tokens (input/output/reasoning/cache), reported cost, time, errors; temporary directories are removed and the child memd is shut down at the end.

Reference result (deepseek-flash, current run):

Task `cart` (4 arms, `--tasks=cart`):
- **PASSED** on all measurement and gain gates (`baseline_measured`, `memory_measured`, `architecture_measured`, `architecture_strategies_measured`, `architecture_strategies_acceptance`, `strategies_beat_architecture_without_strategies`, `strategies_not_worse_than_baseline`).
- **Baseline**: score 1.0, 26 steps, 49.7s, 85,325 tokens, $0.019888.
- **Memory (basic memory)**: score 0.5, 6 steps, 9.8s, 9,749 tokens, $0.002236.
- **Architecture (without strategies)**: score 0.4, 13 steps, 37.1s, 23,902 tokens, $0.006342.
- **Architecture + validated strategies**: score **1.0**, 10 steps, 28.0s, 19,625 tokens, $0.004872.
- Gain of strategies over architecture without strategies: **+0.6**; tie with baseline (1.0), with fewer tokens/cost in this sample.

Task `auth` (second scenario validation, `architecture_strategies` arm):
- **PASSED** — score 1.0, 10 steps, 22.4s, 16,923 tokens, $0.003939.

Variability: in previous runs the baseline sometimes got the contract right by inference (1.0), sometimes failed (0.4). One run per task/arm does not prove statistical superiority; what repeats is the validated strategy delivering 1.0 and the architecture without strategies not guaranteeing the contract. Next step: repetitions/seeds and multi-session/interruption scenarios. The architecture also produces auditable artifacts (completed plan, checkpoint, memory) that do not enter the score.

## Validated strategies benchmark (`bench/strategies.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/strategies.ts [--json]
```

Deterministic, without an LLM, on an in-memory database + temporary directories. Measures the experience-based strategies layer:

- automatic cross-project promotion (4 successes + 1 failure across 5 projects → `validada`; bad strategy 1/4/2 projects remains `candidata`);
- per-role isolation (Planner strategy does not appear for Builder, and vice versa);
- recommendation by role/context (`carrinho centavos` → correct strategy; `arquitetura contrato` → Planner);
- requirement of explicit confirmation for `global` creation/validation;
- injection in the addendum of only `validada` strategies, with recording in `retrieval_usage.strategy_ids`;
- automatic outcome attribution in `recordPlanResult` (`strategy_applications`, increment of `harmful`/`helpful`);
- metacognition (`signals.learning.strategies`, `weakCandidates`, `revisar_estrategias` recommendation);
- retirement (`retireStrategy`) removing from active listings;
- synthetic threshold calibration (60 strategies × 8 trials, deterministic PRNG):
  - current rule (`helpful>=2`, `helpful>harmful`, `distinct_projects>=2`): precision 0.967, recall 0.967, F1 0.967;
  - `helpful>=3 && harmful<=1`: precision 1.0, recall 0.433 (more conservative, loses many good ones);
  - `helpful>=2 && sucesso>=0.6`: precision 0.967, recall 0.967.

Reference result: **PASSED** (14/14 gates); addendum tokens in the injection scenario: 207 ≤ 1400.

## Experience gain benchmark (`bench/experience.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/experience.ts [--json]
```

Deterministic, without an LLM. Simulates 3 training projects (strategy validation) and 2 holdout projects with 8 tasks each (3 authentication, 2 database, 3 simple), comparing three arms on isolated databases:

- **sem_estrategias**: no recommendation/application;
- **candidatas**: uses `candidata` strategies (not validated);
- **validadas**: uses only `validada` strategies recommended by role/context.

Each task goes through the real 4-state flow (`recordStrategyRecommendations` → `selectStrategyForStep` → `recordPlanResult` with `appliedStrategyIDs`/manual `doneWhen` → `applyStrategyOutcome`), and there is a "recommended without application" control task to ensure no undue credit.

Reference result:
- **PASSED** (11/11 gates);
- `sem_estrategias`: 3/8 (38%), complex 0/5, simple 3/3;
- `candidatas`: 3/8 (38%), complex 0/5 (a promising but unvalidated candidate does not help);
- `validadas`: **8/8 (100%)**, complex 5/5, simple 3/3;
- success delta: **+0.625** over no strategies and over candidates;
- `no_false_credit`: 0 (recommended without application does not change `strategy_applications`/`harmful`);
- `tracking_four_states`: 8 rows with recommended/selected/applied/verified;
- tokens per strategy: 26 (limit 140).

Note: this is a deterministic decision simulation (the "agent" picks the first eligible recommended strategy); it proves the selection/validation mechanism and the gain in the modeled scenario, not yet a statistical gain in real multi-session projects.


## Attention & Focus Manager benchmark (`bench/attention.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/attention.ts [--json]
```

Deterministic, without an LLM. Simulates 3 scenarios (`audio`, `sync`, `search`) with a stalled complex main task + a quick task that unblocks it, comparing:

- **without AFM**: keeps pushing the main task without recognizing stagnation (4 wasted attempts per scenario);
- **with AFM**: observes candidates, selects focus, detects 2 reassessments without verified progress, suspends with checkpoint/Task Snapshot, solves the quick task (progress via `doneWhen`), resumes the main task preserving attempts and context, detects stale after a new commit, generates a peripheral critical-task signal and respects the exploration budget.

Reference result:
- **PASSED** (10/10 gates);
- without AFM: **0/6** tasks completed · 12 wasted attempts;
- with AFM: **6/6** tasks completed · 0 wasted attempts · 3 checkpoints · 3 resumptions · stale detected · context recovered · 3 peripheral signals · exploration budget respected.

Note: it is a deterministic simulation of the focus policy, not a measurement in real OpenCode sessions; it proves the mechanism's behavior and the reduction of rework in the modeled scenario.


## AFM calibration benchmark (`bench/attention-calibration.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/attention-calibration.ts [--json]
```

Deterministic, without an LLM. Generates real histories in `attention_decisions` using the AFM APIs and evaluates `getAttentionCalibration`:

- **"thrashing" project**: 4 focus switches, only 1 followed by verified progress, and 2 exploration rounds → suggests `hysteresis 12→15`, `weights.switchCost -0.7→-0.84`, `explorationBudget 3→2`;
- **"healthy" project**: 3 switches, all followed by verified progress → no hysteresis/switch-cost suggestion;
- checks suggestion bounds (`hysteresis <= 40`, `switchCost >= -1.5`, `explorationBudget >= 1`) and that nothing is applied automatically (`applied: false` and config unchanged).

Reference result: **PASSED** (11/11 gates). Note: it is a deterministic advisory calibration on simulated history; online application and statistical validation in real sessions are left for the next experiments.


## Attention learning benchmark with synthetic data (`bench/attention-sim.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/attention-sim.ts [--json] [--out=trajectories.jsonl] [--train=80] [--holdout=60] [--epochs=400]
```

Deterministic, without an LLM. Generates synthetic projects with 4–8 tasks, dependency DAGs and the 10 AFM factors; a "true" outcome model different from the default weights produces binary labels for **all viable candidates** in each state (counterfactuals). Trains offline a logistic regression with feature standardization and L2, and compares three policies on the same holdout of 60 projects with common random numbers per task/attempt:

- **deterministic**: AFM default weights;
- **learned**: weights estimated by logistic regression;
- **oracle**: simulator's true weights (upper reference).

Reference result:
- **PASSED** (10/10 gates);
- data: 11,708 counterfactual examples across 4,364 states (2.68 arms/state);
- training: accuracy 0.725; learned weights `unblock=+2.52`, `urgency=+2.25`, `switchCost=-1.78`, `effort=-0.30`;
- mean completion: deterministic 50.6% → **learned 54.7%** (+4.1 p.p.); oracle 54.4%;
- mean utility: −4.915 → **−4.682**; productivity 53.3% → 56.1%; attempts per project tied (12.98, budget limit).

Note: it is a synthetic validation of the counterfactual data pipeline + lightweight model + holdout; it does not prove a gain in real projects nor authorize using the learned policy in production. The next step is shadow mode on real decisions and, only then, validation in real OpenCode sessions.


## Synthetic data generation and neural attention factor

```bash
# generates synthetic projects with a strict cost cap, checkpoint and bias audit
BUN_BE_BUN=1 "$CLI" bench/attention-data-gen.ts --budget-usd=10 --dir=bench/results/attention-synth --concurrency=8
# trains the MLP and evaluates the neural factor inside the AFM score
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts --dir=bench/results/attention-synth --epochs=20 --hidden=24
```

- **`attention-data-gen.ts`**: calls the DeepSeek API (`deepseek-flash`) with `thinking: disabled`, structured JSON, worst-case reservation per call, peak/off-peak rate and cache hit, stops before exceeding the budget, resume via `state.json`/`projects.jsonl`/`calls.jsonl` and `audit.json`.
- **Bias controls**: stratified local manifest (12 domains, 10 stacks, 6 scenarios, 5 topologies, 12 task types, Latin hypercube context); the prompt requires mandatory types per project; dependency topologies are repaired locally; criticality limited to 1 task per project; domain/stack/type are neither features nor causes of the outcome; audit of shares, coverage, duplicates and missing types.
- **`attention-nn.ts`**: trains a small MLP (10 factors → 24 hidden → 1 sigmoid output) with non-linear counterfactual labels, split by project into train/validation/holdout, calibration of the neural factor weight on validation and final evaluation on the holdout; exports `model.json` compatible with `memd/src/core/attention-neural.ts` and `report.json`.
- **AFM integration**: the neural factor adds to the deterministic score with weight `attention.weights.neural` (`score = (Σ w_i f_i + w_neural neuralAttention) * 100`); disabled by default with silent fallback; it does not change permissions, checkpoint, hysteresis, `doneWhen`, attempts or exploration.

Pilot (2 runs of ~US$ 0.05; 28 projects accepted in the final pilot): all bias/coverage gates passed; on the synthetic holdout, deterministic AFM 53.3% → AFM + neural factor (weight 1) **56.7%** completion and utility 2.932 → 3.132.

Full run (additional US$ 9.90 cap; total including pilots ≤ US$ 10): 6,748 projects accepted / 40,458 tasks, 1,697 calls, 10 rejected batches, **US$ 9.8915** spent; 12 domains (max share 8.4%), 10 stacks (10.1%), 12 task types (13.2%), criticality 15.7%, duplicates 9.9%, 14 projects with a missing mandatory type. Holdout of 1,024 projects (train 4,750 / validation 974): deterministic AFM 48.2% → AFM + neural factor (weight 7 calibrated on validation) **49.1%** completion, utility 2.624 → 2.676, productivity 72.2% → 72.8%, capturing 77% of the oracle's gain (49.4%); **19/19 gates**. The completion gate became relative to the oracle (capture ≥50% of the oracle's gain and absolute gain ≥0.5 p.p.), because the oracle ceiling was ~1.1 p.p. Model copied to `~/.memd/models/attention-nn.json` and kept disabled/shadow. Real validation pending.

### Scenario suites (`--suite`)

`attention-data-gen.ts` accepts `--suite=default|complex|adversarial|trajectory|validation` (default `default`, which preserves the previous behavior: 4-8 tasks, 6 scenarios, parse 3-12 tasks per project). Each suite uses its own pool of scenarios/families, `taskCount` range, parse limits and additional prompt instructions; the budget cap (`spent + reserved + worst <= budget`), worst-case reservation, checkpoint/resume and audit remain the same. Use a separate `--dir` per suite (the state records the suite and refuses to mix suites in the same directory).

| Suite | Tasks/project | Scenarios/families | Accepted parse |
| --- | --- | --- | --- |
| `default` | 4-8 | 6 original scenarios | 3-12 |
| `complex` | 30-60 | 12 complex scenarios (prioritization, requirements, outdated evidence, obsolete strategy, short/long-term conflict...) | 24-80 |
| `adversarial` | 12-30 | 10 adversarial scenarios (misleading urgency, inverted dependency, false-positive test, ambiguous scope, silent regression, contradictory signal...) | 9-40 |
| `trajectory` | 16-40 | 7 trajectory scenarios (branching, mid-course change, resumption after failure, cost/quality tradeoff, chained replanning...) | 12-60 |
| `validation` | 12-28 | 6 independent families with prefix `validacao_*` (legacy maintenance, critical migration, production incident, regulated product, distributed team, legacy without tests) | 9-40 |

New controls: `--max-calls=N` (0 = no limit; stops launching new batches when `state.calls + in flight >= N`, counting errors in `state.calls`), optional `--max-projects=N` (stops launching batches when `acceptedProjects >= N`; may overshoot by up to one batch/concurrency) and `--dry-run` (prints the manifest and prompt for batch 0, worst-case budget and summary, without reading the key or calling the API).

```bash
# local inspection without spending: manifest/prompt and worst case of the first batch
BUN_BE_BUN=1 "$CLI" bench/attention-data-gen.ts --suite=complex --dry-run
# controlled pilot of one suite (e.g., 2 calls, strict cap)
BUN_BE_BUN=1 "$CLI" bench/attention-data-gen.ts --suite=complex --budget-usd=1 --max-calls=2 --dir=bench/results/attention-complex
# later training/evaluation with the same neural pipeline
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts --dir=bench/results/attention-complex --epochs=20 --hidden=24
```

The `suite` fields were added to `state.json`, `audit.json` and to each project in `projects.jsonl` (extra field, compatible with `attention-nn.ts`).

### Combining suites (`--dirs`) and external evaluation (`--eval-only`)

```bash
# training combining several suites; projectID gets the prefix "<label>__" to avoid collisions
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts \
  --dirs=complex:bench/results/attention-synth-complex,adversarial:bench/results/attention-synth-adversarial,trajectory:bench/results/attention-synth-trajectory \
  --out=bench/results/attention-combined-v2/model.json --epochs=20 --hidden=24

# external evaluation on the validation holdout: deterministic + myopic oracle + neural models compared
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts --eval-only \
  --eval-dir=bench/results/attention-synth-validation \
  --models=original=$HOME/.memd/models/attention-nn.json,new=bench/results/attention-combined-v2/model.json \
  --seeds=3 --out-report=bench/results/attention-eval.json
```

- `--dirs=label1:path1,label2:path2`: loads `projects.jsonl` from several directories and prefixes `projectID` with `<label>__`. Without `--dirs`, `--dir` keeps the previous behavior.
- `--eval-only`: does not train or write a model; evaluates only on `--eval-dir` (e.g., `attention-synth-validation`, an independent holdout). Policies always include `det` (deterministic AFM) and `oracle` (myopic `trueProbability` score). `--models=label=path,...` adds neural models (`score = AFM + recommendedWeight * neuralAttention`). `--seeds=N` (default 3) varies the outcome RNG salt for per-seed mean/std; `--out-report` default is `<eval-dir>/report-eval.json`.
- The report includes dataset audit, topological diversity, difficulty (deterministic vs myopic oracle), ambiguity (top1-top2 margin of the deterministic score), future consequence (myopic `trueProbability` vs deterministic; oracle is not exhaustive search) and leakage/independence (10 AFM factors, cosine of default weights vs `TRUE_WEIGHTS`, non-linear terms of the simulator), plus deltas vs deterministic and vs `neural:original` (when labeled `original`).


## Multi-session continuity experiment (`bench/continuity.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/continuity.ts [--json]
```

Deterministic, without an LLM. Session 1 records decision `priceCents/qty → totalCents/itemCount`, plan, checkpoint and Task Snapshot; a commit during the interruption makes the snapshot stale; session 2 compares without continuity vs with stable injection + Project Snapshot + resumption via Task Snapshot.

Reference result: **PASSED** (11/11 gates) — with continuity: 100% acceptance, contract/checkpoint/next action recovered, stale detected, 619 tokens; without continuity: 40% acceptance and 207 tokens. Limitation: deterministic simulation of the protocol; live testing in OpenCode is still pending.


## Live multi-session continuity pilot (`bench/continuity-opencode.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/continuity-opencode.ts --live --max-cost-usd=0.30
```

Two real new OpenCode sessions (`deepseek/deepseek-flash`) in the same scenario: previous session interrupted with a contract note, plan/checkpoint and stale Task Snapshot. The `without_continuity` arm uses `build` without memd; the `with_continuity` arm uses `software-engineer` + seeded memd.

Reference result (US$ 0.30 cap): **PASSED 11/11 gates** — both acceptance 1.0 (ceiling effect); with continuity: 15 steps, 26,894 tokens, US$ 0.006431, 33.9 s; without continuity: 21 steps, 68,401 tokens, US$ 0.015552, 42.1 s. Deltas: −41,507 tokens (−60.7%), −6 steps, −US$ 0.009121, −8.2 s. Recorded pilot cost: US$ 0.021983. Limitation: the contract was solved by both arms; the demonstrated gain is in efficiency/resumption, not quality.


## Expanded continuity suite (`bench/continuity-suite.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/continuity-suite.ts [--json]
```

3 scenarios (`cart`, `ledger`, `discount_change`) × 2 repetitions × 2 deterministic arms. Includes a longer contract, rejection of invalid inputs, requirement change during the interruption and a stale Task Snapshot.

Reference result: **PASSED 10/10 gates** — with continuity 1.0 in all scenarios; without continuity 0.4 / 0.33 / 0.38; mean delta +0.63; max context 650 tokens; consistent repetitions.

Live validation with the neural factor active in the temporary memd (`CONT_NEURAL=on`) was also performed: acceptance 1.0, 14 steps, 29,217 tokens, US$ 0.007323 (reference without neural: 15 steps, 26,894 tokens, US$ 0.006431) — no quality gain in the simple task, integration confirmed.


## P2-06 A–E protocol (`bench/p2-06-opencode.ts`)

```bash
# dry-run: prints the design (groups A–E, tasks, repetitions, Latin order, model, budget)
BUN_BE_BUN=1 "$CLI" bench/p2-06-opencode.ts --json
BUN_BE_BUN=1 "$CLI" bench/p2-06-opencode.ts --groups=A,C --tasks=cart --repetitions=2 --json

# live (only after freezing docs/PROTOCOLO-P2-06.md; default free zero-cost)
P206_MODEL=opencode/deepseek-v4.1-flash-free BUN_BE_BUN=1 "$CLI" bench/p2-06-opencode.ts --live --json \
  --out-report=bench/results/p2-06-live.json
# paid model requires an explicit cap (--max-cost-usd>0); aborts before a run if spent + reserve > cap
```

Full pre-registration in `docs/PROTOCOLO-P2-06.md`. The harness keeps the `software-engineer` agent, plugin/memd and deterministic attention in all groups; it measures continuity (B−A), validated strategies (C−B), global neural factor (D−C) and per-project RL (E−D) on 5 tasks (`cart`, `ledger`, `discount`, `uncommitted`, `resume`), with hidden evaluation outside the workspace and a report of total/partial approval, incorrect conclusions, tokens, time, cost per approved task and paired deltas with mean/std. Without `--live` there is no network/CLI/API.

## Combined dataset, per-project RL and final live comparisons

- **Additional US$ 1.70 dataset:** 1,220 accepted projects, 306 calls, 1 rejected batch, US$ 1.6949, 428 s (`bench/results/attention-synth-rl/`).
- **Combined training:** 7,968 projects (6,748 + 1,220), 5,608 train / 1,166 validation / 1,194 holdout, 90,000 examples, MLP 10→24→1, 20 epochs; **19/19 gates**:
  - deterministic AFM 48.2% → neural factor (weight 7) **49.1%**; utility 2.618 → 2.672; productivity 72.2% → 72.7%; captures 75.2% of the oracle's gain; Brier ~1.5e-5;
  - audit: 12 domains (max share 8.4%), 10 stacks (10.1%), 12 task types (13.2%), criticality 15.7%, duplicates 10.1%, missing 0.24%;
  - model saved to `bench/results/attention-synth-combined/model.json` and deployed to `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`); live config active (`shadow:false`, weight 7) + online per-project RL (`attention_rl_state`, lr 0.05, maxAbsWeight 0.5, maxAdjustment 0.25).
- **Live `cart` continuity with the free OpenCode model** (`opencode/deepseek-v4.1-flash-free`, `CONT_NEURAL=on`): without continuity 1.0 / 17 steps / 64,212 tokens / $0 / 97.6 s; with continuity 1.0 / 10 steps / 30,067 tokens / $0 / 80.5 s (−53.2% tokens, −7 steps, −17.1 s; the cost gate does not apply because both are free). Report: `bench/results/continuity-opencode-free-cart.json`.
- **Live `ledger` continuity with deepseek-flash + neural factor active:** without continuity acceptance 0.33 (9 steps, 15,916 tokens, $0.004340, 21.3 s); with continuity acceptance **1.0** (12 steps, 26,403 tokens, $0.006683, 38.8 s) — quality gain +0.67, but the efficiency-reduction gates failed because the with-memory arm did more work. Report: `bench/results/continuity-opencode-ledger-neural.json`.
- **Note:** the neural model is active in local production, but real evidence is still limited; use `attention.neural.enabled=false` or `shadow:true` as rollback and monitor `attention_decisions`/`attention_rl_state`.
