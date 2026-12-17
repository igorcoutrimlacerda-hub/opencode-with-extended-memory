# Orquestração determinística (P1)

> **Idioma:** [Português](ORQUESTRACAO.md) | [English](en/ORQUESTRACAO.md)

Extensão do ciclo do Software Engineer com estado persistido, lease por sessão e verificação independente de evidências.

## 1. Máquina de estados persistida

Tabelas novas em SQLite (criadas automaticamente no boot):

- `plan_runs` — um run por plano (`plan_id` único): `state`, `current_step_id`, `no_progress_cycles`, `lease_session_id`, `lease_expires_at`, `last_progress_at`.
- `plan_step_attempts` — tentativas por etapa (`started`, `completed`, `failed`, `blocked`) com sessão, resumo e resultado.
- `tool_evidence` — eventos de ferramentas reais reportados pelo plugin (`tool.execute.after`) para verificação independente.

Estados permitidos: `planning`, `executing`, `blocked`, `completed`.

### Regras impostas pelo código

- **Dependências**: `startPlanStep` só aceita etapa `pendente` cujas `dependsOn` estejam `concluida` (`dependencia_pendente`).
- **Tentativas por etapa**: no máximo **3** falhas (`MAX_STEP_ATTEMPTS`). A 1ª falha retorna `executing`; a 2ª leva a execução a `planning` (revisão/replanejamento); a 3ª marca a etapa `bloqueada` e o run `blocked` (`limite_tentativas_atingido`).
- **Ciclos sem progresso**: no máximo **5** resultados não concluídos (`MAX_NO_PROGRESS_CYCLES`) levam a `blocked`. Conclusão de etapa zera o contador.
- **Lease exclusivo por sessão** (`plan_runs.lease_session_id/lease_expires_at`, TTL padrão 15 min, máximo 2h):
  - `acquirePlanLease` recusa outra sessão ativa com `plano_em_uso_por_outra_sessao`;
  - lease expirado pode ser retomado (takeover) por outra sessão;
  - `recordPlanResult` com `sessionID` de outra sessão é recusado;
  - `blocked`/`completed` liberam o lease.
- **Retomada**: ao consultar `nextPlanStep`/`GET /v1/plans/next`, o estado do run é garantido/criado (`ensurePlanRun`) e retornado em `run` para retomada após interrupção.
- **Auditoria**: eventos `plan.lease.acquired`, `plan.lease.released`, `plan.step.started`, `plan.run.state`, `plan.completed` no ledger Git local.

## 2. Verificação independente de evidências

`recordPlanResult` com `status=completed` não aceita mais apenas texto autodeclarado:

- **Testes**: `tests.passed=true` só é aceito se existir `tool_evidence` recente (depois do início da tentativa/etapa) de ferramenta de execução (`bash/shell/run/test/...`) com `status` não-erro e comando contendo o `tests.command` informado; senão `evidencia_de_teste_nao_verificada`.
- **Commit**: `commitSha` é validado no repositório do projeto com `git cat-file -e <sha>^{commit}` (`commit_nao_verificado`/`commit_sha_invalido`).
- **Slots**: `evidenceSlotIds` precisam existir no projeto e ter `tools_json`/`commands_json` não vazios.
- **Texto**: `evidence` textual sozinha é rejeitada (`evidencia_textual_nao_verificada`).
- O resultado registra `verifiedBy` (ex.: `tool_evidence:evd_...`, `git_commit:...`, `slots:...`).

### Captura de evidências no plugin

O hook `tool.execute.after` do plugin registra cada ferramenta (exceto `memory_*`) via `POST /v1/evidence` com sessão, tool, status, input e output. Subagentes também contribuem (rota permitida com token do daemon), permitindo validar o trabalho do Builder mesmo quando executado em sessão filha.

## 3. API, ferramentas e ações

- HTTP:
  - `POST /v1/plans/lease` `{ projectID, planID, sessionID, ttlMs? }`
  - `POST /v1/plans/release` `{ projectID, planID, sessionID }`
  - `POST /v1/plans/start` `{ projectID, planID, sessionID, stepID? }`
  - `POST /v1/evidence` (evidência de ferramenta; permitida com token do daemon)
  - `GET /v1/plans/next` agora inclui `run` (estado, tentativas, ciclos, lease)
  - `POST /v1/plans/result` aceita `sessionID` e aplica verificação/lease
