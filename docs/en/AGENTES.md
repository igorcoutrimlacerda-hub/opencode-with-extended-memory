# Agents — Software Engineer, Planner and Builder

> **Language:** [English](AGENTES.md) | [Português](../AGENTES.md)

Orchestration architecture on top of OpenCode 2.5.x (V2 agent format):

```text
Software Engineer (primary / orchestrator)
├── planner (subagent, read-only)
└── builder (subagent, implementation and tests)
```

## Files and installation

The agents live in the repository under `agents/`:

- `agents/software-engineer.md` — main agent (`software-engineer`);
- `agents/planner.md` — `planner` subagent;
- `agents/builder.md` — `builder` subagent.

The installer (`scripts/install.sh`) copies these files to `~/.config/opencode/agents/`. It is also possible to copy them manually to that folder; OpenCode automatically discovers `~/.config/opencode/agents/<name>.md`.

The local `opencode.json` was adjusted with `"default_agent": "software-engineer"`, making the Software Engineer the default agent for new sessions (existing sessions keep their saved agent). To return to the native Build agent, remove `default_agent` or change it to `"build"`.

## Responsibilities

| Agent | Mode | Role | Memory |
| --- | --- | --- | --- |
| `software-engineer` | primary | Coordinates the cycle, decides when to call Planner/Builder, validates evidence, maintains plan/checkpoints | **single writer** |
| `planner` | subagent | Analyzes requirements, architecture, risks, decomposes/replans | read-only |
| `builder` | subagent | Implements one step, changes files, runs tests and returns evidence | read-only |

### Permissions (V2 frontmatter)

- **Software Engineer**: can only trigger `subagent` `planner`/`builder`; operations `git push *`, `rm -rf *`, `git reset --hard *` require approval (`ask`).
- **Planner**: `edit`, `shell` and `subagent` denied; memory write tools (`memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_specialization`) denied. Retains file reading, search, `memory_search`, `memory_map`, `memory_status`, `memory_snapshot`, `memory_metacognition`, and reading/listing of plans.
- **Builder**: editing and shell allowed for implementation/tests; `subagent` denied; memory write tools (`memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_plan`, `memory_specialization`) denied; destructive/publishing commands require approval.

Note: memory write rules are also reinforced in the prompts; the Software Engineer is always the one who persists notes, plans, tasks and checkpoints.

## Software Engineer cycle

```text
RECOVER → ANALYZE → PLAN/REPLAN → EXECUTE → VALIDATE → REVIEW → FINISH
```

1. Queries memory/plan/map before acting (`memory_status`, `memory_plan`, `memory_map`, `memory_search`).
2. If there is no plan, a new/ambiguous requirement, a recurring error or architectural impact → delegates to `planner`.
3. Validates the planner's response and persists plan/steps/decisions via `memory_plan` and `memory_remember`.
4. When a ready and clear step exists → delegates to `builder` with objective, `stepId`, acceptance criterion, pointers and structured return instructions.
5. Validates tests/commands/files; only then marks the step as completed and saves a checkpoint.
6. Two failures on the same problem, a blocker or a requirement change → calls the `planner` to review/replan.
7. Acceptance criteria met and verified → plan completed + durable summary/lesson + response with evidence.

### Limits and safety rules

- Maximum 3 attempts per step and 5 planner↔builder cycles without progress; when exceeded: record the blocker/checkpoint and ask the user for a decision.
- Never declare something completed without verifiable evidence.
- Destructive operations, publishing/upload/push require explicit authorization.
- Subagents receive lean context and do not write to memory; the Software Engineer consolidates the result.

## Expected subagent return

**Planner** (structured JSON/Markdown):
`decision`, `diagnosis`, `proposedSteps` (title/description/acceptance/dependsOn/modulePaths/files), `risks`, `acceptance`, `blockers`, `memoryNotes`.

**Builder** (structured JSON):
`status` (`completed|failed|blocked`), `summary`, `filesChanged`, `commands`, `tests` (`command`, `passed`, `output`), `evidence`, `blockers`, `attempts`, `memorySuggestions`.

## CAAA layers (canonical, adaptive, dynamic)

The canonical identity lives in the `agents/*.md` files (version hash exposed in `memd/src/agents.ts` and audited in `agent_canonical_versions` + ledger). **Specialization** is a validated cross-project layer (`agent_specializations`, promoted per role/global via `memory_specialization` or endpoints); the **project adaptive memory** is derived from the project's confirmed/non-expired notes filtered by `agent_roles` (with fallback by type); the **dynamic focus** is derived from the plan/step/checkpoint and the query and persisted in `agent_states` (`dynamic_json`). `/v1/inject` receives the session's `agent` and adds the sections `Memória adaptativa (agente)` and `Foco dinâmico (agente)` (subagents use `compact: true` with lower caps). `GET /v1/agent/context` exposes these layers for auditing. Details in [CAAA.md](CAAA.md).

