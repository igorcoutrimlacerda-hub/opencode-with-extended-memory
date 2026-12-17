# Attention & Focus Manager (AFM)

> **Language:** [English](ATENCAO.md) | [Português](../ATENCAO.md)

Deterministic `memd` module (`memd/src/core/attention.ts`) that decides **what deserves attention now**, protects the focus in execution and preserves suspended tasks. Subordinate to permissions and canonical identity: attention/focus only change priority, never authorizations.

## 7-state machine
`OBSERVE → SELECT → FOCUS → REASSESS → SUSPEND/RESUME → EXPLORE`, with an auditable trail in `attention_decisions` (from/to, reason, score, switch cost, progress Δ).

The formal specification (transition table, guards, effects, errors and decision policy) is in [`ATENCAO-FSM.md`](./ATENCAO-FSM.md), with deterministic test cases in `memd/test/attention-fsm.test.ts`.

## Candidates
- Derived from `plan_steps` of the active plan + open `tasks` (single source of truth; nothing duplicated).
- Configurable window (`attention.candidateWindow`, default 6); the rest remain available in the queue.
- Deterministic score, explainable by factors: importance, urgency, impact, unblock (plan dependencies), effort, verified progress, confidence (recommended strategy), wait, switch cost and learning (`attention.weights`).
- **Progress is only verified by evidence**: `doneWhen` criteria via `verifyStepAcceptance` (file/test/commit/tool evidence); never self-declared percentages.

## Focus, hysteresis and switch cost
- One main task per `project_id/session_id/agent`.
- Focus switching requires an advantage greater than the hysteresis (`attention.hysteresis`, default 12) or `force: true`/critical incident.
- Every switch or suspension requires a **mandatory checkpoint** (`checkpoint_obrigatorio`) and records a Task Snapshot of the previous work with reason “focus switch”.
- Suspending/resuming **does not** change `plan_step_attempts`, `plan_runs` or the 3/5 attempt limit counters.

## Task Snapshot
`task_snapshots` stores a snapshot per suspended work item: progress/verified criteria, files, findings, hypotheses, attempts, next action, pause reason, resume conditions, source commit and hash. It is derived/structured (not a parallel source of truth). On resume, if the current commit has changed since suspension, `resume` returns `stale: true`.

## Reassessment and exploration
- `reassess` compares the current verified progress with the last recorded one; `attention.reassessWithoutProgress` (default 2) consecutive evaluations without progress lead to `REASSESS` (decision `reconsider`).
- Even when there is verified progress, `reassess` compares the active focus with the best alternative: if the alternative beats the active one by a margin >= `hysteresis` (or is critical), it returns `switchSuggested` and state `REASSESS` (decision `reconsider`), preventing a productive task from staying in focus indefinitely in the face of a much better one; switching still requires a checkpoint.
- `explore` increments a limited budget (`attention.explorationBudget`, default 3); exceeding it returns `orcamento_exploracao_excedido`. `SELECT` of a new focus resets the exploration counter.
- `maxSuspendedPerAgent` (default 3) limits simultaneous suspended tasks; `quickTasksBeforeReassess` (default 2) signals `needsReassess` after consecutive quick tasks.

## API, tool and injection
- `GET /v1/focus/state?projectID=&sessionID=&agent=`
- `GET /v1/focus/candidates?projectID=&sessionID=&agent=`
- `GET /v1/focus/snapshots?projectID=&status=&workID=`
- `GET /v1/focus/decisions?projectID=&limit=`
- `GET /v1/focus/signals?projectID=&status=&kind=&limit=`
- `GET /v1/focus/calibration?projectID=&minSamples=`
- `POST /v1/focus/{observe,select,reassess,suspend,resume,explore}` (write with `x-memd-capability`, primary Software Engineer only).
- `POST /v1/focus/scan` runs the deterministic peripheral attention scan; `POST /v1/focus/signals/ack` acknowledges by `id`, `kind` or `all`.
- `memory_focus` tool: read actions `state`, `candidates`, `snapshots`, `signals`, `calibration`; write actions `observe/select/reassess/suspend/resume/explore/scan/ack` (by Software Engineer).
- Compact injection in the dynamic addendum: `Attention and focus` with state, active focus, progress, counters and top 3 candidates (only when there is attention state for the session).

