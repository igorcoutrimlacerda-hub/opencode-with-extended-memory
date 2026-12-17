# Project Snapshot Engine (PSE) — Fase 1

> **Idioma:** [Português](SNAPSHOT.md) | [English](en/SNAPSHOT.md)

O snapshot é uma **fotografia determinística e derivada** do estado atual do projeto. Ele não é fonte de verdade concorrente: SQLite/ledger continuam sendo a base; o snapshot agrega resumo, saúde, progresso e ponteiros.

## O que a Fase 1 entrega

- **Gerador determinístico** (`memd/src/snapshot.ts`), sem LLM.
- **Snapshot executivo** (JSON + Markdown) e **snapshots de módulo**.
- **Seções versionadas por hash**: `identity`, `source`, `health`, `progress`, `work`, `memory`, `agents`, `modules`, `pointers`.
- **Incrementalidade**:
  - cada seção tem `hash`, `sourceVersion`, `updatedAt`, `reused`, `status`;
  - se o hash geral não mudou, nenhuma nova versão/linha é criada (`changed: false`);
  - seções inalteradas mantêm `updatedAt` e são marcadas `reused` na nova versão.
- **Saúde amarrada ao commit**: `health.tests` só é `passed/failed` se a evidência de ferramenta (`tool_evidence`) corresponder ao commit atual e a árvore não estiver suja; caso contrário fica `stale`/`unverified`. `tool_evidence` agora grava `branch` e `commit_sha` no momento da captura pelo plugin.
- **Persistência SQLite**:
  - `project_snapshots` (versão, snapshot_json, sections_json, hash, commit/branch/dirty, timestamps);
  - `module_snapshots` (por `project_id + module_path`, hash, snapshot_json);
  - `session_snapshot_state` (preparada para deduplicação de injeção na Fase 2).
- **API**:
  - `GET /v1/snapshot?projectID=...&level=executive|module&module=...`
  - `GET /v1/snapshot/markdown?projectID=...`
  - `POST /v1/snapshot/refresh` `{ projectID }` (rota de escrita protegida por capability)
- **Tool OpenCode**: `memory_snapshot` (`get`, `module`, `refresh`; `refresh` só Software Engineer com capability).
- **Comando**: `/memoria snapshot [atualizar]`.
- **Configuração**:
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

## Estrutura do snapshot executivo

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

A seção `agents` guarda as versões canônicas por papel (`agent_canonical_versions`); os focos dinâmicos ficam em `agent_states`/CAAA (por sessão) e não entram no hash do snapshot para evitar churn a cada turno.

Cada snapshot de módulo inclui responsabilidades (`summary`), dependências (`imports`, `external`, `dependents`), interfaces (`symbols`, `files`), `tests`, `commands`, `knownIssues` (tarefas abertas relacionadas) e ponteiros (`snapshot/modules/<slug>.snapshot.json`).

## Fase 2 — ledger, refresh automático e injeção

Implementado:

- **Espelho no ledger Git local**: `flushProjectLedger` grava/atualiza `snapshot/project.snapshot.json`, `snapshot/project.snapshot.md` e `snapshot/modules/<slug>.snapshot.json` a partir do SQLite, remove módulos obsoletos e registra o evento `snapshot.updated` (com `version`, `hash`, `changedSections` e `source`).
- **Refresh automático**: job `snapshot_refresh` com debounce (`snapshot.refreshDebounceMs`) enfileirado após mutações de plano/etapa/checkpoint/resultado (`recordPlanResult`), notas (`saveVerifiedNote`, forget/archive/purge), tarefas, refresh de mapa, `sleep` e fim de turno. O worker executa `buildProjectSnapshot`; se nada mudou, não cria versão/evento.
- **Injeção compacta**:
  - `inject.ts` inclui a seção `Snapshot do projeto` no **adendo dinâmico** (nunca no prefixo estável), com recortes por papel:
    - Software Engineer: objetivo, plano/etapa, próxima ação, checkpoint, bloqueios, tarefas e ponteiros;
    - Planner: objetivo, meta/aceite/riscos do plano, etapa/aceite, bloqueios, módulos e ponteiros de arquitetura/plano;
    - Builder: etapa atual, aceite, arquivos, módulos, último teste e alerta de working tree sujo.
  - Orçamento: `snapshot.executiveTokens` (padrão 420; compacto limitado a 220) e `snapshot.compactTokens` (padrão 220; compacto limitado a 140).
  - **Deduplicação por sessão**: `session_snapshot_state` grava a versão já injetada e o `turn_count`; a seção é reinjetada quando o snapshot muda de versão, no primeiro turno, quando `forceSnapshot` é solicitado (hook de compactação do OpenCode) ou quando `snapshot.reinjectAfterTurns` (padrão 25) é atingido — preservando o prefixo estável/cache entre esses eventos.
  - Config padrão agora tem `snapshot.includeInInject: true`.

## Fase 3 — benchmark dedicado

`bench/snapshot.ts` (`bun run bench:snapshot`) mede deterministicamente, em diretório temporário e sem LLM:

- **retomada após interrupção**: nova sessão recebe o snapshot com etapa/checkpoint/próxima ação e retoma o trabalho;
- **deduplicação por sessão**: segunda injeção na mesma sessão e mesma versão não repete a seção; nova versão reinjeta;
- **prefixo estável**: hash do bloco estável permanece igual ao mudar a versão do snapshot;
- **recortes por papel**: Builder recebe etapa/aceite/arquivos (sem ponteiros); Planner recebe objetivo/riscos/módulos (sem último teste);
- **incrementalidade**: segunda geração sem mudanças retorna `changed:false`; mudança de checkpoint gera nova versão reutilizando `identity` (mesmo `updatedAt`);
- **invalidação**: novo commit e working tree sujo tornam `health.tests = stale`;
- **tokens**: tamanho do snapshot executivo e dos recortes compactos dentro dos orçamentos;
- **espelho Git**: `snapshot/project.snapshot.json`, `.md` e módulos presentes no commit do ledger.

Resumo LLM opcional do snapshot permanece fora de escopo (nunca substituindo dados verificáveis).

## Verificação

- `memd/test/snapshot.test.ts`: determinismo/idempotência (`changed:false` sem nova versão), reutilização de seção (`reused`), mudança de checkpoint gera v2 preservando `identity`, novo commit invalida testes (`stale`), working tree sujo invalida testes, snapshots de módulo com dependências/símbolos/knownIssues, endpoints GET snapshot/markdown e POST refresh exigindo capability.
- `memd/test/snapshot-phase2.test.ts`: espelho dos arquivos no ledger Git + `snapshot.updated`, job `snapshot_refresh` após mutações, injeção por papel (SE/Planner/Builder), deduplicação por sessão, reinjeção em nova versão e preservação do hash do prefixo estável.
