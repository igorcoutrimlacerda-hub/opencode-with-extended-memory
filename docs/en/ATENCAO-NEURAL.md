# Attention and focus neural network (AFM neural factor)

> **Language:** [English](ATENCAO-NEURAL.md) | [Português](../ATENCAO-NEURAL.md)

Reference document on the **neural factor** of `memd`'s Attention & Focus Manager (AFM): model contract, decision formula, per-project residual RL, how the factor reaches (or does not reach) dynamic prompts, promotion governance, and limits. This document describes the **current code** and explicitly separates what is implemented from what is proposal/future.

## 1. Summary and current status

The deterministic AFM (`memd/src/core/attention.ts`) decides **what deserves attention now** from candidates derived from the active plan and open tasks, with an explainable score composed of 10 observable factors. The neural factor is merely **one additional factor with a configurable weight** in that score — it does not replace the deterministic policy, the FSM, hysteresis, checkpoints, permissions, or canonical identity.

```text
score = (Σ w_i * fator_i + w_neural * neuralAttention(fatores)) * 100
```

Two operating modes are important:

| Mode | What it does | Effect on score/ranking |
| --- | --- | --- |
| **Shadow** (`attention.neural.shadow: true`, code default) | Loads the model, computes `neuralAttention`, and exposes `factors.neural` for auditing/observation | **None**: `effectiveNeuralWeight = 0`; the score and candidate order do not change |
| **Active** (`shadow: false` and `weights.neural != 0`) | The neural factor multiplied by `weights.neural` enters the score formula | May change score, ranking, injected top 3, and the result of `select`/`reassess` comparisons (deterministic guards still apply) |

**Informative live state for this documentation** (not read/changed by this document):

- `attention.neural.enabled = true`;
- `attention.neural.shadow = true`;
- `attention.neural.rl.enabled = false`;
- `attention.weights.neural = 7`;
- model at `~/.memd/models/attention-nn.json` (backup `~/.memd/models/attention-nn-v1.json`).

Practical consequence: **today the neural factor is computed and audited in shadow, but it does not influence the score, the ranking, or the dynamic prompt**. Per-project RL is off and adds no correction. The trained model **must not be treated as proof of real gain** without passing the gates of protocol P2-06 (`docs/PROTOCOLO-P2-06.md`), since current evidence is mostly synthetic.

> Documentation divergence note: historical sections of `docs/ATENCAO.md` and `docs/ADR.md` describe a previous deployment with `shadow: false` and active RL. The live state considered here is the one above (`shadow: true`, `rl.enabled: false`); the code keeps the default off/shadow for new installations.

## 2. Model architecture and contract

File: `memd/src/core/attention-neural.ts`.

### 2.1 JSON file version 1

The model is a small JSON file with a contract validated at load time (`validateModel`):

```json
{
  "version": 1,
  "features": ["importance", "urgency", "impact", "unblock", "effort", "progress", "confidence", "wait", "switchCost", "learning"],
  "mean": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "std": [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  "hiddenActivation": "relu",
  "outputActivation": "sigmoid",
  "layers": [
    { "weights": [[/* 10 inputs x 24 neurons */]], "bias": [/* 24 */] },
    { "weights": [[/* 24 inputs x 1 output */]], "bias": [/* 1 */] }
  ],
  "metadata": {},
  "recommendedWeight": 7
}
```

Implemented validation rules:

| Field | Rule |
| --- | --- |
| `version` | must be `1` |
| `features` | non-empty list of strings; defines the input order |
| `mean` / `std` | arrays of finite numbers with the same length as `features`; `std = 0` is replaced with `1` |
| `layers` | at least 1 layer; each row of `weights` and each `bias` must be finite numbers |
| `hiddenActivation` | `"relu"` if declared; any other value falls back to `"tanh"` |
| `outputActivation` | always `"sigmoid"` at runtime |
| `metadata` | optional, object |
| `recommendedWeight` | optional, finite number |

Paths:

- code default: `join(home, "models/attention-nn.json")` (expands `~`);
- informative live path: `~/.memd/models/attention-nn.json`;
- backup: `~/.memd/models/attention-nn-v1.json`.

