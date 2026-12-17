# Formato do plano versionado (`plan.md` + `steps.json`)

> **Idioma:** [Português](PLANO.md) | [English](en/PLANO.md)

Cada plano do projeto vive no SQLite (`plans` + `plan_steps`) e é espelhado pelo `memd` em um repositório git **local e separado por projeto**: `~/.memd/repos/<projectID>/`. O SQLite é a fonte operacional (injeção, busca, edição); o git é o histórico imutável/auditável.

## Onde ficam os arquivos

```text
~/.memd/repos/<projectID>/
  README.md
  project.json
  events/YYYY-MM-DD/<timestamp>-<event_id>.json   # append-only: cada passo/decisão/transição
  notes/<note_id>.json
  tasks/<task_id>.json
  episodes/<episode_id>.json
  plans/<plan_id>/plan.md                         # humano
  plans/<plan_id>/steps.json                      # máquina + ponteiros
```

Commits são agrupados por projeto com debounce (`git.commitDelayMs`, padrão 2000 ms) em eventos significativos (`note.created`, `note.updated`, `note.forgotten`, `task.created`, `task.updated`, `episode.created`, `episode.consolidated`, `plan.created`, `plan.updated`, `plan.step.created`, `plan.step.updated`, `plan.checkpoint`, `plan.step.started`, `plan.step.result`, `plan.run.state`, `plan.lease.acquired`, `plan.lease.released`, `plan.completed`, `map.updated`, `snapshot.updated`, `note.specialization.promoted`, `note.specialization.blocked`, `sleep.completed`, `ledger.snapshot`).

## `plan.md` (formato humano)

```markdown
# Plano: Implementar o ledger git

- **ID:** plan_...
- **Projeto:** prj_...
- **Status:** ativo
- **Criado em:** 2026-12-15T...
- **Atualizado em:** 2026-12-15T...

## Objetivo

Implementar o repositório git de memória por projeto e o plano versionado.

## Escopo

Memd + plugin + esquema SQLite + estoque local `~/.memd/repos/<prj>`.

## Critérios de aceite

Commits criados por evento, plan.md e steps.json presentes, testes passando.

## Checkpoint atual

Schema e fila de eventos prontos; espelho do plano em andamento.

- **Etapa atual:** Espelhar o plano no git (fazendo)
- **Próxima etapa:** (nenhuma)

## Etapas

### 1. [concluida] Criar schema e fila

- **ID:** step_...
- **Descrição:** Tabelas, eventos e opções de configuração.
- **Depende de:** (nada)
- **Critério de aceite:** testes de unidade passando.
- **Ponteiros:** (nenhum)

### 2. [fazendo] Espelhar o plano no git

- **ID:** step_...
- **Descrição:** Escrever plan.md e steps.json no repositório local.
- **Depende de:** step_...
- **Critério de aceite:** arquivos presentes no commit.
- **Ponteiros:** notas: note_... | turnos: slot_... | arquivos: memd/src/ledger.ts | commit: abc123

## Riscos e rollback

- Não commitar segredos no repositório do projeto.
```

## `steps.json` (formato máquina + ponteiros)

```json
{
  "planId": "plan_...",
  "projectId": "prj_...",
  "sessionId": "ses_...",
  "title": "Implementar o ledger git",
  "status": "ativo",
  "goal": "Implementar o repositório git de memória por projeto e o plano versionado.",
  "scope": "...",
  "acceptance": "...",
  "checkpoint": "Schema e fila de eventos prontos; espelho do plano em andamento.",
  "currentStepId": "step_...",
  "risks": ["Não commitar segredos no repositório do projeto."],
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
      "title": "Criar schema e fila",
      "description": "Tabelas, eventos e opções de configuração.",
      "status": "concluida",
      "dependsOn": [],
      "acceptance": "testes de unidade passando.",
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

Estados de plano: `ativo`, `concluido`, `abandonado`. Estados de etapa: `pendente`, `fazendo`, `bloqueada`, `concluida`.

Ponteiros de etapa: `noteIds` (notas da memória), `slotIds` (turnos), `files` (arquivos do projeto), `commitSha` (commit do projeto). O commit do snapshot do plano/ledger fica em `plans.git_commit_sha`/`ledger_links` no SQLite; `steps.json` não pode conter o SHA do próprio commit que o contém (autorreferência), então ele é atualizado no banco a cada commit.

## Como usar

- Ferramenta do agente: `memory_plan` (`list`, `get`, `next`, `create`, `update`, `add_step`, `update_step`, `checkpoint`, `start_step`, `release_lease`, `record_result`).
- Comandos: `/memoria plano`, `/memoria plano ver <planID>`, `/memoria git`.
- HTTP: `GET /v1/plans?projectID=...`, `GET /v1/plans/next`, `POST /v1/plans`, `/v1/plans/update`, `/v1/plans/step`, `/v1/plans/checkpoint`, `/v1/plans/lease`, `/v1/plans/release`, `/v1/plans/start`, `/v1/plans/verify`, `/v1/plans/result`, `/v1/evidence`; ledger em `GET /v1/ledger` e `POST /v1/ledger/commit`.
- Ao iniciar um turno com plano ativo, o adendo dinâmico inclui um resumo curto (`Plano ativo`, objetivo, etapa atual, aceite da etapa, checkpoint, próxima etapa) limitado por `injection.planTokens` (padrão 180 tokens).


## Máquina de estados e verificação (P1)

- `plan_runs`/`plan_step_attempts` impõem: dependências, lease exclusivo por sessão, limite de 3 tentativas/etapa e 5 ciclos sem progresso; `next` retorna `run` (estado, tentativas, ciclos, lease).
- `record_result` com `status=completed` exige evidência independente: `tool_evidence` recente de teste/ferramenta compatível, `commitSha` validado por `git cat-file`, ou slots com ferramentas; texto puro é rejeitado.
- Etapas podem declarar critérios estruturados `doneWhen` (`test`, `command`, `file_exists`, `file_content`, `commit`, `manual`), verificados individualmente por `POST /v1/plans/verify` / `memory_plan action=verify_step` e exigidos no `record_result` (`result.criteria`).
- O Planner deve incluir `doneWhen` em etapas que alteram código; planos antigos sem critérios continuam legíveis, mas exigem complementação quando o aceite for insuficiente para provar a mudança.
- Detalhes em [ORQUESTRACAO.md](ORQUESTRACAO.md).