## Configuration
```json
{
  "attention": {
    "enabled": true,
    "candidateWindow": 6,
    "maxSuspendedPerAgent": 3,
    "reassessWithoutProgress": 2,
    "quickTasksBeforeReassess": 2,
    "hysteresis": 12,
    "agingPerCycle": 2,
    "explorationBudget": 3,
    "peripheralErrorThreshold": 3,
    "peripheralWindowMinutes": 15,
    "neural": {
      "enabled": false,
      "modelPath": "~/.memd/models/attention-nn.json",
      "shadow": true,
      "rl": {
        "enabled": false, "learningRate": 0.05,
        "maxAbsWeight": 0.5, "maxAdjustment": 0.25
      }
    },
    "weights": {
      "importance": 1.0, "urgency": 0.8, "impact": 0.7, "unblock": 0.8,
      "effort": -0.4, "progress": 0.6, "confidence": 0.6, "wait": 0.5,
      "switchCost": -0.7, "learning": 0.4, "neural": 0.0
    }
  }
}
```

## Peripheral attention (`memd` events)
`scanAttentionSignals` runs deterministically, without an LLM, on every worker tick and on demand via `POST /v1/focus/scan`. It monitors:

- stalled active work (`REASSESS` or `reassess_without_progress >= threshold`) → `stalled` signal (`warn`);
- active step `bloqueada` or `plan_run` in `blocked` → `blocked_work` (`high`);
- critical/urgent open task outside the current focus → `critical_task` (`high`);
- recent tool errors above `peripheralErrorThreshold` within `peripheralWindowMinutes` → `tool_errors` (`warn`);
- suspended snapshot whose source commit has changed → `stale_snapshot` (`info`);
- blocked `plan_run` without active state → `plan_blocked` (`high`).

Signals are stored in `attention_signals` with deduplication by `(project, session, agent, kind, work)`, message/severity update and automatic resolution (`resolvido`) when the condition disappears. `ack` marks them as `reconhecido`. Pending signals enter the compact injection (`Attention and focus`) and the Project Snapshot (`focus.signals`), driving the Software Engineer on the next turn without expensive polling in the model.

## Integration with Project Snapshot and metacognition
- The Project Snapshot gained the versioned `focus` section (`attention_states`, suspended Task Snapshots, pending signals and decision count), rendered in Markdown (`## Focus and attention`) and in the compact snapshot (`Focus:` / `Signals:`). Focus routes update the snapshot immediately after mutations.
- Metacognition (`GET /v1/metacognition`, `memory_metacognition`) now exposes `signals.attention` (states, decisions by action, switches, suspensions, stale resumes, average progress, pending signals) and deterministic recommendations: `revisar_sinais_atencao`, `troca_de_foco_excessiva`, `revisar_snapshot_stale` and `tarefas_suspensas_abertas`.

## Deterministic calibration from history
`getAttentionCalibration` (`GET /v1/focus/calibration`, action `calibration` of `memory_focus`) analyzes `attention_decisions` in order per session/agent and evaluates whether each `switch`/`resume` was followed by verified progress (`progress_delta >= 0.05` in a subsequent `reassess`) before the next focus change. Returns:

- metrics: focus samples, successes/failures, switch and resume success rate, stale resumes, average switch cost, progress events and exploration count;
- limited, explainable suggestions (`hysteresis`, `weights.switchCost`, `maxSuspendedPerAgent`, `explorationBudget`) when there is a minimum sample (`minSamples`, default 2) and a low progress rate;
- `advice` to revalidate stale snapshots and `suggestedPatch` with the proposed values;
- always `applied: false`: calibration is **advisory** and never changes the configuration automatically.

Metacognition includes `signals.attention.calibration` (metrics, suggestions and `applied`) and recommends `calibrar_atencao` when there are suggested adjustments.

## Learning with synthetic projects
`bench/attention-sim.ts` generates synthetic projects with a task DAG and the same observable factors as the AFM, simulates outcomes through a “true” model distinct from the default weights and produces **counterfactual labels for all viable candidates in each state** (not only for the chosen action). It then trains offline a lightweight logistic regression (no external dependencies) and compares the learned policy with the deterministic score on a holdout of synthetic projects with disjoint seeds.

