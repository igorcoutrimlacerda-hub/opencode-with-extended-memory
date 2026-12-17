# Security and trust boundaries (P0)

> **Language:** [English](SEGURANCA.md) | [Português](../SEGURANCA.md)

Controls implemented to prevent memory, synchronized files or unauthorized agents from escalating privileges.

## 1. Per-actor write boundary

- **Canonical writer agent:** only the primary agent with the exact name `software-engineer` can write memory/plans. Unknown names/aliases do not receive authority through context normalization.
- **Session capability:** the plugin requests `POST /v1/capability/issue` with `{ sessionID, agent, projectID }` only for the Software Engineer's primary session. The daemon refuses issuance to subagents (`parentID`), to `builder`/`planner` or any agent other than `software-engineer`.
- **POST route matrix (default-deny):** `memd/src/http.ts` keeps an explicit `POST_ROUTE_POLICY`. Any `POST` absent from the matrix receives `403 rota_post_nao_permitida` (audited) without running a handler.
  - `public-auth`: `POST /v1/capability/issue` requires bearer + valid `projectID`/`sessionID` and does not require a prior capability.
  - `read` (bearer only, no capability; context/reading): only `POST /v1/inject` and `POST /v1/search`.
  - `scoped` (bearer + `x-memd-capability` bound to project/session, 12h TTL, with the route permission): `/v1/evidence` requires `evidence:append` and `project-session` scope (body `projectID`/`sessionID` matching the capability, existing session in the project, and valid `tool`/`status`); `/v1/backup` and `/v1/backup/verify` require `backup:create`; `/v1/notes/purge` requires `notes:purge` **and** `ledger:admin`; `/v1/ledger/commit`, `/v1/ledger/pull` and `/v1/ledger/restore` require `ledger:admin`; `/v1/plans/*` (including `/v1/plans/verify`), `/v1/remember`, `/v1/turn/*`, `/v1/attention`, `/v1/telemetry`, `/v1/compact`, `/v1/rag/*`, `/v1/notes/*` (restore/archive/forget), `/v1/tasks`, `/v1/episodes/*`, `/v1/checklist/*`, `/v1/whiteboard`, `/v1/sleep/run`, `/v1/aliases/backfill`, `/v1/guide/refresh`, `/v1/revalidate`, `/v1/graph/rebuild`, `/v1/embeddings/refresh`, `/v1/map/refresh`, `/v1/snapshot/refresh`, `/v1/strategies/*`, `/v1/agent/specializations/*` and `/v1/focus/*` require `memory:write` with matching scope (`project-session` when project+session are mandatory; `project` when only project is supplied).
  - Missing permission in the capability → `403 capability_permissao_negada`; mismatched/missing scope → `403 capability_escopo_invalido`; missing capability → `403 escrita_nao_autorizada`.
  - `GET` still requires only the bearer token; `/healthz` is the only exception without bearer.
- **Plugin and CLI:** the plugin issues a capability bound to the primary `software-engineer` session (`projectID` + `sessionID`) and sends `x-memd-capability`; telemetry, tool evidence and attention are only sent for writer sessions with a valid capability. `scripts/memdctl` issues a capability with `sessionID` and the `projectID` extracted from the body.
- **Plugin:** write tools (`memory_remember`, `memory_forget`, `memory_task` write, `memory_board` write, `memory_plan` write, `memory_map refresh`, `memory_specialization promote/demote`) check the session agent and refuse Builder/Planner/unknown agents before calling the daemon. Subagents and non-canonical agents receive only read-only context injection and do not record turns.
- **Audit:** capability issuances/denials and denied writes are recorded in `~/.memd/security.log` (JSONL).

> Honest limitation: plugin and shell commands run under the same system user; strong isolation against a malicious shell requires process/OS sandboxing. The controls above close the normal path of tools/HTTP routes and prevent escalation by an unknown agent/subagent; defense in depth against arbitrary shell execution depends on restricting `shell` in OpenCode or an external sandbox.

## 2. Validated bidirectional SQLite/Git sync

`syncFromGit` no longer imports snapshots directly. Before writing:

- requires `scope = "projeto"` (a manual file cannot promote to `global` or skip the approved specialization layer);
- requires a valid `type` and non-empty `evidence`;
- rejects `valid = 0` (removal/archiving only through an audited API);
- rejects a claim present in `forgotten_notes` (does not revive a forgotten note);
- preserves archived notes (`archived = 1`) and prevents reusing an ID from another project;
- demotes `status = "confirmada"` to hypothesis if `evidence_type` is not `usuario` or `teste`;
- marks the origin as `source = "sync"`;
- imported plans require a `planId` consistent with the folder and `steps` in a valid format;
- rejections generate `discard_log` with `reason = sync_rejected` and do not stay in a retry loop.

## 3. Confidentiality in cross-project promotion

- `sensitiveContentReason` detects deterministic patterns of secrets/credentials (private key, `sk-...`, GitHub/AWS/Slack/Google tokens, `Bearer`, password/token/api_key assignments, credentials in URL).
- `promoteSpecialization` refuses `conteudo_sensivel_na_especializacao`, records `note.specialization.blocked` in the ledger and does not expose the content in the event.
- `specializationCandidates` excludes sensitive notes.
- `saveVerifiedNote` refuses `scope = "global"` with sensitive content (`conteudo_sensivel_global`).

## Verification

- `memd/test/p0-security.test.ts`: capability/HTTP routes + `security.log`, adversarial `syncFromGit` (forged global, forgotten, archived, invalid type, valid edit), secret blocking in promotion/global.
- `memd/test/security.test.ts`: canonical permissions, memory injection as data, isolation between projects/roles.
- `plugin/test/plugin.test.ts`: write tools work for Software Engineer and deny subagents.


## Data limits and processing destinations

- `GET /v1/privacy` describes the configured external destinations (OpenCode service, DeepSeek API or compatible embeddings) and the types of data sent, without exposing keys or note/turn content. The main model is controlled by OpenCode and is not called directly by `memd`.
- `privacy.restricted = true` globally blocks external calls from `memd`; `privacy.restrictedProjects` restricts it per project. Restricted mode also ignores pending extraction jobs, aliases and semantic embeddings; deterministic extraction and local hashing remain available.
- Ambiguous forgetting never removes automatically: it requires confirmed IDs. Forgotten global notes are marked in all projects to prevent automatic re-import; explicit restoration via `/v1/notes/restore` is distinct from `syncFromGit`.
