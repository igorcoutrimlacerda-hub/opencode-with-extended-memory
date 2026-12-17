# Deterministic orchestration (P1)

> **Language:** [English](ORQUESTRACAO.md) | [Português](../ORQUESTRACAO.md)

Extension of the Software Engineer cycle with persisted state, per-session lease, and independent evidence verification.

## 1. Persisted state machine

New SQLite tables (created automatically at boot):

- `plan_runs` — one run per plan (`plan_id` unique): `state`, `current_step_id`, `no_progress_cycles`, `lease_session_id`, `lease_expires_at`, `last_progress_at`.
- `plan_step_attempts` — per-step attempts (`started`, `completed`, `failed`, `blocked`) with session, summary, and result.
- `tool_evidence` — real tool events reported by the plugin (`tool.execute.after`) for independent verification.

Allowed states: `planning`, `executing`, `blocked`, `completed`.

### Rules enforced by the code

- **Dependencies**: `startPlanStep` only accepts a `pendente` step whose `dependsOn` are `concluida` (`dependencia_pendente`).
- **Attempts per step**: at most **3** failures (`MAX_STEP_ATTEMPTS`). The 1st failure returns `executing`; the 2nd takes execution to `planning` (review/replanning); the 3rd marks the step `bloqueada` and the run `blocked` (`limite_tentativas_atingido`).
- **No-progress cycles**: at most **5** non-completed results (`MAX_NO_PROGRESS_CYCLES`) lead to `blocked`. Completing a step resets the counter.
- **Exclusive per-session lease** (`plan_runs.lease_session_id/lease_expires_at`, default TTL 15 min, max 2h):
  - `acquirePlanLease` refuses another active session with `plano_em_uso_por_outra_sessao`;
  - an expired lease can be taken over by another session;
  - `recordPlanResult` with a `sessionID` from another session is refused;
  - `blocked`/`completed` release the lease.
- **Resumption**: when querying `nextPlanStep`/`GET /v1/plans/next`, the run state is ensured/created (`ensurePlanRun`) and returned in `run` for resumption after interruption.
- **Audit**: events `plan.lease.acquired`, `plan.lease.released`, `plan.step.started`, `plan.run.state`, `plan.completed` in the local Git ledger.

## 2. Independent evidence verification

`recordPlanResult` with `status=completed` no longer accepts self-declared text alone:

- **Tests**: `tests.passed=true` is only accepted if there is recent `tool_evidence` (after the attempt/step start) from an execution tool (`bash/shell/run/test/...`) with non-error `status` and a command containing the provided `tests.command`; otherwise `evidencia_de_teste_nao_verificada`.
- **Commit**: `commitSha` is validated in the project repository with `git cat-file -e <sha>^{commit}` (`commit_nao_verificado`/`commit_sha_invalido`).
- **Slots**: `evidenceSlotIds` must exist in the project and have non-empty `tools_json`/`commands_json`.
- **Text**: textual `evidence` alone is rejected (`evidencia_textual_nao_verificada`).
- The result records `verifiedBy` (e.g., `tool_evidence:evd_...`, `git_commit:...`, `slots:...`).

### Evidence capture in the plugin

The plugin's `tool.execute.after` hook records each tool (except `memory_*`) via `POST /v1/evidence` with session, tool, status, input, and output. Subagents also contribute (route allowed with daemon token), enabling validation of the Builder's work even when executed in a child session.

## 3. API, tools, and actions

- HTTP:
  - `POST /v1/plans/lease` `{ projectID, planID, sessionID, ttlMs? }`
  - `POST /v1/plans/release` `{ projectID, planID, sessionID }`
  - `POST /v1/plans/start` `{ projectID, planID, sessionID, stepID? }`
  - `POST /v1/evidence` (tool evidence; allowed with daemon token)
  - `GET /v1/plans/next` now includes `run` (state, attempts, cycles, lease)
  - `POST /v1/plans/result` accepts `sessionID` and applies verification/lease