## Memory and subagents

The plugin's context hook already injects memory/plan/map into subagents (`parentID`) in read-only mode via `/v1/inject`; the idle hook ignores slot/memory writes by subagents. The Software Engineer is the one who records notes, updates plan steps and checkpoints, and consolidates learning.

## Usage

- Select the **Software Engineer** agent in OpenCode (or use the configured default) and describe the goal.
- To force explicit planning, ask: “use the planner to review/plan…”; for implementation: “use the builder to execute the step…”.
- Track progress with `/memoria plano`, `/memoria mapa`, `/memoria git`, `/memoria stats`.

## Current limitations

- The state machine (`plan_runs`/`plan_step_attempts`/lease, limits 3 attempts/5 cycles) is implemented in `memd` and exposed via `memory_plan` (`next`, `start_step`, `release_lease`, `record_result`), but **Planner↔Builder delegation still depends on the Software Engineer calling these tools** — there is no automatic scheduler that triggers Planner/Builder on its own.
- Ingestion of the Builder report is still an explicit call by the Software Engineer (`record_result`), not automatic by the subagent hook.
- `record_result` validates independent evidence and, when the step defines `doneWhen`, validates **each structured criterion** (test/command/file_exists/file_content/commit/manual) via `verify_step`; steps without `doneWhen` keep the generic verification (tool/commit/slots).
- Subagents receive compact context (`compact: true` in `/v1/inject`: lower caps for stable/plan/board/snapshot/agents/RAG and up to 2 items per RAG channel).
- Subagents are read-only in memory; Planner/Builder do not write notes/plans/specializations. A dedicated reviewer/tester agent has not yet been created.
- Snapshot reinjection is deduplicated by session version; for context loss, the plugin's compaction hook marks `forceSnapshot` and `snapshot.reinjectAfterTurns` (default 25) forces periodic re-display. If OpenCode does not emit the compaction hook, only the per-turn safety net remains.


## Deterministic orchestration (P1)

The Planner↔Builder cycle now has persisted state machine support (`plan_runs`/`plan_step_attempts`/`tool_evidence`): exclusive lease per session, limit of 3 attempts per step and 5 cycles without progress, dependencies validated in `start_step`, independent evidence verification via real tools and `memory_plan start_step`/`release_lease` actions. Details in [ORQUESTRACAO.md](ORQUESTRACAO.md).


## Project Snapshot (PSE)

The deterministic executive snapshot (`memory_snapshot`, `GET /v1/snapshot`) delivers situational awareness of the project: identity, git source, health (tests linked to the commit), plan/run progress, open work, memory, agents, modules and pointers, with sections versioned by hash. Details in [SNAPSHOT.md](SNAPSHOT.md).


## Metacognition

The `memory_metacognition` tool (and `GET /v1/metacognition`) delivers deterministic process signals and recommendations derived from plans/attempts/evidence/telemetry/RAG feedback, with no writing and no self-promotion. Details in [METACOGNICAO.md](METACOGNICAO.md).


## Strategies validated by experience

The `memory_focus` tool and the `GET/POST /v1/focus/*` routes implement the Attention & Focus Manager: deterministic candidate window, single focus with hysteresis/switch cost, mandatory checkpoint and Task Snapshot before suspending, resumption with stale detection and exploration budget. Reading is available to all agents; writing only to the Software Engineer with capability. The worker also runs the deterministic peripheral attention scan (`attention_signals`), injected as signals and reflected in the snapshot (`focus`) and in metacognition (`signals.attention`); the `calibration` action / `GET /v1/focus/calibration` produces advisory weight/hysteresis adjustments from `attention_decisions` without automatically changing the config. The `bench/attention-sim.ts` benchmark validates the learning pipeline with synthetic projects and counterfactual labels (light logistic regression on holdout), not yet used in production. Details in [ATENCAO.md](ATENCAO.md).

The `memory_strategy` tool and `GET /v1/strategies` expose `validada` (validated) strategies by role/context with cross-project evidence (`helpful`/`harmful`/`distinct_projects`). Recommended strategies enter the dynamic addendum (`Estratégias recomendadas`) for the agent's awareness; recommendation/injection does not generate credit. The Planner indicates the strategy in the report and the Software Engineer persists the selection via `memory_strategy action=select`/`POST /v1/strategies/select` (writing restricted to the Software Engineer with capability); in `record_result` the Software Engineer declares in `appliedStrategyIDs` only the strategies actually applied. Only those receive an outcome after the step is accepted (funnel `recommended → selected → applied → verified` in `strategy_tracking`; idempotent resend does not duplicate). Details in [ESTRATEGIAS.md](ESTRATEGIAS.md).
