# Experience-validated engineering strategies

> **Language:** [English](ESTRATEGIAS.md) | [Português](../ESTRATEGIAS.md)

Learning layer that turns accumulated experiences into strategy recommendations with cross-project evidence — without changing canonical identity, permissions, or model weights.

## Data model

- **`agent_strategies`**: `id`, `project_id` (origin), `role` (`software-engineer|planner|builder` or empty/general), `scope` (`projeto|agente|global`), `title`, `description`, `context_tags` (JSON), `source_note_ids` (JSON), `status` (`candidata|validada|aposentada`), counters `helpful`/`harmful`/`neutral`, `distinct_projects`, `confidence`, `last_used_at`, timestamps.
- **`strategy_applications`**: one row per application/outcome (`strategy_id`, `project_id`, `plan_id`, `step_id`, `attempt_id`, `outcome`, `evidence`, `created_at`), used to count distinct projects and avoid overestimating repetitions within the same project.
- **`strategy_tracking`**: funnel per `(strategy_id, project_id, step_id)` with `recommended_at`, `selected_at`, `applied_at`, `verified_at`, `outcome`, `evidence`, and `session_id`.

## Rules

- A strategy starts as `candidata`.
- `applyStrategyOutcome`: `completed` → `helpful++`; `failed` → `harmful++`; `blocked` → `neutral++`.
- `confidence = (helpful - harmful) / total * evidência`, with evidence weight growing up to 5 results and a penalty when `distinct_projects < 2`.
- A **non-global** candidate is automatically promoted to `validada` when: `helpful >= 2`, `helpful > harmful`, and `distinct_projects >= 2`.
- A `global` strategy requires `confirm: true` for creation and for explicit validation (`validateStrategy`).
- `retireStrategy` marks it `aposentada` and removes it from recommendations/active list; history in `strategy_applications` and ledger remains.
- No operation changes notes, permissions, or canonical prompt.

## Use in decisions

- **Recommendation** (`recommendStrategies`): considers only `validada` strategies visible to the project (current `project_id` or `scope in ('agente','global')`), compatible with the role (`role`), and scores by confidence + `context_tags` overlap with the query + success rate.
- **Injection**: short section `Estratégias recomendadas` in the dynamic addendum (budget `agents.strategiesTokens`, default 140), with title, description, and evidence (`X/Y sucessos em N projeto(s)`). Injected IDs are stored in `retrieval_usage.strategy_ids`.
- **Credit funnel (4 states)**: recommended (enters addendum/`retrieval_usage.strategy_ids` + `strategy_tracking.recommended_at`) → selected (`select`, `selected_at`) → applied (Software Engineer declares `appliedStrategyIDs` in `record_result`, `applied_at`) → verified (only after the result is accepted; `verified_at`). **Only a strategy actually applied receives credit**; recommendation, injection, or selection without a declaration in `appliedStrategyIDs` never receive credit. `memory_outcomes.strategy_ids` preserves traceability and idempotent resend with the same key does not duplicate credit.
- **Metacognition**: `signals.learning.strategies` exposes `total`, `validated`, `candidates`, `topValidated`, and `weakCandidates` (>=2 failures and failures >= successes); generates recommendation `revisar_estrategias` (warn).

## API and tool

- `GET /v1/strategies?projectID=&role=&status=&query=&limit=` → `{ strategies, recommended }`.
- `POST /v1/strategies` (write protected by capability) — creates candidate.
- `POST /v1/strategies/select` — selects strategy for the step (`selected_at`); the Planner indicates the strategy in the report and the Software Engineer persists the choice.
- `POST /v1/strategies/apply` — records application outcome.
- `POST /v1/strategies/validate` — validates explicitly (`confirm` required for global).
- `POST /v1/strategies/retire` — retires strategy.
- `GET /v1/strategies/tracking?projectID=&stepID=&strategyID=` — audits the 4-state funnel per step/strategy.
- Return contract: `memory_plan`/`POST /v1/plans/result` accept `appliedStrategyIDs` (list of strategies effectively used in the attempt) in addition to `idempotencyKey`/`resultID`; only those IDs receive credit on the result.
- OpenCode tool **`memory_strategy`** (`list`, `recommend`, `create`, `select`, `apply`, `validate`, `retire`); `list`/`recommend` are read; `create`/`select`/`apply`/`validate`/`retire` are mutations and require Software Engineer/capability (Planner/Builder do not persist selection).

## Limitations and caution

- Correlation between injected strategy and outcome does not prove causality; therefore confidence is bounded, requires distinct projects, and review recommendations do not alter knowledge automatically.
- The context/recommendation baseline still needs a multi-project benchmark and more evidence to calibrate thresholds (2 successes/2 projects is conservative to start).
- Strategies with `scope=projeto` are restricted to the origin project; `agente`/`global` are cross-project by role/general, exactly like specializations.

## Verification

