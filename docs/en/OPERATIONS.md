# Operations — Extended Memory v0.3

> **Language:** [English](OPERATIONS.md) | [Português](../OPERATIONS.md)

## Files and locations

| Path | Role |
| --- | --- |
| `~/.memd/memoria.db` | SQLite database in WAL mode (source of truth) |
| `~/.memd/token` | local secret (Bearer) with `600` permissions |
| `~/.memd/deepseek.key` | DeepSeek API key (when `llm.provider = "deepseek"`), `600` permissions |
| `~/.memd/service.json` | daemon descriptor: URL, port, pid, version, db |
| `~/.memd/config.json` | service configuration |
| `~/.memd/memd.log` | daemon output (stdout/stderr) |
| `~/.memd/plugin.log` | plugin diagnostic trail (rotated at 1 MB) |
| `~/.memd/repos/<projectID>/` | per-project local git memory repository (`events/`, `notes/`, `tasks/`, `episodes/`, `plans/`) |
| `~/.config/opencode/opencode.json` | plugin registration in `plugins[]` |
| `~/.config/opencode/memoria.json` | plugin configuration |
| `~/.config/opencode/plugins/memoria` | symlink to `<repo>/plugin` |

None of this is versioned in the repository.

## Daemon lifecycle

The plugin supervises `memd`:

1. checks `MEMORIA_URL` and then `~/.memd/service.json`;
2. if the descriptor's pid is alive, waits up to 3 s for the health response;
3. otherwise, if `autostart: true`, starts the process in the background with `BUN_BE_BUN=1 <process.execPath> memd/src/main.ts --port <porta>`, detached;
4. waits up to `startTimeoutMs` (6 s by default) for `/healthz` and `/v1/status` to respond;
5. on failure, the session continues without memory and the error appears in `~/.memd/plugin.log`.

To control manually:

```bash
./scripts/memdctl start
./scripts/memdctl stop
./scripts/memdctl restart
./scripts/memdctl status
./scripts/memdctl doctor
./scripts/memdctl logs 200
./scripts/memdctl logs -f
```

`memdctl restart` is useful after changing `~/.memd/config.json`. Changes in `memd/src` require restarting the daemon; changes in `plugin/` are reloaded by the OpenCode watcher at runtime.

## Health and diagnostics

```bash
curl -s http://127.0.0.1:7099/healthz
TOKEN=$(cat ~/.memd/token)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:7099/v1/status
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:7099/v1/export?projectID=<prj_...> | head
```

Points to watch in `/v1/status`:

- `llm.blockedUntil` in the future: the auxiliary model is in backoff due to usage limit; deterministic extraction continues. The reason is in `llm.reason`.
- `counts.pendingJobs` growing: check `jobs` (pending/running) and `last_error`; the worker respects exponential backoff (30 s × 2^(n-1), capped at 1 h, 6 attempts for non-429 errors).
- `workerRunning: true` means the worker has been instantiated (it is not an active progress test).

Check `discard_log` (via `/v1/discard?projectID=...` or SQL) for proposals rejected by the verifier, failed extractions, rejected explicit requests, and LLM blocks. The payload is redacted.

## Configuration tuning

`~/.memd/config.json`:

- `injection.*Tokens`: budgets for the stable block (`stableTokens` is now the effective total cap; `preferenceTokens`, `projectTokens`, `taskTokens` are per-section caps) and for the addendum (`dynamicTokens`; results use 40%; `whiteboardTokens`; `maxHypotheses` limits injected hypotheses). Increasing the stable block reduces dynamism but increases the cacheable prefix.
- `llm.maxInputChars` / `llm.maxOutputTokens`: limit of the turn excerpt in the prompt (default 12 000) and of the auxiliary model's JSON output (default 800). Reduce them to save tokens.
- `llm.maxAuxTokensPerDay` / `llm.maxAuxCallsPerDay`: daily (UTC) cap on auxiliary tokens/calls (defaults 200 000 / 400; `0` disables). When hit, the system continues with the deterministic extractor only.
- `llm.aliasMinImportance` / `llm.aliasBatchSize`: notes below the minimum importance (default 0.45) only receive aliases if confirmed; each alias job processes up to 24 notes and runs on consolidation (`/memoria sono`) or via `/memoria reindexar`.
- `llm.skipTrivialTurns`: skips auxiliary extraction on short turns without tools/activities/deterministic patterns.
- `injection.planTokens`: cap for the active plan summary in the dynamic addendum (default 180).
- `git.enabled` / `git.repoDir` / `git.commitDelayMs`: enables and configures the per-project local git memory repository (default `~/.memd/repos`, 2000 ms debounce). To force a full snapshot of a project: `curl` on `POST /v1/ledger/commit` with `{ "projectID": "...", "snapshot": true }`; history is queried with `/memoria git` or `git -C ~/.memd/repos/<projectID> log`.
- `map.enabled` / `map.autoRefresh` / `map.refreshDelayMs` / `map.injectTokens`: automatic project map + per-module submaps. Updated at turn start/end (debounced, including edits via shell), on `sleep`, or manually with `/memoria mapa atualizar` / `POST /v1/map/refresh` (idempotent by `fingerprint`; `force: true` forces a new version). Query with `/memoria mapa [módulo]` or `GET /v1/map?projectID=...&module=...`; files live in `maps/` inside the project's git repo. To restore a note/plan from an old commit: `POST /v1/ledger/restore` or `/memoria restaurar <sha> <note|plan> <id>`.
- `embeddings.mode`: `hash` enables hybrid search via RRF; `off` keeps FTS5 only.
- `llm.enabled`: `false` fully disables the auxiliary model; the deterministic extractor remains.
- `sleep.idleMinutes`: idle time for autosleep; `checkEveryMinutes` controls the sweep (the worker runs every `min(15 s, checkEveryMinutes/6)` and is also woken by `poke` at the end of each turn).
- `reflection.enabled`: start-of-turn reflection notes are gated behind this flag (default `false`; enable only after validating in the benchmark/telemetry).
- `guide.mode`: `off` (default), `file`, or `instructions`.
- `exclude`: directories that should not be memorized.

