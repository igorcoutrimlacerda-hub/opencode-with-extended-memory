# Security and trust boundaries (P0)

> **Language:** [English](SEGURANCA.md) | [Português](../SEGURANCA.md)

Controls implemented to prevent memory, synchronized files or unauthorized agents from escalating privileges.

## 1. Per-actor write boundary

- **Canonical writer agent:** only the primary agent with the exact name `software-engineer` can write memory/plans. Unknown names/aliases do not receive authority through context normalization.
- **Session capability:** the plugin requests `POST /v1/capability/issue` with `{ sessionID, agent, projectID }` only for the Software Engineer's primary session. The daemon refuses issuance to subagents (`parentID`), to `builder`/`planner` or any agent other than `software-engineer`.
- **Write routes:** all `POST` routes that mutate memory/plans/ledger/consolidation require the valid `x-memd-capability` header (in memory, 12h TTL), in addition to the daemon token. `POST /v1/inject`, `/v1/search`, `/v1/attention`, `/v1/compact`, `/v1/rag/retrieve`, `/v1/telemetry` and `/v1/capability/issue` remain allowed for reading/context.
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