Loading uses a cache keyed by `(path, mtimeMs, size)` and silently returns `undefined` on any failure (missing file, invalid JSON, invalid contract, or read error).

### 2.2 Features and normalization

The 10 features are exactly the AFM's observable factors (normalized to `[0,1]` by the attention code):

| Feature | Default weight (`attention.weights`) | Short source in AFM |
| --- | --- | --- |
| `importance` | `1.0` | textual/status criticality (`fazendo`) |
| `urgency` | `0.8` | textual criticality and `bloqueada` status |
| `impact` | `0.7` | unblocking and existence of files |
| `unblock` | `0.8` | dependents in the plan / 3 |
| `effort` | `-0.4` | files and work type |
| `progress` | `0.6` | verified `doneWhen` criteria (`verifyStepAcceptance`) or `fazendo` |
| `confidence` | `0.6` | recommended strategy |
| `wait` | `0.5` | waiting time in hours / 24 |
| `switchCost` | `-0.7` | switch cost when there is a different active focus |
| `learning` | `0.4` | confidence complement and presence of `doneWhen` |

Each input is standardized with `(raw - mean[i]) / std[i]`; a missing or non-finite value in `factors` becomes `0` before standardization.

### 2.3 MLP 10→24→1 and output

- The deployed model uses a lightweight MLP **10 → 24 → 1** (hidden layer with `relu` or `tanh` activation, `sigmoid` output layer). The code is generic over `layers[]`, but the current format/training uses this topology.
- At the output, the sum is clamped to `[-40, 40]` before the sigmoid for stability; the result is clamped to `[0,1]` and rounded to 6 decimal places.
- `neuralAttention(fatores)` returns a number in `[0,1]`.
- If the model is missing/invalid or an exception occurs, the fallback is silent: `factors.neural = 0`. If `enabled: false`, the computation is not even executed.
- The neural factor is only computed when `attention.neural.enabled` is true **and** (`weights.neural != 0` **or** `shadow != false`). In shadow mode, even with weight `0`, it may be computed for auditing.

## 3. Decision formula and deterministic boundaries

Computation in `candidateScore` (`memd/src/core/attention.ts`):

```text
score = round((
  importance*w_importance + urgency*w_urgency + impact*w_impact +
  unblock*w_unblock + effort*w_effort + progress*w_progress +
  confidence*w_confidence + wait*w_wait + switchCost*w_switchCost +
  learning*w_learning + neural * effectiveNeuralWeight
) * 100, 2)
```

| Situation | `effectiveNeuralWeight` | Effect |
| --- | --- | --- |
| `shadow: true` (default/live) | `0` | `factors.neural` is audited, but the score does not change |
| `shadow: false` | `attention.weights.neural` | Neural factor enters the score (e.g. weight `7` → up to 700 points of maximum contribution) |
| `enabled: false` or invalid model | `weights.neural` (but `neural = 0`) | No contribution; silent fallback |

The neural factor is **one** of 11 terms (10 AFM factors + neural). What remains **outside** the network's control:

| Deterministic element | Role |
| --- | --- |
| Hysteresis (`attention.hysteresis`, default 12) | prevents changing focus without sufficient advantage; the network may change the input score of comparisons, but not the rule/margin |
| Switch cost (`switchCost` and weight) | penalizes switching |
| Mandatory checkpoint | `select` with a switch and `suspend` without a checkpoint return `checkpoint_obrigatorio` |
| Attempt limits (`plan_step_attempts`/`plan_runs`) | not changed by focus/attention |
| `doneWhen` / verified progress | progress only exists through evidence (`verifyStepAcceptance`), never by self-declaration |
| Permissions and canonical identity | AFM only prioritizes; never authorizes |
| Exploration budget (`attention.explorationBudget`) | bounded deterministic counter |
| FSM and guards (`docs/ATENCAO-FSM.md`) | states/errors/transitions do not depend on the network |

The neural factor **never** decides a state, transition, checkpoint, permission, or configuration. When active, it only shifts scores; the FSM applies the same guards over those scores.

## 4. Per-project RL (online linear residual adapter)

File: `memd/src/core/attention-rl.ts`; state in `attention_rl_state` (primary key `project_id`).

