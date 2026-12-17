# Versioned plan format (`plan.md` + `steps.json`)

> **Language:** [English](PLANO.md) | [Português](../PLANO.md)

Each project plan lives in SQLite (`plans` + `plan_steps`) and is mirrored by `memd` in a **local git repository, one per project**: `~/.memd/repos/<projectID>/`. SQLite is the operational source (injection, search, editing); git is the immutable/auditable history.

## Where the files live

```text
~/.memd/repos/<projectID>/
  README.md
  project.json
  events/YYYY-MM-DD/<timestamp>-<event_id>.json   # append-only: each step/decision/transition
  notes/<note_id>.json
  tasks/<task_id>.json
  episodes/<episode_id>.json
  plans/<plan_id>/plan.md                         # human
  plans/<plan_id>/steps.json                      # machine + pointers
```

Commits are grouped per project with debounce (`git.commitDelayMs`, default 2000 ms) on significant events (`note.created`, `note.updated`, `note.forgotten`, `task.created`, `task.updated`, `episode.created`, `episode.consolidated`, `plan.created`, `plan.updated`, `plan.step.created`, `plan.step.updated`, `plan.checkpoint`, `plan.step.started`, `plan.step.result`, `plan.run.state`, `plan.lease.acquired`, `plan.lease.released`, `plan.completed`, `map.updated`, `snapshot.updated`, `note.specialization.promoted`, `note.specialization.blocked`, `sleep.completed`, `ledger.snapshot`).

## `plan.md` (human format)

```markdown
# Plan: Implement the git ledger

- **ID:** plan_...
- **Project:** prj_...
- **Status:** active
- **Created at:** 2026-12-15T...
- **Updated at:** 2026-12-15T...

## Goal

Implement the per-project memory git repository and the versioned plan.

## Scope

Memd + plugin + SQLite schema + local store `~/.memd/repos/<prj>`.

## Acceptance criteria

Commits created per event, plan.md and steps.json present, tests passing.

## Current checkpoint

Schema and event queue ready; plan mirroring in progress.

- **Current step:** Mirror the plan in git (doing)
- **Next step:** (none)

## Steps

### 1. [concluida] Create schema and queue

- **ID:** step_...
- **Description:** Tables, events and configuration options.
- **Depends on:** (none)
- **Acceptance criterion:** unit tests passing.
- **Pointers:** (none)

### 2. [fazendo] Mirror the plan in git

- **ID:** step_...
- **Description:** Write plan.md and steps.json to the local repository.
- **Depends on:** step_...
- **Acceptance criterion:** files present in the commit.
- **Pointers:** notes: note_... | turns: slot_... | files: memd/src/ledger.ts | commit: abc123

## Risks and rollback

- Do not commit secrets to the project repository.
```

## `steps.json` (machine format + pointers)

```json
{
  "planId": "plan_...",
  "projectId": "prj_...",
  "sessionId": "ses_...",
  "title": "Implement the git ledger",
  "status": "ativo",
  "goal": "Implement the per-project memory git repository and the versioned plan.",
  "scope": "...",
  "acceptance": "...",
  "checkpoint": "Schema and event queue ready; plan mirroring in progress.",
  "currentStepId": "step_...",
  "risks": ["Do not commit secrets to the project repository."],
  "pointers": {
    "gitCommitSha": "sha_do_ultimo_commit_do_plano",
    "gitPath": "plans/plan_.../plan.md"
  },
  "createdAt": 1790000000000,
  "updatedAt": 1790000000000,
  "steps": [
    {
      "id": "step_...",
      "position": 1,
      "title": "Create schema and queue",
      "description": "Tables, events and configuration options.",
      "status": "concluida",
      "dependsOn": [],
      "acceptance": "unit tests passing.",
      "pointers": {
        "noteIds": ["note_..."],
        "slotIds": ["slot_..."],
        "files": ["memd/src/ledger.ts"],
        "commitSha": "abc123"
      },
      "createdAt": 1790000000000,
      "updatedAt": 1790000000000
    }
  ]
}
```

Plan states: `ativo`, `concluido`, `abandonado`. Step states: `pendente`, `fazendo`, `bloqueada`, `concluida`.

Step pointers: `noteIds` (memory notes), `slotIds` (turns), `files` (project files), `commitSha` (project commit). The plan/ledger snapshot commit lives in `plans.git_commit_sha`/`ledger_links` in SQLite; `steps.json` cannot contain the SHA of the commit that contains it (self-reference), so it is updated in the database on every commit.

## How to use

- Agent tool: `memory_plan` (`list`, `get`, `next`, `create`, `update`, `add_step`, `update_step`, `checkpoint`, `start_step`, `release_lease`, `record_result`).
- Commands: `/memoria plano`, `/memoria plano ver <planID>`, `/memoria git`.
- HTTP: `GET /v1/plans?projectID=...`, `GET /v1/plans/next`, `POST /v1/plans`, `/v1/plans/update`, `/v1/plans/step`, `/v1/plans/checkpoint`, `/v1/plans/lease`, `/v1/plans/release`, `/v1/plans/start`, `/v1/plans/verify`, `/v1/plans/result`, `/v1/evidence`; ledger at `GET /v1/ledger` and `POST /v1/ledger/commit`.
- When starting a turn with an active plan, the dynamic addendum includes a short summary (`Active plan`, goal, current step, step acceptance, checkpoint, next step) limited by `injection.planTokens` (default 180 tokens).


## State machine and verification (P1)

- `plan_runs`/`plan_step_attempts` enforce: dependencies, exclusive lease per session, limit of 3 attempts/step and 5 cycles without progress; `next` returns `run` (state, attempts, cycles, lease).
- `record_result` with `status=completed` requires independent evidence: recent `tool_evidence` of a compatible test/tool, `commitSha` validated by `git cat-file`, or slots with tools; plain text is rejected.
- Steps can declare structured criteria `doneWhen` (`test`, `command`, `file_exists`, `file_content`, `commit`, `manual`), verified individually by `POST /v1/plans/verify` / `memory_plan action=verify_step` and required in `record_result` (`result.criteria`).
- The Planner must include `doneWhen` in steps that modify code; old plans without criteria remain readable, but require completion when acceptance is insufficient to prove the change.
- Details in [ORQUESTRACAO.md](ORQUESTRACAO.md).