- `memd/test/strategies.test.ts`: creation/global validation with confirmation, promotion across 2 projects, per-role visibility, tag-based recommendation, injection + `retrieval_usage.strategy_ids`, explicit credit via `appliedStrategyIDs` in `recordPlanResult`, signal/recommendation in metacognition, and retirement.
- `memd/test/strategy-funnel.test.ts`: deterministic funnel with A (selected/applied) and B (recommended only) — only A receives credit and `strategy_applications`; B remains without credit/applied tracking; identical resend with the same `idempotencyKey` does not duplicate counters, applications, `memory_outcomes`, or tracking.

## Benchmark (`bench/strategies.ts`)

`bun bench:strategies` deterministically validates: automatic promotion by multi-project evidence, non-validation of bad strategy, Planner strategy validation, recommendation precision by role/context, isolation between roles, global confirmation, injection only of validated strategies, recording in `retrieval_usage.strategy_ids`, credit only via `appliedStrategyIDs` in `recordPlanResult` (with `recommended_only_no_credit`), metacognition (`weakCandidates`/`revisar_estrategias`), retirement, and synthetic threshold calibration.

Reference result: **PASSOU** (15/15, including `recommended_only_no_credit` and 4-state tracking); current rule with precision 0.967 and recall 0.967 (60 strategies × 8 synthetic trials); the more conservative rule (`helpful>=3 && harmful<=1`) raises precision to 1.0 but reduces recall to 0.433 — keeping the current rule as an initial balance.

## Current evidence (and what remains to be proven)

Results available today:

- **`bench/strategies.ts`**: 15/15 gates; synthetic calibration (60 strategies × 8 trials) with precision/recall 0.967 for the current rule; cross-project promotion, role isolation, injection, and attribution working in the controlled scenario.
- **`bench/ab-opencode.ts --live`** (real 4-arm pilot, `cart` task, deepseek-flash, current run):
  - conventional baseline: score **1.0** in 26 steps, 49.7s, 85,325 tokens, and $0.019888;
  - basic memory (plugin/memd, `build` agent): score **0.5** in 6 steps, 9.8s, 9,749 tokens, and $0.002236;
  - architecture without strategies: score **0.4** in 13 steps, 37.1s, 23,902 tokens, and $0.006342;
  - architecture + validated strategy: score **1.0** in 10 steps, 28.0s, 19,625 tokens, and $0.004872.
  - Gain of **+0.6** over the architecture without strategies; score tie with baseline, with fewer tokens/cost in this sample.
  - `auth` task in the validated-strategy arm: score **1.0** in 10 steps, 22.4s, 16,923 tokens, and $0.003939.
  - In earlier runs the baseline sometimes got the contract right by inference and sometimes failed (variability); this is still not statistical superiority nor does it cover multi-session/interruption.
- **`bench/project-agent.ts --live`** (context vs no context): 4/4 vs 1/4 on resumption/rules/implementation questions.

Main gap: there is still no **multi-project/multi-task** benchmark measuring whether an agent receiving validated strategies makes better decisions than an agent without strategies. The current A/B pilot compares the full architecture vs conventional OpenCode on a single task where the contract was still inferable by the baseline.

### 4-state attribution (implemented)

Today tracking is explicit in `strategy_tracking` (`recommended_at`, `selected_at`, `applied_at`, `verified_at`, `outcome`):

1. **Recommended**: recorded when the strategy enters the addendum (`retrieval_usage.strategy_ids` + `strategy_tracking.recommended_at`).
2. **Selected**: agent/Planner declares the strategy for the step via `memory_strategy action=select` or `POST /v1/strategies/select` (`selected_at`).
3. **Applied**: Software Engineer declares `appliedStrategyIDs` in `record_result` (`memory_plan` tool/`POST /v1/plans/result`), corresponding to strategies effectively used in the attempt (`applied_at`).
4. **Verified**: only those applied strategies receive the outcome after the result is accepted (`doneWhen` criteria/independent evidence) and are recorded in `strategy_applications` + `memory_outcomes.strategy_ids` (`verified_at`).

**Recommendation alone never receives credit.** The `bench/strategies.ts` benchmark now has the `recommended_only_no_credit` gate and verifies the four timestamps; `GET /v1/strategies/tracking` audits the funnel per step/strategy.

## Experience gain benchmark (`bench/experience.ts`)

`bun bench:experience` creates 3 training projects + 2 holdout projects and 8 tasks (5 complex requiring strategy + 3 simple) in isolated databases per arm:
- **sem_estrategias**: 3/8 (38%), complex 0/5;
- **candidatas**: 3/8 (38%), complex 0/5 (promising but unvalidated candidate is not enough);
- **validadas**: **8/8 (100%)**, complex 5/5;
- delta +0.625 over both baselines; `no_false_credit=0`; 4-state tracking present in 8 tasks; strategy consumes ~26 tokens per task (limit 140).

The recommendation scoring was also adjusted: context (`match_score`, weight 0.45) tied in importance with confidence (0.45), and when any strategy matches the query, strategies with no tag match are no longer recommended merely for having high confidence from another domain.

Limitation: deterministic choice simulation (agent picks the first eligible recommendation), not a real multi-session OpenCode project; next step is a real A/B/C (conventional vs architecture without strategies vs architecture with validated strategies) across multiple tasks/repetitions.