- **Linear residual policy**, initialized to zero: `RL_prediction = clamp(bias + Σ w_i * factor_i, -maxAdjustment, maxAdjustment)`.
- **Per-project isolation**: each `project_id` has its own record (`weights_json`, `bias`, `baseline`, `updates`, `updated_at`); it never changes the global model or another project.
- **Effective neural factor**: `neural = clamp(neuralGlobal + RL_prediction, 0, 1)` in `candidateScore` when `attention.neural.rl.enabled` is true (even in shadow, the combined value appears in `factors.neural`, but the score only changes if `shadow: false`).
- **Update** (`updateAttentionRL`) only in `reassessAttention`, when `rl.enabled` is true and there is an active focus:
  - `progressDelta >= 0.05` (progress verified by evidence) → `reward = min(1, progressDelta)`;
  - `reconsider` decision (without sufficient progress or alternative above hysteresis/critical) → `reward = -0.05`;
  - otherwise, `reward = 0` and **there is no update**.
- **Reward bounded** to `[-1, 1]`; **advantage** = `reward - baseline`; **EMA baseline** with rate `0.1`.
- **Gradient**: for each feature, `feature = factor - 0.5`; `w_i = clamp(w_i * 0.999 + learningRate * advantage * feature, ±maxAbsWeight)`. Bias follows `bias = clamp(bias + learningRate * advantage * 0.1, ±maxAdjustment)`.
- **Code defaults**: `enabled: false`, `learningRate: 0.05`, `maxAbsWeight: 0.5`, `maxAdjustment: 0.25`.
- **Live state**: `rl.enabled = false`; therefore there is no prediction and no update.

Risks and why it is frozen:

- sparse/noisy reward partially derived from the policy itself (selection bias);
- few samples per project may cause weight/baseline **drift**;
- the `reconsider` reward is a weak, heuristic signal (`-0.05`);
- the global model is also frozen per project — there is no synchronization across projects;
- real evidence of gain is insufficient and protocol P2-06 places RL as group **E**, only after group **D** (global network) and with state isolated per run; therefore it is off by default and in live. Rollback is immediate via config (`rl.enabled: false`).

## 5. How this guides the dynamic prompt (exact pipeline)

Flow:

```text
inject()
  ├─ stable block (stable memory separate; frozen hash)
  └─ buildDynamicBlock()
        ├─ budget: min(injection.dynamicTokens, rag.maxContextTokens) when RAG is on
        ├─ reserve the active plan essential block (P1-05 / renderPlanInjection)
        ├─ optional sections, including "Atenção e foco"
        │     ├─ attention_states (project_id, session_id, agent)
        │     ├─ pending attention_signals (up to 5 read; up to 3 injected)
        │     └─ listAttentionCandidates(...) top 3: [score] title (reason)
        ├─ active plan essential block is appended in full
        └─ map, RAG results, checklists, episodic, temporal, code, doc, graph, etc.
```

Details faithful to the code (`memd/src/core/inject.ts`, `memd/src/core/attention.ts`, `memd/src/core/plans.ts`):

1. **Budget without blind truncation**: `capTokens = min(injection.dynamicTokens, rag.maxContextTokens || injection.dynamicTokens)` when `rag.enabled !== false`; otherwise it uses `injection.dynamicTokens`. `maxChars = capTokens * 4`.
2. **Active plan preserved under budget (P1-05)**: `renderActivePlanSection` uses `renderPlanInjection` with `desiredPlanChars = max(200, (injection.planTokens ?? 180) * 4)` and reserves that cost before optional sections (`ceiling = maxChars - planCost`). The plan preserves title/status, goal, current step, acceptance, criteria/`doneWhen`, checkpoint, and next step; plan pointers and map are optional and truncated first. If even the essentials do not fit, the longest values are shortened with `…`.
3. **`Atenção e foco` section**: only assembled if `config.attention.enabled !== false` and there is relevant attention state (`active_work_id` filled or `state != "OBSERVE"`) **or** there are pending signals for the session/agent.
   - state line: `estado=... · foco=step:plan:step|task:id|(nenhum) · progresso=NN% · exploração=N · sem-progresso=N`;
   - top 3 candidates: `- [score] title (reason)`;
   - up to 3 pending signals: `- sinal [severidade] kind: mensagem`;
   - each line only enters if it fits the remaining budget; if the first line does not fit, the whole section is omitted (no blind cut in the middle of a sentence).