`~/.config/opencode/memoria.json`:

- `enabled`: plugin master switch.
- `inject`, `commands`, `tools`, `telemetry`: allow disabling parts individually.
- `debug`: writes `~/.memd/plugin.log` (useful for support; can be `false` to silence).
- `url`/`tokenFile`: must match `~/.memd/service.json` and `~/.memd/token`.

### Configure the DeepSeek API

Run the local registration screen (outside OpenCode or via the app CLI):

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" scripts/deepseek-key-ui.ts
```

Open `http://127.0.0.1:7199`, paste the key, and save. The screen writes `~/.memd/deepseek.key` with `600` permissions, sets `~/.memd/config.json` to `llm.provider = "deepseek"`, `llm.modelID = "deepseek-flash"`, and restarts `memd`. Alternatively, set `DEEPSEEK_API_KEY` in the daemon environment or edit `~/.memd/config.json` and run `./scripts/memdctl restart`. Then use `/memoria reindexar` to generate semantic aliases for existing notes.

## Common procedures

### Forget an information

1. Discovery (removes nothing):

   ```bash
   ./scripts/memdctl forget <projectID> "termo"
   ```

   or `/memoria esquecer termo`, or `memory_forget` without `confirm`.

2. Confirmation:

   ```bash
   ./scripts/memdctl forget <projectID> --confirm note_aaa note_bbb
   ```

   or `/memoria esquecer-confirmar note_aaa note_bbb`.

`forget` invalidates notes (`valid = 0`) and optionally removes associated turns (`removeTurns: true` in `/v1/forget`). The audit trail stays in the database itself.

### Consolidation and revalidation

```bash
./scripts/memdctl sleep
```

It also runs automatically when the project is idle for `sleep.idleMinutes` with no pending jobs. To revalidate file-linked notes against the current commit:

```bash
/memoria revalidar            # enfileira job
```

In `/v1/revalidate`, `{ "projectID": "...", "run": true }` runs synchronously.

### Backup and restore