Reference results (80 training projects, 60 holdout, 400 epochs):
- 11,708 counterfactual examples in 4,364 states (2.68 arms/state);
- training accuracy 0.725;
- learned weights recover the simulator's direction (`unblock` +2.52, `switchCost` −1.78, `urgency` +2.25);
- conclusion: deterministic **50.6%** vs learned **54.7%** (+4.1 p.p.); average utility −4.915 vs −4.682; productivity 53.3% vs 56.1%; oracle 54.4% (the learned policy approaches/beats the oracle due to sampling noise);
- **PASSED** 10/10 gates.

Important note: it is a **synthetic** experiment to validate the counterfactual data pipeline, lightweight training and holdout evaluation. The simulator is an approximation of the AFM; the gains do not replace validation in real OpenCode sessions. The `--out=trajectories.jsonl` option exports the generated trajectories for inspection/external training.

## Neural attention factor
Dedicated document (model architecture, formula, per-project RL, dynamic prompt pipeline, P2-06 governance, configuration and audit): [`ATENCAO-NEURAL.md`](./ATENCAO-NEURAL.md).

The neural factor is an **additional factor weighted in the AFM decision**, not a replacement for the deterministic policy:

```text
score = (Σ w_i * fator_i + w_neural * neuralAttention(fatores)) * 100
```

- `neuralAttention(fatores)` is produced by a small MLP (`memd/src/core/attention-neural.ts`) from the 10 observable AFM factors, with output in [0,1].
- `attention.weights.neural` sets the factor's weight in the decision; `attention.neural.enabled` and `attention.neural.modelPath` enable/load the model.
- `attention.neural.shadow` (default `true`) computes and exposes `factors.neural` for audit/observation **without changing the score**; for the factor to influence the decision, `shadow: false` and a weight `> 0` are required.
- The default remains **disabled** (`enabled: false`, weight `0`) with silent fallback (`neuralAttention = 0`) if the model is missing or invalid.
- Hysteresis, switch cost, checkpoint, attempt limits, `doneWhen`, permissions and exploration budget remain deterministic and outside the network's control.

### Online RL per project
In addition to the global model trained offline, each project can keep a **residual online neural adapter** (`attention_rl_state`, `memd/src/core/attention-rl.ts`):
- initializes at zero and does not change the global model;
- on each verified outcome in `reassess` (progress `progressDelta >= 0.05` or reconsideration for stagnation), it updates linear weights over the 10 factors with `advantage = reward - baseline EMA` (bounded residual policy, L2 decay and `maxAbsWeight`/`maxAdjustment` clamps);
- the effective neural factor is `clamp(neuralGlobal + prediçãoRL, 0, 1)`;
- configuration `attention.neural.rl { enabled, learningRate, maxAbsWeight, maxAdjustment }`; disabled by default in the code, can be enabled per project in the `memd` config;
- the adapter is isolated by `project_id` and auditable via `attention_rl_state`.
This implements a conservative form of reinforcement learning/contextual bandit per project, without touching the global model or permissions.

**Current live state:** the combined model is deployed at `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`) and active with `enabled:true`, `shadow:false`, `weights.neural:7`; per-project RL is also active (`enabled:true`, `learningRate:0.05`, `maxAbsWeight:0.5`, `maxAdjustment:0.25`). The code keeps the default off/shadow for new installations.