4. **`listAttentionCandidates`** (deterministic base):
   - takes the most recent active plan (`plans.status = 'ativo'`, `ORDER BY updated_at DESC LIMIT 1`);
   - includes `plan_steps` whose status is neither `concluida` nor `suspensa` (order `position, created_at`);
   - includes open tasks (`tasks.state = 'aberta'`, up to 50) by default;
   - computes deterministic factors and score; then applies the neural factor (if enabled) and RL (if enabled);
   - sorts by `score` desc with `workID.localeCompare` tie-break; returns a `candidateWindow` (default 6, limited to `[1, 20]`).
5. **What the agent consumes**: the section injected into the prompt and/or `memory_focus` (`state`, `candidates`, `snapshots`, `signals`, `calibration`) and the `GET /v1/focus/candidates` etc. routes. The **FSM** (`docs/ATENCAO-FSM.md`) decides transitions (`OBSERVE/SELECT/FOCUS/REASSESS/SUSPEND/RESUME/EXPLORE`) with guards; the network never decides state/permission. When active, the network only changes the proposed ranking/score — the agent/FSM still applies hysteresis, checkpoint, budget, etc.
6. **Exposure and telemetry**: the dynamic block records `noteIDs`/`checklistIDs`/`strategyIDs` only for items actually included (`onInclude`), and `retrieval_usage` records exposure separately from declared use (P1-05). The attention section does not add note IDs; lines cut by budget are not exposed nor audited as injected. `factors.neural` appears in the `/v1/focus/candidates` JSON and in `attention_decisions.meta_json` of `select`/`switch` decisions; the compact injected lines show only state, titles, scores, and reasons.
7. **Practical order in the prompt**: stable memory sits in a separate block; the dynamic addendum carries the `Atenção e foco` section (when there is state/signal) before the active plan essential block; the active focus guides the next step and the Software Engineer can record decisions/transitions via `memory_focus` (e.g. `select`, `reassess`, `suspend`).

**Illustrative** example of an injected snippet (fictitious values, code format):

```markdown
## Atenção e foco
estado=FOCUS · foco=step:plan_abc:step_123 · progresso=50% · exploração=0 · sem-progresso=0
- [372.68] Implementar validação (desbloqueia 2 item(ns); crítico/urgente)
- [336.69] Cobrir testes (progresso verificado 50%)
- [336.1] Atualizar documentação (prioridade padrão)
- sinal [high] blocked_work: etapa ativa bloqueada
```

In shadow mode, these scores are those of the deterministic AFM (`neural` is only auditable in the JSON). With `shadow: false` and `weights.neural: 7`, the same computation may reorder the three candidates according to the neural factor.

## 6. Learning and promotion flow (governance)

```text
synthetic/verified data
        │  (explicit generation, with cost cap; never automatic)
        ▼
offline candidate training (does not overwrite the live model)
        │
        ▼
evaluation on the same holdout (protocol P2-06 A–E)
        │
        ▼
shadow (enabled:true, shadow:true) — observe/audit without influencing score
        │
        ▼
promotion only if the gain repeats without worsening critical criteria
        │
        ▼
rollback via config: shadow:true or enabled:false (and rl.enabled:false)
```

Implemented/operational rules:

- **Data generation** (`bench/attention-data-gen.ts`) requires explicit invocation with `--budget-usd` and a hard cap; there is no automatic spending of balance/budget.
- **Offline training** (`bench/attention-nn.ts`) produces a candidate with standardization + Adam + L2 and calibrates `recommendedWeight` on validation; it does not change the live model.
- **Evaluation** follows `docs/PROTOCOLO-P2-06.md`: groups A (empty), B (continuity), C (strategies), D (global network, `shadow:false`, `rl.enabled:false`), E (D + RL). The harness is dry-run by default; `--live` only with explicit authorization and budget.
- **Proposed advancement criteria (freeze before the trial)**: do not worsen total approval or critical criteria; minimum gain of +10 p.p. in approval, or −20% in average total tokens, or −20% in cost per approved task; consistency of paired deltas (dispersion crossing zero = inconclusive); no material increase in incorrect conclusions; within budget.
- **Promotion**: only after a consistent P2-06 result (real validation), never on synthetic gain alone. Shadow is the observation stage before `shadow:false`.
- **Rollback** always via configuration: `shadow: true` goes back to auditing only; `enabled: false` turns off computation; `weights.neural: 0` zeroes the contribution; `rl.enabled: false` turns off the local adapter.

