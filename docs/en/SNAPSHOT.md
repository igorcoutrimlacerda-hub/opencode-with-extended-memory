# Project Snapshot Engine (PSE) — Phase 1

> **Language:** [English](SNAPSHOT.md) | [Português](../SNAPSHOT.md)

The snapshot is a **deterministic, derived photograph** of the project's current state. It is not a competing source of truth: SQLite/ledger remain the base; the snapshot aggregates summary, health, progress, and pointers.

## What Phase 1 delivers

- **Deterministic generator** (`memd/src/snapshot.ts`), with no LLM.
- **Executive snapshot** (JSON + Markdown) and **module snapshots**.
- **Hash-versioned sections**: `identity`, `source`, `health`, `progress`, `work`, `memory`, `agents`, `modules`, `pointers`.
- **Incrementality**:
  - each section has `hash`, `sourceVersion`, `updatedAt`, `reused`, `status`;
  - if the overall hash did not change, no new version/row is created (`changed: false`);
  - unchanged sections keep `updatedAt` and are marked `reused` in the new version.
- **Health tied to the commit**: `health.tests` is only `passed/failed` if the tool evidence (`tool_evidence`) matches the current commit and the tree is not dirty; otherwise it stays `stale`/`unverified`. `tool_evidence` now records `branch` and `commit_sha` at capture time by the plugin.
- **SQLite persistence**:
  - `project_snapshots` (version, snapshot_json, sections_json, hash, commit/branch/dirty, timestamps);
  - `module_snapshots` (per `project_id + module_path`, hash, snapshot_json);
  - `session_snapshot_state` (prepared for injection deduplication in Phase 2).
- **API**:
  - `GET /v1/snapshot?projectID=...&level=executive|module&module=...`
  - `GET /v1/snapshot/markdown?projectID=...`
  - `POST /v1/snapshot/refresh` `{ projectID }` (write route protected by capability)
- **OpenCode tool**: `memory_snapshot` (`get`, `module`, `refresh`; `refresh` only Software Engineer with capability).
- **Command**: `/memoria snapshot [atualizar]`.
- **Configuration**:
```json
"snapshot": {
  "enabled": true,
  "executiveTokens": 420,
  "compactTokens": 220,
  "refreshDebounceMs": 2000,
  "includeInInject": true,
  "injectWhenChanged": true
}
```

## Executive snapshot structure

```json
{
  "snapshotId": "snap_<proj8>_0001",
  "version": 1,
  "projectId": "prj_...",
  "generatedAt": 1790000000000,
  "hash": "...",
  "source": { "branch": "main", "commit": "abc123", "dirty": false },
  "identity": { "name": "...", "type": "OpenCode project", "objective": "..." },
  "health": { "status": "ok|degraded|unknown", "tests": "passed|failed|stale|unverified|unknown", "build": "...", "blockers": [], "lastTest": {} },
  "progress": { "activePlan": {}, "currentStep": {}, "checkpoint": "...", "nextAction": "...", "steps": {}, "run": {} },
  "work": { "openTasks": [], "recentErrors": [] },
  "memory": { "counts": {}, "recentDecisions": [] },
  "agents": { "canonical": {} },
  "modules": { "summary": "...", "items": [] },
  "pointers": { "architecture": "maps/project.md", "modules": "snapshot/modules/", "plan": "plans/<id>/steps.json", "notes": "notes/", "episodes": "episodes/", "history": "events/", "snapshot": "snapshot/project.snapshot.json" },
  "sections": { "identity": { "hash": "...", "sourceVersion": "...", "updatedAt": 0, "reused": false, "status": "fresh" } }
}
```

The `agents` section stores canonical versions per role (`agent_canonical_versions`); dynamic focuses stay in `agent_states`/CAAA (per session) and do not enter the snapshot hash to avoid churn every turn.

Each module snapshot includes responsibilities (`summary`), dependencies (`imports`, `external`, `dependents`), interfaces (`symbols`, `files`), `tests`, `commands`, `knownIssues` (related open tasks), and pointers (`snapshot/modules/<slug>.snapshot.json`).

## Phase 2 — ledger, automatic refresh, and injection

Implemented:

- **Mirror in the local Git ledger**: `flushProjectLedger` writes/updates `snapshot/project.snapshot.json`, `snapshot/project.snapshot.md`, and `snapshot/modules/<slug>.snapshot.json` from SQLite, removes obsolete modules, and records the event `snapshot.updated` (with `version`, `hash`, `changedSections`, and `source`).
- **Automatic refresh**: `snapshot_refresh` job debounced (`snapshot.refreshDebounceMs`) enqueued after plan/step/checkpoint/result mutations (`recordPlanResult`), notes (`saveVerifiedNote`, forget/archive/purge), tasks, map refresh, `sleep`, and end of turn. The worker runs `buildProjectSnapshot`; if nothing changed, it creates no version/event.
- **Compact injection**:
  - `inject.ts` includes the `Snapshot do projeto` section in the **dynamic addendum** (never in the stable prefix), with per-role excerpts:
    - Software Engineer: objective, plan/step, next action, checkpoint, blockers, tasks, and pointers;
    - Planner: objective, plan goal/acceptance/risks, step/acceptance, blockers, modules, and architecture/plan pointers;
    - Builder: current step, acceptance, files, modules, last test, and dirty working tree warning.
  - Budget: `snapshot.executiveTokens` (default 420; compact capped at 220) and `snapshot.compactTokens` (default 220; compact capped at 140).
  - **Per-session deduplication**: `session_snapshot_state` records the already-injected version and `turn_count`; the section is re-injected when the snapshot changes version, on the first turn, when `forceSnapshot` is requested (OpenCode compaction hook), or when `snapshot.reinjectAfterTurns` (default 25) is reached — preserving the stable prefix/cache between those events.
  - Default config now has `snapshot.includeInInject: true`.

## Phase 3 — dedicated benchmark

`bench/snapshot.ts` (`bun run bench:snapshot`) measures deterministically, in a temporary directory and without LLM:

- **resumption after interruption**: a new session receives the snapshot with step/checkpoint/next action and resumes work;
- **per-session deduplication**: a second injection in the same session and same version does not repeat the section; a new version re-injects;
- **stable prefix**: the stable block hash stays the same when the snapshot version changes;
- **per-role excerpts**: Builder receives step/acceptance/files (no pointers); Planner receives objective/risks/modules (no last test);
- **incrementality**: a second generation with no changes returns `changed:false`; a checkpoint change generates a new version reusing `identity` (same `updatedAt`);
- **invalidation**: a new commit and a dirty working tree make `health.tests = stale`;
- **tokens**: size of the executive snapshot and compact excerpts within budgets;
- **Git mirror**: `snapshot/project.snapshot.json`, `.md`, and modules present in the ledger commit.

Optional LLM summary of the snapshot remains out of scope (never replacing verifiable data).

## Verification

- `memd/test/snapshot.test.ts`: determinism/idempotency (`changed:false` without a new version), section reuse (`reused`), checkpoint change generates v2 preserving `identity`, new commit invalidates tests (`stale`), dirty working tree invalidates tests, module snapshots with dependencies/symbols/knownIssues, GET snapshot/markdown and POST refresh endpoints requiring capability.
- `memd/test/snapshot-phase2.test.ts`: mirror of files in the Git ledger + `snapshot.updated`, `snapshot_refresh` job after mutations, per-role injection (SE/Planner/Builder), per-session deduplication, re-injection on a new version, and preservation of the stable prefix hash.
