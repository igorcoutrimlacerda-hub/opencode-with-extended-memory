# AFM — Formal State Machine Specification

> **Language:** [English](ATENCAO-FSM.md) | [Português](../ATENCAO-FSM.md)

Reference specification of the Attention & Focus Manager state machine
(`memd/src/core/attention.ts`). Describes the **current** behavior of the code:
transitions, guards, effects and errors, plus the decision policy that takes
place outside the FSM.

## 1. Scope and invariants

- The FSM controls only **attention/focus**; it does not change permissions, identity,
  `agent_roles`, capabilities or configuration (`config`).
- There is **one machine per `(project_id, session_id, agent)`** in
  `attention_states` (composite primary key), created on demand in the initial
  state `OBSERVE`.
- There is at most **one active focus** (`active_work_id`) per key; `suspend`
  clears it (`NULL`) and `select`/`resume` set it.
- The focus state is **separate** from the task/step state (`tasks`,
  `plan_steps`, `task_snapshots`). Switches and suspensions do not change
  `plan_step_attempts`, `plan_runs` or attempt counters.
- Every effective transition is auditable in `attention_decisions`
  (`from_state`, `to_state`, `action`, `reason`, `score`, `switch_cost`,
  `progress_delta`, `meta_json`).
- Progress is only verified by evidence (`doneWhen` via
  `verifyStepAcceptance`); never by self-declaration.
- Focus switch and suspension require a non-empty **checkpoint**
  (`checkpoint_obrigatorio`) and generate a **Task Snapshot** (`task_snapshots`) of the
  previous work with status `suspenso`.

Declared states: `OBSERVE | SELECT | FOCUS | REASSESS | SUSPEND | RESUME |
EXPLORE`. `OBSERVE` is the initial one. In the current code, `SELECT` and `RESUME` are not
persisted as the current state: they are conceptual actions/steps; `select`
persists `FOCUS` and `resume` persists `FOCUS`.

## 2. Transition table

Legend: "any" = the code does not restrict the current state for that action.
Every action that effects a transition updates `updated_at` and `last_decision_at` and
writes a row to `attention_decisions`.

| Current state | Action | Target state | Guard / condition | Effects | Errors |
|---|---|---|---|---|---|
| any (including `OBSERVE`) | `observe` | `OBSERVE` | none | writes `state=OBSERVE`; decision `action=observe` (`from_state` → `OBSERVE`); does **not** clear `active_work_id` or counters | — |
| any | `select` | `FOCUS` | candidates exist; `workID` (optional) present in the window; if there is an active focus and `chosen != active`, switches only if `force=true` **or** `chosen.critical` **or** `chosen.score >= active.score + hysteresis`; switching requires a non-empty `checkpoint` | if switching: Task Snapshot of the old work `status=suspenso`, `pauseReason="troca de foco"`, updates `plans.checkpoint`; writes `state=FOCUS`, `active_work_id=chosen`, `active_progress=chosen.factors.progress`, `exploration_count=0`, `reassess_without_progress=0`, `quick_tasks_streak`; decision `select` (no switch) or `switch` (with switch); signals `needsReassess` if `quick_tasks_streak >= quickTasksBeforeReassess` | `nenhum_candidato`; `trabalho_inexistente_ou_fora_da_janela`; `checkpoint_obrigatorio` |
| any (includes `SUSPEND`) | `reassess` | `FOCUS` or `REASSESS` | only in `FOCUS`; `active_work_id` not null | compares `active` and the best alternative among candidates; `progressDelta = active.factors.progress - active_progress`; increments `reassess_without_progress` if `progressDelta < 0.05` (resets on `>= 0.05`); `reconsider`+`REASSESS` if counter `>= reassessWithoutProgress` **or** if an alternative beats the focus by `>= hysteresis` (`scoreGap >= hysteresis`) or is critical (`bestAlternative.critical`); otherwise `continue`+`FOCUS`; updates `state`, `active_progress`, counter, `last_progress_at`; decision `continue` or `reconsider` | `estado_invalido_para_reavaliar` (outside `FOCUS`); `nenhum_trabalho_ativo` |
| any | `suspend` | `SUSPEND` | `workID` given or existing `active_work_id`; non-empty `checkpoint`; `suspenso` snapshots of **other** `workID` `< maxSuspendedPerAgent` | updates `plans.checkpoint` (if `plan_step`); upserts Task Snapshot `status=suspenso`; `state=SUSPEND`, `active_work_id=NULL`; decision `suspend` (`from_work_id`=suspended work) | `nenhum_trabalho_ativo`; `checkpoint_obrigatorio`; `limite_tarefas_suspensas` |
| any | `resume` | `FOCUS` | a snapshot with `status=suspenso` exists (filtered by `workID` if given); does not require state `SUSPEND` | marks the snapshot as `retomado`; `state=FOCUS`, `active_work_id=snapshot.workID`, `active_progress` derived from `progress.progressScore ?? 0`, `reassess_without_progress=0`; decision `resume`; `stale=true` if `snapshot.sourceCommit` and the current commit exist and differ; otherwise `stale=false` | `nenhuma_tarefa_suspensa` |
| any | `explore` | `EXPLORE` | `exploration_count < max(1, explorationBudget)` | `state=EXPLORE`, `exploration_count++`; decision `explore` (`meta` with count and budget); does not change `active_work_id` | `orcamento_exploracao_excedido` |

### Forbidden transitions / errors