Limitations of the results obtained so far (must be recorded, not promised as real gain) — extended discussion in [`docs/PAPER-DADOS-SINTETICOS-AGI.md`](PAPER-DADOS-SINTETICOS-AGI.md):

| Evidence | Result | Limitation |
| --- | --- | --- |
| Synthetic pilot (28 accepted projects) | 53.3% → 56.7% completion on the synthetic holdout, weight 1 | Simulator, few samples |
| Combined dataset (7,968 projects; 90,000 examples; split 5,608/1,166/1,194) | Deterministic AFM **48.2%** → AFM + neural factor (weight 7) **49.1%** completion; utility 2.618 → 2.672; productivity 72.1% → 72.7%; 75.2% of oracle gain; 19/19 gates | **Synthetic** holdout; Brier ~1.5e-5 indicates the model learned the simulator, not necessarily real projects |
| Complex-data attempt (494 projects, 14,808 tasks, ~US$ 1.688) | `new-only` and `old+new` trainings **did not beat** the original neural model on the validation holdout | No promotion; evidence that more complex synthetic data does not guarantee improvement |
| Exploratory live continuity tests | `cart`: no quality gain (ceiling effect); `ledger`: +0.67 acceptance with more tokens/time | Single sample, mixes continuity + neural factor; efficiency gates failed; does not prove network causality |

## 7. Reference configuration and useful commands

Reference JSON example (real fields from `memd/src/config.ts`):

```json
{
  "attention": {
    "enabled": true,
    "candidateWindow": 6,
    "hysteresis": 12,
    "explorationBudget": 3,
    "maxSuspendedPerAgent": 3,
    "reassessWithoutProgress": 2,
    "neural": {
      "enabled": true,
      "modelPath": "~/.memd/models/attention-nn.json",
      "shadow": true,
      "rl": {
        "enabled": false,
        "learningRate": 0.05,
        "maxAbsWeight": 0.5,
        "maxAdjustment": 0.25
      }
    },
    "weights": {
      "importance": 1.0,
      "urgency": 0.8,
      "impact": 0.7,
      "unblock": 0.8,
      "effort": -0.4,
      "progress": 0.6,
      "confidence": 0.6,
      "wait": 0.5,
      "switchCost": -0.7,
      "learning": 0.4,
      "neural": 7
    }
  }
}
```

| Field | Code default | Informative live state | Meaning |
| --- | --- | --- | --- |
| `attention.neural.enabled` | `false` | `true` | enables loading/computing the model |
| `attention.neural.modelPath` | `~/.memd/models/attention-nn.json` | same path | model JSON file (backup `attention-nn-v1.json`) |
| `attention.neural.shadow` | `true` | `true` | computes/audits without changing the score when `true` |
| `attention.neural.rl.enabled` | `false` | `false` | enables the per-project residual adapter |
| `attention.neural.rl.learningRate` | `0.05` | `0.05` | RL gradient step |
| `attention.neural.rl.maxAbsWeight` | `0.5` | `0.5` | absolute limit of each linear weight |
| `attention.neural.rl.maxAdjustment` | `0.25` | `0.25` | limit of the residual correction and bias |
| `attention.weights.neural` | `0.0` | `7` | neural factor weight in the score (only effective outside shadow) |

Inspection commands (names confirmed in `memd/src/http.ts`, `plugin/src/tools.ts`, and `docs/ATENCAO.md`):