### Synthetic data generation and training
- `bench/attention-data-gen.ts` generates projects via the DeepSeek API with a **hard cost ceiling** (`--budget-usd`), worst-case reserve per call, peak/off-peak and cache-hit accounting, checkpoint/resume (`state.json`, `projects.jsonl`, `calls.jsonl`) and audit (`audit.json`).
- Local stratified sampling controls bias: domain, stack, scenario, topology, context and mandatory task types; dependency topologies are repaired to match the drawn topology (avoiding a concentrated single chain); criticality is limited to 1 task per project; domain/stack/type do not enter as features or as a cause of the outcome.
- `bench/attention-nn.ts` reads the projects, splits train/validation/holdout by project, simulates counterfactual labels with a nonlinear model, trains the MLP (standardization + Adam + L2), calibrates the neural factor weight on validation and measures on holdout; it also audits coverage and domain/stack/type shares, duplicates and criticality.
- Commands: `bun bench/attention-data-gen.ts --budget-usd=... --dir=...`, `bun bench/attention-nn.ts --dir=...`.
- Pilot (2 × ~US$ 0.05, 28 projects accepted in the final pilot): 18 bias/coverage gates passing in the design; deterministic AFM 53.3% → AFM + neural factor (weight 1) 56.7% completion on synthetic holdout, utility 2.932 → 3.132.
- Main run (6,748 projects; US$ 9.8915 + pilots ~US$ 0.094; 1,697 calls; 10 rejected batches).
- Additional US$ 1.70 run: 1,220 accepted projects, 306 calls, 1 rejected batch, US$ 1.6949, 428 s (`bench/results/attention-synth-rl/`). Combined dataset: **7,968 projects**, split 5,608 train / 1,166 validation / **1,194 holdout**, 90,000 examples, MLP 10→24→1; deterministic AFM 48.2% → AFM + neural factor (weight 7) **49.1%** completion, utility 2.618 → 2.672, productivity 72.1% → 72.7%, capturing **75.2%** of the oracle's gain (49.4%); holdout Brier ~1.5e-5; 19/19 gates; 12 domains (8.4%), 10 stacks (10.1%), 12 types (13.2%), criticality 15.7%, duplicates 10.1%, missing 0.24%.
- Combined model deployed at `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`), **active in the live configuration** (`enabled:true`, `shadow:false`, `weights.neural:7`) and verified in `/v1/focus/candidates` (`neural` 0.306/0.273/0.273; scores 372.68/336.69/336.10). The code default remains disabled/shadow; real validation is still insufficient and rollback is by configuration (`enabled:false` or `shadow:true`).

## Verification
- Deterministic tests in `memd/test/attention.test.ts` (7 tests): candidates/hysteresis/checkpoint/Task Snapshot/stale/exploration, progress via `doneWhen` + injection, peripheral attention (dedup, ack, automatic resolution, snapshot and metacognition), advisory calibration without changing config, neural factor with weight/shadow/fallback and per-project RL (learning, isolation, limits and shutdown). Total suite: **54 pass, 0 fail, 727 assertions**; plugin **10 pass, 0 fail, 44 assertions**.
- `bench/attention.ts` benchmark (3 scenarios: audio, synchronization, search):
  - without AFM: **0/6** tasks completed and 12 wasted attempts;
  - with AFM: **6/6** completed, 0 wasted attempts, 3 checkpoints, 3 resumes, stale detection and context resolution, 3 peripheral signals, exploration budget respected;
  - **PASSED** 10/10 gates.
- `bench/attention-calibration.ts` benchmark:
  - “thrashing” project (4 switches, 1 productive, 2 explorations): suggestions `hysteresis 12→15`, `weights.switchCost -0.7→-0.84`, `explorationBudget 3→2`;
  - “healthy” project (3 switches, 3 productive): no hysteresis suggestion;
  - **PASSED** 11/11 gates, with config unchanged (`applied: false`).

## Limitations and next steps
- Peripheral attention is advisory: it generates signals and injection, it does not automatically interrupt Builder execution (interruption remains the Software Engineer's decision via `memory_focus`).
- Calibration produces limited advisory suggestions from `attention_decisions`; automatic/online application of adjustments and validation in real sessions are still left for future experiments.
- The neural model is active in the local live configuration, but evidence of gain in real projects is still insufficient. The almost perfect Brier (~1.5e-5) reflects that training learned the synthetic simulator; weight 7 was chosen at the edge of the validation grid and may dominate small differences. Monitor `attention_decisions`, `attention_rl_state` and use rollback (`enabled:false` or `shadow:true`) if there are bad decisions; online RL can also suffer drift and must be monitored.
- The AFM benchmark is a deterministic simulation of decisions (it does not yet measure real OpenCode sessions with/without AFM).
- Because it is opt-in (`attention.enabled`), the AFM does not contaminate existing A/B/C/D experiments.