- `reassess` outside `FOCUS` is forbidden (`estado_invalido_para_reavaliar`).
- `select` with a focus switch and no checkpoint is forbidden (`checkpoint_obrigatorio`).
- `suspend` without a checkpoint (`checkpoint_obrigatorio`), without active work
  (`nenhum_trabalho_ativo`) or above the suspended limit
  (`limite_tarefas_suspensas`) is rejected.
- `explore` above the budget is rejected (`orcamento_exploracao_excedido`).
- `resume` without a suspended snapshot is rejected (`nenhuma_tarefa_suspensa`).
- On guard errors, `attention_states` does not change and no decision is written.
  Implementation exception: in `suspend`, `plans.checkpoint` is updated
  before the `maxSuspendedPerAgent` check.

## 3. Decision policy outside the FSM

### Eligibility and window (`listAttentionCandidates`)
- Most recent active plan (`plans.status = 'ativo'`, ordered by
  `updated_at DESC`, limit 1) and its `plan_steps` with
  `status != 'concluida'` and `status != 'suspensa'`.
- Open tasks (`tasks.state = 'aberta'`, up to 50) when
  `includeTasks !== false`.
- Sorted by descending `score`; deterministic tie-break by
  `workID.localeCompare` (lexicographic order).
- Window: `candidateWindow` clamped to `[1, 20]`, default 6.

### Deterministic score
Factors normalized to `[0,1]`: `importance`, `urgency`, `impact`, `unblock`,
`effort`, `progress`, `confidence`, `wait`, `switchCost`, `learning`.
`score = round((Σ w_i * fator_i) * 100, 2)` with weights `attention.weights`
(defaults: importance 1.0, urgency 0.8, impact 0.7, unblock 0.8, effort −0.4,
progress 0.6, confidence 0.6, wait 0.5, switchCost −0.7, learning 0.4,
neural 0.0).
- Step `progress`: `doneWhen > 0` → criteria approved by
  `verifyStepAcceptance` / total; no `doneWhen` → 0.2 if `status=fazendo`,
  otherwise 0; regular tasks → 0.
- `critical` = critical/urgent/blocks/data loss text in the
  title/description **or** `status === "bloqueada"`.

### Hysteresis, override and exploration
- Hysteresis (`attention.hysteresis`, default 12): with an active focus, a
  different candidate only takes over if `score >= active.score + hysteresis`, or
  `force: true`, or it is critical. `force` and critical ignore the hysteresis, but
  switching still requires a checkpoint.
- Exploration limited by `attention.explorationBudget` (default 3, minimum 1);
  `select` resets `exploration_count`.
- Suspended limit per agent: `attention.maxSuspendedPerAgent` (default 3).
- Reassessment for stagnation: `attention.reassessWithoutProgress` (default 2).
- Consecutive quick tasks: `attention.quickTasksBeforeReassess` (default 2)
  only signals `needsReassess`; it does not change the transition.

### Neural factor (optional)
- The neural factor (`factors.neural`) only enters the score when
  `attention.neural.shadow === false` and `weights.neural != 0`
  (`effectiveNeuralWeight`). In shadow mode (default) it is computed and audited,
  but the score/order do not change.
- Missing/invalid model → silent fallback `neural = 0`.
- Residual RL per project (`attention.neural.rl.enabled`) adds a prediction
  bounded to the neural factor and updates on `reassess`.
- The neural factor **never** changes transitions, guards, checkpoints,
  permissions, identity or configuration.

## 4. Events and audit

Each effective transition writes to `attention_decisions`:
`from_state`, `to_state`, `action`, `reason`, `from_work_id`, `to_work_id`,
`score`, `switch_cost`, `progress_delta`, `meta_json`, `created_at`.
Possible FSM actions: `observe`, `select`, `switch`, `continue`,
`reconsider`, `suspend`, `resume`, `explore`.

Standardized error codes returned with `{ ok: false, error }`:
`nenhum_candidato`, `trabalho_inexistente_ou_fora_da_janela`,
`checkpoint_obrigatorio`, `nenhum_trabalho_ativo`, `limite_tarefas_suspensas`,
`estado_invalido_para_reavaliar`, `nenhuma_tarefa_suspensa`,
`orcamento_exploracao_excedido`.

## 5. Limits and observations

- `observe` can be applied from any state and does not clear `active_work_id`.
- `select` is allowed from `SUSPEND`; since `suspend` clears
  `active_work_id`, there is no switch/snapshot in that case. Selecting a suspended
  work item should go through `resume` (policy, without a block in the code).
- `reassess` requires state `FOCUS`; in `REASSESS`/`SUSPEND`/`OBSERVE`/`EXPLORE`
  it returns `estado_invalido_para_reavaliar`.
- `resume` returns `stale: true` when the project commit has changed since
  suspension (comparison of `snapshot.sourceCommit` vs the current commit).
- `explore` does not require an active focus; it only respects the budget.
- `SELECT` and `RESUME` exist in the state type, but are not persisted as the
  current state.
- `suspend` updates `plans.checkpoint` before checking the suspended limit;
  on a limit failure, the plan checkpoint may already have been written.

## 6. Tests

- Transition and invariant specification covered by
  `memd/test/attention-fsm.test.ts` (deterministic, no LLM/network): `observe`
  from any state, `select` errors, switch/hysteresis/checkpoint/snapshot,
  `suspend` and limit, `reassess` (outside FOCUS, stagnation, verified
  progress, alternative above hysteresis), `resume` (`stale` and absence of
  snapshot), `explore` budget and permission/audit invariants.
- Broad AFM behavior (candidates, injection, peripheral signals,
  calibration, neural factor and RL) in `memd/test/attention.test.ts`.