- `memory_plan` tool:
  - new action `start_step` (acquires/renews lease and starts the next ready step);
  - new action `release_lease`;
  - `next` shows run state, attempts/cycles, and lease;
  - `record_result` sends the session and returns a friendly error when verification fails.

## Verification

- `memd/test/orchestration.test.ts` covers exclusive lease/expiration/takeover, dependency blocking, tool-based verification, commit/rejected textual evidence, plan completion, 3-attempt limit, and 5 no-progress cycles.
- `bun test`: 35 pass (14 files); `tsc --noEmit` clean; A–G benchmarks, long-task, and CAAA passing.


## Structured acceptance criteria (`doneWhen`)

Each step can declare verifiable criteria in `plan_steps.done_when` (JSON), in addition to the free text in `acceptance`.

Supported types:

| `kind` | Fields | Independent verification |
| --- | --- | --- |
| `test` | `command` | recent `tool_evidence` (after attempt start) from an execution tool with non-error status and command containing `command`; if `tests.passed === false` it fails |
| `command` | `command` | same tool criterion for any command |
| `file_exists` | `path` | file exists inside the project directory (path traversal is rejected) |
| `file_content` | `path`, `pattern` | file exists and regex `pattern` matches the content |
| `commit` | `sha?` | commit (`criterion.sha` or `input.commitSha`) validated by `git cat-file -e <sha>^{commit}` |
| `manual` | `id`/`description` | requires explicit confirmation in `manualConfirmations` (id, description, or `*`) |

Common fields: `id`, `description`, `required` (default `true`; optional does not block).

- `POST /v1/plans/verify` (`{ projectID, planID, stepID, tests?, evidence?, evidenceSlotIds?, commitSha?, manualConfirmations? }`) returns `{ ok, results: [{ id, kind, description, required, ok, verifiedBy?, error? }], verifiedBy, missing }`.
- `memory_plan` tool action `verify_step` (read-only).
- `record_result` with `status=completed`:
  - if the step has `doneWhen`, all required criteria must pass; otherwise it returns `criterios_de_aceite_nao_atendidos:<ids>`;
  - if it has no `doneWhen`, the previous generic verification (tool/commit/slots) is kept;
  - `result_json` stores `criteria` (per-criterion result) and `verifiedBy`.
- When recording the result, `memd` also runs memory→outcome utility attribution (see [METACOGNICAO.md](METACOGNICAO.md)), without changing notes or specializations.
- `doneWhen` is accepted when creating/adding/updating steps (`createPlan`, `addPlanStep`, `updatePlanStep`, `POST /v1/plans/step`, `memory_plan` tool), appears in `PlanView`/`steps.json`/`plan.md`, and in the injection of the current step (`Critérios: ...`).
- Coverage: `memd/test/acceptance.test.ts` (criterion-by-criterion validation, path traversal, partial-completion blocking, persisted result).


## Evidence bound to the working copy (P0-01)

- `project_workspaces` separates the shared `projectID` (same Git remote) from the working copy (`workspace_id` derived from `projectID` + absolute directory).
- `sessions`, `plan_step_attempts`, and `tool_evidence` record `workspace_id`; attempts and evidence store `worktree_fingerprint` (HEAD + content of relevant files, including uncommitted changes).
- `verifyStepAcceptance`/`verifyPlanCompletionEvidence` only accept evidence from the same workspace as the last attempt, with `status === "completed"`, and verify files/commit in the effective copy directory.
- `recordPlanResult` rejects results from a session that does not belong to the last attempt (`tentativa_pertence_a_outra_sessao`) in addition to lease conflict; a late report after lease takeover does not advance execution.
- Old evidence with an empty `workspace_id` remains in history but does not count as current validation until re-checked.
- Project Snapshot health (`buildHealth`) also filters evidence by the current workspace.