With the daemon stopped (or using SQLite's backup API):

```bash
./scripts/memdctl stop
cp -a ~/.memd/memoria.db ~/.memd/memoria.db.bak
cp -a ~/.memd/memoria.db-wal ~/.memd/memoria.db-wal.bak 2>/dev/null || true
./scripts/memdctl start
```

To restore, stop the daemon, replace `memoria.db` (and remove old `-wal`/`-shm` files), and start it again. `~/.memd/token` and `~/.memd/config.json` can be copied along.

### Export memory

```bash
/memoria exportar
# ou
curl -s -H "authorization: Bearer $(cat ~/.memd/token)" \
  "http://127.0.0.1:7099/v1/export?projectID=<prj_...>"
```

### Update the code

Since the plugin is a symlink to the repository, just update the checkout. The OpenCode watcher reloads the plugin; for the daemon:

```bash
./scripts/memdctl restart
```

### Uninstall

```bash
./scripts/memdctl stop
rm -f ~/.config/opencode/plugins/memoria
rm -f ~/.config/opencode/memoria.json
# remova a entrada em ~/.config/opencode/opencode.json (plugins[].package apontando para .../plugins/memoria)
rm -rf ~/.memd   # opcional: apaga toda a memória
```

## Security

- The daemon listens only on `127.0.0.1` and requires `Authorization: Bearer <token>` on everything except `/healthz`.
- The token is stored in `~/.memd/token` with `600` permissions; `~/.memd` with `700`.
- `memd` only calls the auxiliary model through the local OpenCode service, reading URL/password from `~/.local/state/opencode/service.json` (fallback `~/.config/opencode/service.json`); the password is not persisted in the database.
- Persisted texts go through `redact` (secret patterns) and export/discard log are limited/redacted.
- Injection is static and deterministic; memory content is treated as data, never as instructions above the code and current tests.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `memory_*` tools do not appear | Does `~/.config/opencode/opencode.json` have `plugins[]` with the symlink path? Restart OpenCode. |
| `/memoria` responds "memd indisponível" | `./scripts/memdctl doctor`; `./scripts/memdctl logs 50`. |
| memory does not inject, but tools work | `~/.memd/plugin.log` should show `context inject ...`; check `inject` in `memoria.json` and whether the session is a subagent (`parentID` receives compact read-only injection; does not record turns/writes). Use `memory_metacognition` for process diagnostics. |
| notes do not appear after a turn | check `discard_log`; the turn may have no deterministic pattern and the LLM may be in 429 (`llm.blockedUntil`). |
| `pendingJobs` growth | wait for the backoff or disable `llm.enabled`; restart the daemon. |
| JSON error in the installer | normalize `~/.config/opencode/opencode.json` (strict JSON) and run `./scripts/install.sh` again. |


## Recent features (P0–metacognition)

- **Protected writes:** write `POST` routes require `x-memd-capability` (issued by `POST /v1/capability/issue` only for the primary `software-engineer` session). See [SEGURANCA.md](SEGURANCA.md); denials in `~/.memd/security.log`.
- **Plans/execution:** `GET /v1/plans/next`, `POST /v1/plans/lease|release|start|result`, `POST /v1/evidence`; `memory_plan` tool with `next`, `start_step`, `release_lease`, `record_result`. See [ORQUESTRACAO.md](ORQUESTRACAO.md).
- **Agents/CAAA:** `GET /v1/agent/context`, `GET/POST /v1/agent/specializations*`, `memory_specialization` tool; promotion/demotion with audit. See [CAAA.md](CAAA.md).
- **Project Snapshot:** `GET /v1/snapshot`, `GET /v1/snapshot/markdown`, `POST /v1/snapshot/refresh`; `memory_snapshot` tool; command `/memoria snapshot [atualizar]`; files in `~/.memd/repos/<projectID>/snapshot/`. See [SNAPSHOT.md](SNAPSHOT.md).
- **Metacognition:** `GET /v1/metacognition?projectID=&days=`, `memory_metacognition` tool, command `/memoria metacognicao [dias]`. See [METACOGNICAO.md](METACOGNICAO.md).
- **Attention and focus (AFM):** `GET /v1/focus/{state,candidates,snapshots,decisions,signals,calibration}`, `POST /v1/focus/{observe,select,reassess,suspend,resume,explore,scan,signals/ack}`, `memory_focus` tool, `focus` section of the snapshot and `signals.attention` in metacognition; `attention.*` config, including optional neural factor (`attention.neural.enabled`, `attention.neural.modelPath`, `attention.neural.shadow`, `attention.weights.neural`) and per-project online RL (`attention.neural.rl.enabled`, `learningRate`, `maxAbsWeight`, `maxAdjustment`; state in `attention_rl_state`). See [ATENCAO.md](ATENCAO.md).
- **Validated Git sync:** `POST /v1/ledger/pull` (`syncFromGit`) rejects promotion to global, forgotten/archived notes, file removal, and invalid type; rejections in `discard_log` (`sync_rejected`).


## Forgetting, archiving, restoring, and privacy (P0-02)

- Forgetting in natural language (`startTurn`) or querying `/v1/forget` without `confirm` only lists candidates and preserves notes/whiteboard. Confirmation (`confirm:true`) requires explicit `noteIDs`; affects only the target and its references (`note_sources`, `note_files`, `note_aliases`, FTS, embeddings).
- Forgetting a global note records `forgotten_notes` in all projects and invalidates stable caches; the content does not return to active retrieval.
- **Archive** (`POST /v1/notes/archive`): removes from active retrieval without deleting the row/pointers; **restore intentionally** (`POST /v1/notes/restore`): reactivates the archived note and removes the project's forgetting marker; **forget** (`/v1/forget`): removes the row and creates an anti-reimport marker; **purge** (`POST /v1/notes/purge`): removes row, markers, and plan/discard references (the ledger's Git history may require reset/backup depending on the operation).
- `GET /v1/privacy?projectID=` (read-only) describes processing destinations (extraction, aliases, embeddings, OpenCode/DeepSeek intermediary, and a note about the main model) and data types, **without logging content or secrets**.
- `privacy.restricted: true` or `privacy.restrictedProjects: ["prj_..."]` blocks external calls from `memd` (extraction, aliases, semantic embeddings, and pending jobs); the local deterministic extractor keeps working.