```bash
# read-only — adjust base/port and parameters to your environment
curl "$MEMD_URL/v1/focus/state?projectID=...&sessionID=...&agent=software-engineer"
curl "$MEMD_URL/v1/focus/candidates?projectID=...&sessionID=...&agent=software-engineer"
curl "$MEMD_URL/v1/focus/decisions?projectID=...&limit=50"
curl "$MEMD_URL/v1/focus/signals?projectID=...&status=pendente"
curl "$MEMD_URL/v1/focus/calibration?projectID=...&minSamples=2"
curl "$MEMD_URL/v1/focus/snapshots?projectID=...&status=suspenso"
```

Via the `memory_focus` tool:

- read: `state`, `candidates`, `snapshots`, `signals`, `calibration`;
- write (Software Engineer; capability/role per memd): `observe`, `select`, `reassess`, `suspend`, `resume`, `explore`, `scan`, `ack`;
- `scan` runs the deterministic scan of peripheral signals (`POST /v1/focus/scan`); `ack` acknowledges signals (`POST /v1/focus/signals/ack`).

Rollback (manual edit of memd config; not automated by any endpoint):

```json
{
  "attention": {
    "neural": {
      "shadow": true,
      "rl": { "enabled": false }
    },
    "weights": { "neural": 0 }
  }
}
```

To turn it off completely, also use `attention.neural.enabled: false`. The model on disk is not deleted by config rollback; the `attention-nn-v1.json` backup remains available for authorized manual restoration.

Audit note: **there is no dedicated HTTP route** to read `attention_rl_state`; inspection is via the memd SQLite table or via `getAttentionRLState` in code/tests. Do not invent endpoints for this.

## 8. Audit and observability

| Source | Content | Use |
| --- | --- | --- |
| `attention_decisions` | `from_state`, `to_state`, `from_work_id`, `to_work_id`, `action`, `reason`, `score`, `switch_cost`, `progress_delta`, `meta_json`, `created_at` | FSM trail; `meta_json` of `select`/`switch` stores `factors` (including `neural`); `reassess` stores `withoutProgress`, `scoreGap`, `switchSuggested` |
| `attention_rl_state` | `project_id`, `weights_json`, `bias`, `baseline`, `updates`, `updated_at` | audit of the per-project RL adapter (no dedicated route) |
| `Atenção e foco` section | state, active focus, progress, exploration, without-progress, top 3 candidates, up to 3 signals | proof of what was exposed to the agent in the turn; subject to budget |
| `retrieval_usage` / `DynamicBlock` | `noteIDs`, `checklistIDs`, `strategyIDs` actually included (`onInclude`) | exposure telemetry separate from demonstrated use (P1-05); the attention section itself does not generate note IDs |
| `attention_signals` | `kind` (`stalled`, `blocked_work`, `critical_task`, `tool_errors`, `stale_snapshot`, `plan_blocked`), `severity`, `status`, `message` | pending peripheral signals enter the prompt and the snapshot; dedup/automatic resolution |
| `GET /v1/focus/candidates` | `score`, `reason`, `factors` (including `neural`) per candidate | check in shadow whether `neural` is being computed and whether the score remains deterministic; outside shadow, compare ranking flips |
| `/v1/focus/calibration` / `memory_focus calibration` | metrics and suggestions | **advisory**, always `applied: false`; never changes config automatically; suggests only `hysteresis`, `weights.switchCost`, `maxSuspendedPerAgent`, `explorationBudget` |
| metacognition | `signals.attention` (states, decisions, signals, `calibration`) | deterministic recommendations (e.g. `revisar_sinais_atencao`, `troca_de_foco_excessiva`, `revisar_snapshot_stale`, `calibrar_atencao`) |

What to monitor:

- **Focus quality/regression**: `attention_decisions` with many switches/resumptions without `progress_delta >= 0.05`, increased `switch_cost`, excessive `reconsider`, or `stale` snapshots.
- **Excessive neural factor weight**: with `shadow:false` and weight 7, check whether `neural` dominates small score differences; compare top 3 before/after and track `progress_delta`.
- **Involuntary fallback**: `factors.neural = 0` on all candidates with `enabled:true` indicates a missing/invalid model — audit the file path and JSON, without confusing it with shadow.
- **RL drift** (when enabled): high `updates` with `baseline`/`weights_json` growing against the progress signal, or correction saturating `maxAdjustment`; compare isolated projects.
- **Peripheral signals**: pending `blocked_work`, `plan_blocked`, `critical_task`, `stalled`, `stale_snapshot` without `ack`/resolution.
- **Calibration**: repeated suggestions are hints for human config review; `applied:false` confirms nothing was changed.