- Tool `memory_plan`:
  - nova ação `start_step` (adquire/renova lease e inicia a próxima etapa pronta);
  - nova ação `release_lease`;
  - `next` mostra estado do run, tentativas/ciclos e lease;
  - `record_result` envia a sessão e devolve erro amigável quando a verificação falha.

## Verificação

- `memd/test/orchestration.test.ts` cobre lease exclusivo/expiração/takeover, bloqueio por dependência, verificação por ferramenta, commit/evidence textual rejeitada, conclusão do plano, limite de 3 tentativas e 5 ciclos sem progresso.
- `bun test`: 35 pass (14 arquivos); `tsc --noEmit` limpo; benchmarks A–G, long-task e CAAA passando.


## Critérios de aceite estruturados (`doneWhen`)

Cada etapa pode declarar critérios verificáveis em `plan_steps.done_when` (JSON), além do texto livre em `acceptance`.

Tipos suportados:

| `kind` | Campos | Verificação independente |
| --- | --- | --- |
| `test` | `command` | `tool_evidence` recente (após início da tentativa) de ferramenta de execução com status não-erro e comando contendo `command`; se `tests.passed === false` falha |
| `command` | `command` | mesmo critério de ferramenta para qualquer comando |
| `file_exists` | `path` | arquivo existe dentro do diretório do projeto (path traversal é rejeitado) |
| `file_content` | `path`, `pattern` | arquivo existe e regex `pattern` casa com o conteúdo |
| `commit` | `sha?` | commit (`criterion.sha` ou `input.commitSha`) validado por `git cat-file -e <sha>^{commit}` |
| `manual` | `id`/`description` | exige confirmação explícita em `manualConfirmations` (id, descrição ou `*`) |

Campos comuns: `id`, `description`, `required` (padrão `true`; opcional não bloqueia).

- `POST /v1/plans/verify` (`{ projectID, planID, stepID, tests?, evidence?, evidenceSlotIds?, commitSha?, manualConfirmations? }`) retorna `{ ok, results: [{ id, kind, description, required, ok, verifiedBy?, error? }], verifiedBy, missing }`.
- Tool `memory_plan` ação `verify_step` (somente leitura).
- `record_result` com `status=completed`:
  - se a etapa tem `doneWhen`, todos os critérios obrigatórios precisam passar; senão retorna `criterios_de_aceite_nao_atendidos:<ids>`;
  - se não tem `doneWhen`, mantém a verificação genérica anterior (ferramenta/commit/slots);
  - o `result_json` grava `criteria` (resultado por critério) e `verifiedBy`.
- Ao registrar o resultado, o `memd` também executa a atribuição de utilidade memória→outcome (ver [METACOGNICAO.md](METACOGNICAO.md)), sem alterar notas ou especializações.
- `doneWhen` é aceito na criação/adicao/atualização de etapas (`createPlan`, `addPlanStep`, `updatePlanStep`, `POST /v1/plans/step`, tool `memory_plan`), aparece em `PlanView`/`steps.json`/`plan.md` e na injeção da etapa atual (`Critérios: ...`).
- Cobertura: `memd/test/acceptance.test.ts` (validação critério a critério, path traversal, bloqueio de conclusão parcial, resultado persistido).


## Evidência vinculada à cópia de trabalho (P0-01)

- `project_workspaces` separa o `projectID` compartilhado (mesmo remoto Git) da cópia de trabalho (`workspace_id` derivado de `projectID` + diretório absoluto).
- `sessions`, `plan_step_attempts` e `tool_evidence` registram `workspace_id`; tentativas e evidências guardam `worktree_fingerprint` (HEAD + conteúdo dos arquivos relevantes, incluindo alterações sem commit).
- `verifyStepAcceptance`/`verifyPlanCompletionEvidence` só aceitam evidência do mesmo workspace da última tentativa, com `status === "completed"`, e verificam arquivos/commit no diretório efetivo da cópia.
- `recordPlanResult` rejeita resultado de sessão que não pertence à última tentativa (`tentativa_pertence_a_outra_sessao`) além do conflito de lease; relatório atrasado após takeover de lease não avança a execução.
- Evidências antigas com `workspace_id` vazio permanecem no histórico, mas não contam como validação atual até nova conferência.
- A saúde do Project Snapshot (`buildHealth`) também filtra evidências pelo workspace atual.