When to roll back: any worsening of approval/quality, focus thrashing, incorrect conclusions, unvalidated `stale`, suspected neural factor dominance, RL drift, or unexpected loading failure. Minimal action: `shadow: true` (back to observing) or `enabled: false` (turn off); for the adapter, `rl.enabled: false`.

## 9. Limits and non-goals

- **It is not consciousness nor intention**: it is a numeric factor in a deterministic score.
- **It does not change the main model**: the attention MLP does not modify LLM weights nor the strategies/notes policy.
- **It does not replace deterministic rules**: hysteresis, switch cost, checkpoint, `doneWhen`, attempts, permissions, canonical identity, and exploration budget remain in the AFM/FSM.
- **It must not be enabled by default**: code defaults are `enabled:false`, `shadow:true`, `weights.neural:0`, RL off; the live state is a configuration choice and can be reverted.
- **Dynamic prompts are assembled by budget**: the network does not decide what fits in the prompt; the `Atenção e foco` section is assembled by `buildDynamicBlock` from state/signals and truncated by budget, preserving the essential plan.
- **Focus is prioritization/continuity, not permission**: no neural output grants capability, changes agent role, or authorizes action.
- **Unproven gain**: synthetic results (including the 19/19 gates and the low Brier) validate the pipeline, not production. Full activation requires real validation through P2-06 and monitoring; RL remains frozen until it has its own evidence.

## 10. Internal references

Documents:

- [`ATENCAO.md`](./ATENCAO.md) — AFM overview, API, configuration, peripheral attention, and calibration.
- [`ATENCAO-FSM.md`](./ATENCAO-FSM.md) — formal specification of the state machine and deterministic policy.
- [`PROTOCOLO-P2-06.md`](./PROTOCOLO-P2-06.md) — groups A–E, metrics, advancement gates, and budget.
- [`METACOGNICAO.md`](./METACOGNICAO.md) — aggregated signals and recommendations (includes `signals.attention`).
- [`CONTINUIDADE.md`](./CONTINUIDADE.md) — live continuity tests (some with the neural factor active in a temporary memd).
- [`ADR.md`](./ADR.md) — ADRs 27 (neural factor), 29 (per-project RL), 30+ (complex data/attempt), P1-05 (budget/exposure).

Code:

- `memd/src/core/attention.ts` — `candidateScore`, `listAttentionCandidates`, FSM, peripheral signals, calibration.
- `memd/src/core/attention-neural.ts` — v1 contract, validation, cache, `loadAttentionNeuralModel`, `predictNeuralAttention`.
- `memd/src/core/attention-rl.ts` — `predictAttentionRL`, `updateAttentionRL`, `getAttentionRLState`.
- `memd/src/core/inject.ts` — `buildDynamicBlock`, budget, `Atenção e foco` section.
- `memd/src/core/plans.ts` — `renderPlanInjection` (plan essentials).
- `memd/src/config.ts` — defaults for `attention.neural` and `attention.weights`.
- `memd/src/http.ts` — `GET/POST /v1/focus/*` routes.
- `plugin/src/tools.ts` — `memory_focus` tool.

Tests and benchmarks:

- `memd/test/attention.test.ts` — candidates/hysteresis/checkpoint/snapshot/exploration, injection, peripheral attention, calibration without changing config, neural factor (weight/shadow/fallback), and per-project RL (learning, isolation, limits, and disabling).
- `memd/test/attention-fsm.test.ts` — FSM transitions, guards, and invariants.
- `memd/test/context-budget-exposure.test.ts` — context budget, plan essentials, and IDs/telemetry of effective exposure (P1-05).
- `bench/attention-data-gen.ts`, `bench/attention-nn.ts` — synthetic generation with cost cap and offline training/evaluation.
- `bench/p2-06-opencode.ts` — P2-06 protocol harness (dry-run by default).
- `bench/attention.ts`, `bench/attention-calibration.ts`, `bench/continuity-opencode.ts` — benchmarks and live continuity tests.
