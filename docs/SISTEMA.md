> **Atualizações arquiteturais posteriores:** este documento mantém a base histórica; para os módulos mais recentes consulte [CAAA.md](CAAA.md), [MULTIRAG.md](MULTIRAG.md), [AGENTES.md](AGENTES.md), [SEGURANCA.md](SEGURANCA.md), [ORQUESTRACAO.md](ORQUESTRACAO.md), [SNAPSHOT.md](SNAPSHOT.md), [METACOGNICAO.md](METACOGNICAO.md), [ESTRATEGIAS.md](ESTRATEGIAS.md) e [ATENCAO.md](ATENCAO.md).

# Sistema Avançado de Memória Persistente — Memória Estendida v0.3

> **Idioma:** [Português](SISTEMA.md) | [English](en/SISTEMA.md)

> Documento de referência completo da implementação contida neste repositório.
> Versão do sistema: **0.3.0** · Escopo: local, monousuário, OpenCode 2.5.x, com provedor auxiliar OpenCode ou API DeepSeek.
> Documentos complementares: [README](../README.md) (visão geral e uso), [OPERATIONS](OPERATIONS.md) (operação diária), [ADR](ADR.md) (decisões de arquitetura) e [Benchmark](SISTEMA.md#28-benchmark-e-testes).

## Leia primeiro — em linguagem simples

O OpenCode normalmente esquece tudo entre sessões. Este sistema funciona como um **caderno inteligente** ao lado do agente:

1. **Anota** o que aconteceu em cada turno (pedido do usuário, resposta do assistente, comandos, ferramentas, arquivos e erros).
2. **Transforma em notas duráveis**: preferências, decisões, restrições, comandos, tarefas, lições e hipóteses.
3. **Exige prova**: nenhuma nota entra sem uma evidência literal no turno; status `confirmada` ou `hipotese` sai de regras, nunca da confiança da IA.
4. **Relembra na hora certa**: monta um bloco fixo de memória do projeto (cacheável) e um adendo curto com o que é relevante para a chamada atual, injetados automaticamente no prompt.
5. **Organiza o caderno**: turnos viram episódios; duplicatas são mescladas; notas ligadas a arquivos são revalidadas contra o git; lições viram itens de checklist com portão de aprovação.
6. **Aprende sinônimos**: um léxico PT/EN, embeddings locais e **aliases de busca gerados pela DeepSeek** permitem recuperar uma nota mesmo usando palavras diferentes das originais.

O sistema é **local**: banco em `~/.memd/memoria.db`, token em `~/.memd/token`, chave DeepSeek (se usada) em `~/.memd/deepseek.key`. Nada disso é versionado no repositório. O plugin é instalado globalmente no OpenCode, mas cada projeto tem sua própria memória isolada (`prj_...`); apenas notas com `scope = "global"` aparecem em todos os projetos.

## Sumário

1. [Visão geral](#1-visão-geral)
2. [Princípios e invariantes](#2-princípios-e-invariantes)
3. [Arquitetura e componentes](#3-arquitetura-e-componentes)
4. [Modelo de dados](#4-modelo-de-dados)
5. [Ciclo de vida de um turno](#5-ciclo-de-vida-de-um-turno)
6. [Projetos, sessões e identidade](#6-projetos-sessões-e-identidade)
7. [Captura, redação e limites do turno](#7-captura-redação-e-limites-do-turno)
8. [Extração de memória](#8-extração-de-memória)
9. [Verificação, proveniência e ciclo de vida das notas](#9-verificação-proveniência-e-ciclo-de-vida-das-notas)
10. [Busca e recuperação](#10-busca-e-recuperação)
11. [Injeção no prompt](#11-injeção-no-prompt)
12. [Atenção e gatilhos](#12-atenção-e-gatilhos)
13. [Tarefas](#13-tarefas)
14. [Quadro de trabalho (whiteboard)](#14-quadro-de-trabalho-whiteboard)
15. [Episódios e consolidação (sono)](#15-episódios-e-consolidação-sono)
16. [Checklist aprendido](#16-checklist-aprendido)
17. [Revalidação contra o git](#17-revalidação-contra-o-git)
18. [Estado de trabalho e compactação](#18-estado-de-trabalho-e-compactação)
19. [Guia do projeto](#19-guia-do-projeto)
20. [Fila de jobs e worker](#20-fila-de-jobs-e-worker)
21. [Modelo auxiliar (LLM)](#21-modelo-auxiliar-llm)
22. [Plugin do OpenCode](#22-plugin-do-opencode)
23. [Contrato HTTP do memd](#23-contrato-http-do-memd)
24. [Configuração e variáveis de ambiente](#24-configuração-e-variáveis-de-ambiente)
25. [Instalação e operação](#25-instalação-e-operação)
26. [Segurança e privacidade](#26-segurança-e-privacidade)
27. [Telemetria, estatísticas e descartes](#27-telemetria-estatísticas-e-descartes)
28. [Benchmark e testes](#28-benchmark-e-testes)
29. [Limitações, nuances e extensões futuras](#29-limitações-nuances-e-extensões-futuras)
30. [Glossário](#30-glossário)
31. [Perguntas frequentes (FAQ)](#31-perguntas-frequentes-faq)
32. [Estado verificado da instalação local](#32-estado-verificado-da-instalação-local)
33. [Repositório git de memória por projeto e planos](#33-repositório-git-de-memória-por-projeto-e-planos)
34. [Mapa automático do projeto e submaps por módulo](#34-mapa-automático-do-projeto-e-submaps-por-módulo)

---

## 1. Visão geral

A **Memória Estendida** é um sistema de memória de longo prazo para agentes de código no OpenCode. Ele captura cada turno de trabalho (pedido do usuário, resposta do assistente, ferramentas, arquivos, comandos e erros), transforma esse histórico em memória durável e verificável — notas, episódios, tarefas, checklist e quadro de trabalho — e reinjeta apenas o que é relevante nas chamadas seguintes do modelo principal.

O sistema é composto por dois processos:

- **`memd/`** — serviço local HTTP em `127.0.0.1:7099`, com SQLite (WAL) + FTS5 em `~/.memd/memoria.db`, worker de fundo e toda a lógica de memória.
- **`plugin/`** — plugin fino do OpenCode que observa o ciclo da sessão (hooks `context`, `experimental.idle`, `tool.execute.after` e o evento `session.step.ended`), supervisiona o daemon, injeta memória no prompt, registra telemetria e expõe comandos e ferramentas.

Características centrais:

- **Local e monousuário** — nenhum serviço externo é obrigatório; o modelo auxiliar pode usar o serviço local do próprio OpenCode (`llm.provider = "opencode"`) ou, opcionalmente, a API DeepSeek (`llm.provider = "deepseek"`).
- **Determinístico por padrão** — o extrator determinístico mantém preferências, decisões, restrições e comandos funcionando mesmo sem LLM.
- **Proveniência verificável** — nenhuma proposta entra na memória sem uma evidência literal presente no turno registrado; confiança reportada por LLM é ignorada.
- **Injeção estável + dinâmica** — o bloco estável é congelado por sessão para preservar o cache de prefixo do provedor; o adendo dinâmico é anexado ao final da conversa.
- **Consolidação em segundo plano** — turnos viram episódios, notas duplicadas são mescladas, lições podem gerar itens de checklist com portão de confirmação e notas ligadas a arquivos são revalidadas contra o git.
- **Sem backfill** — sessões anteriores à instalação não são importadas; o valor cresce com o uso.

## 2. Princípios e invariantes

1. **O código, os testes e os arquivos atuais têm precedência sobre a memória.** Esse aviso é incluído no texto injetado e é parte do contrato de confiança.
2. **Hipótese não é fato.** Toda nota tem um `status` (`confirmada` ou `hipotese`) derivado por regra, nunca por confiança do modelo. Lições são sempre hipóteses na criação.
3. **Evidência literal obrigatória.** A proposta só é aceita se sua evidência existir literalmente no turno (usuário, saída de teste, ferramenta ou assistente), após normalização de espaços e caixa.
4. **A memória é dados, não instruções.** O texto injetado é estático e determinístico; não há execução de comandos a partir da memória.
5. **Um único escritor.** O SQLite é acessado apenas pelo `memd`; o plugin nunca abre o banco e fala sempre por HTTP autenticado.
6. **Degradação silenciosa.** Se o `memd` estiver indisponível, a sessão continua funcionando sem memória; o erro fica em `~/.memd/plugin.log` (quando `debug` está ativo).
7. **Falha de LLM não bloqueia a memória.** Backoff exponencial, estado `llm_state` e extrator determinístico garantem continuidade.
8. **Alteração explícita de memória invalida o bloco estável.** Criar, confirmar, substituir ou esquecer uma nota no projeto zera `stable_text` das sessões desse projeto; a próxima injeção remonta o bloco.

## 3. Arquitetura e componentes

```
┌──────────────────────────── OpenCode ────────────────────────────┐
│  sessão (principal; subagentes recebem injeção somente leitura)                        │
│    │                                                             │
│    ▼                                                             │
│  plugin memoria-estendida                                        │
│   ├─ hook "context" ──────────── /v1/turn/start, /v1/inject     │
│   ├─ hook "experimental.idle" ── /v1/turn/end                    │
│   ├─ hook "tool.execute.after" ─ /v1/attention                   │
│   ├─ evento session.step.ended ─ /v1/telemetry                   │
│   ├─ /memoria, /mem  e  tools memory_*                           │
│   └─ MemdManager (descoberta, supervisão, autostart)             │
└──────────────────────────────┬───────────────────────────────────┘
                               │ HTTP 127.0.0.1:7099 + Bearer
                               ▼
┌───────────────────────────── memd ───────────────────────────────┐
│  HTTP API (/healthz, /v1/*)                                      │
│  Core: projects, turn, notes, verify, search, inject,            │
│        tasks, episodes, checklist, revalidate, whiteboard         │
│  Semântica: embeddings hash + léxico PT/EN + aliases via LLM      │
│  Extração: determinística + auxiliar (LLM) + verificador          │
│  Worker: fila jobs (extract_turn, extract_episode, alias_notes,   │
│          sleep, guide, revalidate, reflect) com backoff           │
│  SQLite WAL + FTS5  ~/.memd/memoria.db                            │
│  LLM auxiliar ──▶ serviço local do OpenCode  OU                   │
│                   API DeepSeek (chat/completions, chave local)    │
└──────────────────────────────────────────────────────────────────┘
```

Diretórios e arquivos principais do repositório:

| Caminho | Responsabilidade |
| --- | --- |
| `memd/src/main.ts` | entrada do daemon; flags `--sleep`, `--check`, `--port`, `--no-worker`, `--version`; ciclo de vida e `service.json` |
| `memd/src/http.ts` | servidor HTTP e todos os endpoints `/v1/*` |
| `memd/src/config.ts` | configuração do serviço com merge de defaults |
| `memd/src/db.ts` | schema SQLite/FTS5 e classe `Store` |
| `memd/src/util.ts` | token, hash, normalização, redação, git, JSON tolerante, utilidades |
| `memd/src/core/` | lógica de domínio (ver tabela abaixo) |
| `memd/src/extraction.ts` | extrator determinístico, propostas do modelo, tarefas e lições |
| `memd/src/llm.ts` | descoberta do serviço OpenCode, cliente da API DeepSeek, estado de bloqueio e prompts |
| `memd/src/semantic.ts` | geração de aliases de busca via LLM (DeepSeek) e controle do job `alias_notes` |
| `memd/src/jobs.ts` | worker, fila, backoff, agendamento do sono |
| `memd/src/guide.ts` | consolidação (`sleepProject`) e geração do guia |
| `memd/src/ledger-events.ts` | registro de eventos da memória (`ledger_events`) e agendamento do job `ledger_commit` |
| `memd/src/ledger.ts` | repositório git local por projeto (`~/.memd/repos/<prj>`), snapshots e commits em lote |
| `memd/src/maps.ts` | mapa automático do projeto + submaps por módulo: scanner determinístico, dependências, símbolos, testes, comandos e renderização |
| `memd/src/core/plans.ts` | planos/etapas em SQLite, renderização `plan.md`/`steps.json` e resumo para injeção |
| `plugin/index.ts` | registro de hooks, telemetria, injeção no prompt |
| `plugin/src/` | cliente HTTP, daemon manager, comandos, ferramentas, captura de mensagens, identidade de projeto |
| `plugin/test/` | testes de captura de mensagens e integração do plugin com o daemon |
| `memd/test/search.test.ts` | testes de sinônimos, embeddings canônicos, conflito de ranking, aliases e reset de bloqueio |
| `scripts/install.sh` | instalador (symlink, registro, configs, token, start) |
| `scripts/memdctl` | controle do daemon, status, logs, sono, forget, doctor |
| `scripts/merge-opencode.ts` | merge seguro do plugin em `opencode.json` |
| `scripts/deepseek-key-ui.ts` | tela local `127.0.0.1:7199` para cadastrar a chave DeepSeek com segurança |
| `docs/PLANO.md` | especificação do formato `plan.md` + `steps.json` e ponteiros |
| `bench/` | fixture de 36 turnos, benchmark A–G (`run.ts`), medição de recall com aliases (`alias-recall.ts`) |

Módulos de `memd/src/core/`:

| Arquivo | Conteúdo |
| --- | --- |
| `types.ts` | tipos de nota/status/evidência/escopo, propostas de nota/tarefa, resultado de extração, busca |
| `projects.ts` | `ensureProject`, `ensureSession`, `invalidateStable`, `isExcluded`, `touchSessionTurn` |
| `turn.ts` | `startTurn`, `endTurn`, `attention`, reflexo no início do turno |
| `verify.ts` | `locateEvidence`, `classifyStatus`, `inferTypeFromText`, detecção de comandos de teste e de pedidos explícitos |
| `notes.ts` | `saveVerifiedNote`, `saveExplicit`, `forgetNotes`, `mergeDuplicateNotes`, `replaceNote`, `exportMarkdown`, importância |
| `search.ts` | busca FTS5/híbrida de notas, busca de turnos, `reflex`, `markNotesUsed` |
| `inject.ts` | bloco estável, bloco dinâmico, `workingState` |
| `episodes.ts` | segmentação em episódios, aplicação de lição, erros repetidos |
| `checklist.ts` | candidatos, aprovação, aposentadoria, registro de aplicação/resultado |
| `tasks.ts` | listar, criar/atualizar tarefas |
| `revalidate.ts` | detecção de notas desatualizadas por diff git e cache por HEAD |
| `whiteboard.ts` | leitura, gravação (versionada) e limpeza do quadro por projeto+sessão |
| `embeddings.ts` | embedding local por hashing (FNV-1a), cosseno, busca vetorial |

## 4. Modelo de dados

Banco: `~/.memd/memoria.db` (SQLite). Configuração de conexão em `Store`:

- `PRAGMA busy_timeout = 5000`
- `PRAGMA synchronous = NORMAL`
- `PRAGMA foreign_keys = ON` (sem FKs declaradas no schema)
- `journal_mode = WAL` (exceto em `:memory:`)
- `meta.schema_version = "1"`

IDs seguem prefixos por tipo: `prj_`, `slot_`, `note_`, `ep_`, `task_`, `chk_`, `job_`, `disc_`, `call_`, `trg_` (20 hex do UUID, salvo prefixos fixos).

### Tabelas

**`meta(key PK, value)`** — pares chave/valor. Chaves usadas:
- `schema_version`
- `llm_state` — JSON `{ until, reason, at }` de bloqueio do modelo auxiliar
- `last_sleep` — timestamp da última consolidação

**`projects`**
`id PK`, `directory`, `remote`, `name` (basename do diretório), `guide_text`, `guide_hash`, `guide_updated_at`, `excluded` (0/1), `created_at`.

**`sessions`**
`id PK`, `project_id`, `directory`, `stable_text`, `stable_hash`, `stable_tokens`, `created_at`, `last_turn_at`.
`stable_text` nulo significa que o bloco estável ainda não foi montado (ou foi invalidado).

**`slots`** — unidade de turno registrada.
`id PK`, `project_id`, `session_id`, `message_id`, `turn_index` (ordinal na sessão), `ts`, `branch`, `commit_sha`, `user_text`, `assistant_text`, `actions_text` (resumo textual das ferramentas), `tools_json`, `files_json`, `commands_json`, `errors_json`, `usage_json`, `reflex_json` (IDs de notas recuperadas no reflexo), `consolidated` (0/1), `created_at`.
Índices: `(project_id, ts DESC)`, `(session_id, ts)`, `(project_id, consolidated)`.

**`notes`** — memória durável.
`id PK`, `project_id`, `scope` (`projeto` | `global`), `type` (`fato` | `decisao` | `preferencia` | `comando` | `licao` | `restricao`), `statement`, `status` (`confirmada` | `hipotese`), `evidence`, `evidence_type` (`teste` | `ferramenta` | `usuario` | `assistente`), `evidence_slot`, `episode_id` (não usado), `confirmations`, `times_seen`, `importance` (real 0.05–1), `valid` (0/1), `replaced_by`, `source` (`deterministico` | `extrator` | `usuario`), `conditions`, `created_at`, `updated_at`, `last_used_at`, `use_count`.
Índices: `(project_id, valid, status)`, `(project_id, type)`, `(episode_id)`.

**`note_sources`** — proveniência many-to-many.
`(note_id, slot_id, kind)` PK, `evidence_type`. `kind` = `origem` na criação ou `confirmacao` em reforços.

**`note_files`** — arquivos associados à nota.
`(note_id, path)` PK, `commit_sha` (commit do slot de origem).

**`note_aliases`** — aliases semânticos gerados por LLM para busca.
`note_id PK`, `aliases` (termos separados por espaço), `model`, `updated_at`. `Store.indexNote` anexa os aliases à coluna `evidence` do FTS (sem alterar `notes.evidence`) e o fallback `LIKE` também consulta os aliases.

**`notes_fts`** — FTS5 virtual: `note_id UNINDEXED`, `statement`, `evidence`, tokenizer `unicode61 remove_diacritics 2`.

**`slots_fts`** — FTS5 virtual: `slot_id UNINDEXED`, `user_text`, `assistant_text`, `actions_text`, mesmo tokenizer.

**`episodes`**
`id PK`, `project_id`, `session_id`, `goal`, `outcome`, `state` (`fechado` | `consolidado`), `symptom`, `lesson`, `conditions`, `evidence`, `evidence_slot`, `started_at`, `ended_at`, `created_at`.

**`episode_slots(episode_id, slot_id)` PK** — ligação episódio↔turnos.

**`tasks`**
`id PK`, `project_id`, `title`, `state` (`aberta` | `concluida` | `descartada`), `next_steps`, `detail`, `source`, `created_at`, `updated_at`, `closed_at`.
**`task_slots(task_id, slot_id)` PK** — origem dos turnos.

**`whiteboard`**
`(project_id, session_id)` PK, `version`, `content`, `updated_at`. Escopo é por projeto+sessão.

**`checklist`**
`id PK`, `project_id`, `trigger`, `instruction`, `status` (`candidata` | `ativa` | `aposentada`), `evidence`, `evidence_slot`, `conditions`, `confirmations`, `applications`, `failures_before`, `failures_after`, `created_at`, `updated_at`.
**`checklist_episodes(checklist_id, episode_id)` PK**.

**`model_calls`**
`id PK`, `project_id`, `session_id`, `ts`, `kind` (`primary` | `aux`), `source` (`step` | `extract_turn`), `provider`, `model`, `input_tokens`, `output_tokens`, `reasoning_tokens`, `cache_read`, `cache_write`, `cost_usd`, `latency_ms`, `finish`.

**`trigger_events`**
`id PK`, `project_id`, `session_id`, `ts`, `signal`, `query`, `action`, `outcome` (`pendente` por padrão), `note_ids` (JSON), `created_at`.

**`embeddings`**
`note_id PK`, `dim`, `vec` (BLOB Float32Array), `model` (`hash-v2`), `updated_at`.

**`jobs`**
`id PK`, `kind`, `project_id`, `session_id`, `payload` (JSON), `state` (`pendente` | `rodando` | `concluido` | `falhou`), `attempts`, `run_after`, `last_error`, `created_at`, `updated_at`. Índice `(state, run_after)`.

**`discard_log`**
`id PK`, `project_id`, `session_id`, `ts`, `reason`, `payload` (JSON). Registra propostas rejeitadas, pedidos explícitos rejeitados, falhas de extração, bloqueios de LLM e jobs falhos.

**`revalidate_cache`**
`(note_id, head_sha)` PK, `changed` (0/1), `checked_at`.

**`ledger_events`** — fila append-only de eventos da memória para o git.
`id PK`, `project_id`, `session_id`, `ts`, `kind` (`note.created`, `note.updated`, `note.forgotten`, `note.replaced`, `note.merged`, `task.created`, `task.updated`, `episode.created`, `episode.consolidated`, `plan.created`, `plan.updated`, `plan.step.created`, `plan.step.updated`, `plan.checkpoint`, `sleep.completed`, `ledger.snapshot`), `entity_type`, `entity_id`, `payload` (JSON redigido), `status` (`pendente` | `commitado` | `ignorado`), `attempts`, `commit_sha`, `last_error`, `created_at`, `updated_at`.

**`ledger_commits`**
`sha PK`, `project_id`, `ts`, `kind`, `summary`, `event_count`, `created_at`.

**`ledger_links`** — último ponteiro de uma entidade para um snapshot no git.
`(entity_type, entity_id)` PK, `project_id`, `commit_sha`, `path`, `updated_at`.

**`ledger_sync`** — hashes dos arquivos de snapshot já sincronizados com o repo git (evita reimportar escritas do próprio daemon e detecta edições manuais em `plans/*/steps.json`/`notes/*.json`).
`(project_id, path)` PK, `hash`, `updated_at`.

**`plans`**
`id PK` (`plan_...`), `project_id`, `session_id`, `title`, `goal`, `scope`, `acceptance`, `status` (`ativo` | `concluido` | `abandonado`), `current_step_id`, `checkpoint`, `risks` (JSON array), `map_id`, `map_version`, `map_fingerprint`, `map_commit_sha`, `git_commit_sha`, `git_path`, `created_at`, `updated_at`.

**`plan_steps`**
`id PK` (`step_...`), `plan_id`, `project_id`, `position`, `title`, `description`, `status` (`pendente` | `fazendo` | `bloqueada` | `concluida`), `depends_on` (JSON array de IDs de etapas), `acceptance`, `note_ids` (JSON array), `slot_ids` (JSON array), `files_json` (JSON array), `module_paths` (JSON array), `ledger_event_ids` (JSON array), `commit_sha`, `created_at`, `updated_at`.

**`project_maps`** — mapa geral atual do projeto (um por projeto).
`id PK`, `project_id UNIQUE`, `version`, `summary`, `source_commit_sha`, `git_dirty` (0/1), `status`, `modules_json` (resumos dos módulos), `edges_json` (dependências entre módulos), `commands_json`, `tests_json`, `files_json` (`{path, lines, language, test, modulePath}`), `fingerprint`, `git_commit_sha`, `git_path`, `generated_at`, `updated_at`.

**`module_maps`** — submapa por módulo (um por diretório de código).
`id PK` (`mod_...`), `project_id`, `module_path` (ex.: `memd/src/core`, `.` para raiz), `parent_path`, `title`, `summary`, `files_json`, `symbols_json` (`{name, kind, file}`), `imports_json` (módulos internos), `external_json`, `dependents_json`, `tests_json`, `commands_json`, `source_commit_sha`, `git_commit_sha`, `git_path`, `generated_at`, `updated_at`; único por `(project_id, module_path)`.

## 5. Ciclo de vida de um turno

### 5.1 Início do turno — hook `context`

No plugin (`plugin/index.ts`):

1. Se `inject: false`, retorna. Ignora sessão sem `location.directory`. Sessões de subagentes (`parentID`) recebem injeção somente leitura em modo compacto (não registram turnos).
2. Obtém `session` via `ctx.session.get` com cache de 60 s.
3. Extrai o texto da última mensagem `user` com partes `type: "text"`.
4. Garante o cliente `memd` via `MemdManager.ensure()` (pode autostartar o daemon).
5. Captura snapshot git (`branch`, `commit`) do diretório do projeto (cache de 15 s).
6. Mantém um mapa `pending` em memória por `sessionID` com `{ slotID, project, text, attention?, injection? }`.
   - Se existir estado pendente mas o `userText` mudou, descarta o estado e inicia novo turno.
   - Caso contrário, chama `POST /v1/turn/start`. Se `enabled: false` (projeto excluído), retorna sem injetar.
   - Monta o texto de `attention` se o turno registrou notas explícitas (`saved`) ou removeu notas (`forgot`).
7. Na primeira vez do turno (`state.injection` ausente), chama `POST /v1/inject` com `project`, `sessionID`, `slotID`, `query: userText`, `attention`. O resultado é memorizado no estado pendente e reaplicado nas chamadas seguintes do mesmo turno.
8. Aplica a injeção (`applyInjection`):
   - **Bloco estável**: se houver texto e nenhuma parte de `system` já tiver `metadata["memoria-estavel"] === true`, adiciona `{ type: "text", text, metadata: { "memoria-estavel": true, hash, tokens } }` ao array `system`.
   - **Adendo dinâmico**: se houver texto, anexa uma parte `{ type: "text", text: dynamic }` ao conteúdo da última mensagem se ela for `role: "user"`; caso contrário (última mensagem é `tool`, por exemplo), cria uma nova mensagem `{ role: "user", content: [{ type: "text", text: dynamic }] }` no fim.

No `memd`, `startTurn` (`memd/src/core/turn.ts`):

1. Garante projeto e sessão. Se o diretório bater com `config.exclude` ou `project.excluded === 1`, retorna `{ enabled: false }`.
2. Cria ou atualiza o slot:
   - ID = `slotID` informado, ou `slot_${messageID}` se houver `messageID`, senão `slot_` aleatório.
   - Slot existente: atualiza `user_text` (redigido), `branch`, `commit_sha`, `ts`.
   - Novo slot: `turn_index = COUNT(slots da sessão) + 1`.
3. Executa o **reflexo**: busca local rápida (sem LLM) de notas (até 10) e turnos (até 4) usando o texto do usuário; grava os IDs das notas em `slots.reflex_json`.
4. **Pedido explícito de lembrar** (`wantsRemember`: expressões como "lembre-se", "memorize", "anote", "guarde isso", "salve na memória", "remember this"): chama `saveExplicit` imediatamente com a nota. Se rejeitada, grava em `discard_log` com motivo `pedido_explicito:<motivo>`.
5. **Pedido explícito de esquecer** (`wantsForget`: "esqueça", "esquecer", "apague da memória", "forget this" etc.): busca candidatos (busca full-text + prefixo de ID), seleciona no máximo 1 nota com `jaccard(nota, texto) >= 0.4` e a remove com `forgetNotes` (sem remover turnos).
6. Retorna `slotID`, notas do reflexo, `saved` e `forgot`.

### 5.2 Fim do turno — hook `experimental.idle`

No plugin:

1. Ignora eventos com `event.background.length > 0`, sessões de subagentes (`parentID`) e sessões sem projeto (subagentes não registram turnos/escrita).
2. Lê a conversa armazenada via `ctx.session.context({ sessionID })` e executa `captureTurn` (`plugin/src/messages.ts`):
   - Localiza a **última mensagem do usuário com texto** e lê `time.created` como timestamp base.
   - Percorre as mensagens seguintes do tipo `assistant`, concatenando partes `type: "text"` e extraindo partes `type: "tool"` com `name`, `state.input`, status normalizado (`completed` | `error` | `running` | `streaming`), conteúdo textual (`content` das partes `text`, cortado em 2000 chars), mensagem de erro e metadados.
   - `failed = true` se alguma ferramenta tiver status `error` ou erro preenchido.
   - `assistantText` cortado em 20 000 chars; ferramentas limitadas às últimas 60.
3. Obtém `slotID` do estado pendente; se não houver (por exemplo, plugin recarregado no meio do turno), chama `POST /v1/turn/start` com o texto capturado e o timestamp capturado.
4. Chama `POST /v1/turn/end` com `userText`, `assistantText`, `tools`, `checklistIDs` do adendo dinâmico injetado, `failed` e `ts`.
5. Em `finally`, remove o estado pendente da sessão.

No `memd`, `endTurn`:

1. Garante projeto/sessão; respeita exclusão.
2. Normaliza e limita as ferramentas: até 60; `error` e `content` redigidos e cortados em 2000 chars; `metadata` preservado.
3. Deriva do turno:
   - `actions_text`: linhas `nome status comando erro...`
   - `commands_json`: até 40 `input.command`
   - `errors_json`: até 20 erros redigidos (2000 chars cada)
   - `files_json`: caminhos de `input.filePath`, `path`, `file`, `filename` (até 260 chars, sem nova linha, máximo 40)
   - `assistant_text` redigido e cortado em 20 000 chars
   - `user_text` redigido
4. Atualiza o slot existente ou insere novo (com `turn_index = 1`).
5. Indexa o slot em `slots_fts` e atualiza `sessions.last_turn_at`.
6. Marca as notas recuperadas no reflexo do slot (`reflex_json`) com `use_count += 1`, `last_used_at = ts`.
7. Se houver `checklistIDs`, registra aplicação (`applications += 1`) e resultado (`failures_after += 1` se `failed`), podendo aposentar itens.
8. Se o conteúdo do slot não mudou em relação ao existente (`assistant_text`, `actions_text`, `user_text`), retorna `queued: false`.
9. Enfileira `extract_turn` com `payload = { slotID }`, salvo se já existir job `pendente`/`rodando` com o mesmo payload. Aciona `worker.poke()` para processar imediatamente.

### 5.3 Extração assíncrona

O job `extract_turn` chama `extractTurn` (§8), que aplica primeiro as propostas determinísticas e, se possível, as do modelo auxiliar. Toda proposta passa por `saveVerifiedNote` (§9).

## 6. Projetos, sessões e identidade

- O plugin gera a identidade do projeto em `plugin/src/identity.ts`:
  `id = "prj_" + sha1(remote || directory).slice(0, 24)`, com `directory` absoluto da sessão e `remote` obtido do git (cache de 15 s). O mesmo cálculo existe em `memd/src/util.ts` (`projectIdentity`).
- `ensureProject` cria o projeto com `name = basename(directory)` e atualiza `directory`/`remote` se mudarem.
- `ensureSession` cria a sessão na primeira menção; sessões existentes são retornadas sem alteração.
- **Exclusão**: `isExcluded(directory, exclude)` compara o caminho normalizado (sem `/` final) por igualdade ou prefixo de diretório (`entry + "/"`). Também há a coluna `projects.excluded`, verificada em `startTurn`/`endTurn`; não há endpoint para alterá-la (pode ser ajustada via SQL ou configuração `exclude`).
- `invalidateStable(projectID)` zera `stable_text/hash/tokens` de todas as sessões do projeto; é chamada ao criar/confirmar/substituir/remover notas e ao limpar o quadro via `forgetNotes`.
- `touchSessionTurn` atualiza `last_turn_at` da sessão, usado pelo autosono.

## 7. Captura, redação e limites do turno

- **Redação** (`redact` em `memd/src/util.ts`) é aplicada antes de persistir `user_text`, `assistant_text`, erros e conteúdos de ferramentas, e também na resposta de `/v1/discard`. Padrões removidos/substituídos:
  - bloco `-----BEGIN ... PRIVATE KEY-----...-----END ... PRIVATE KEY-----` → `[chave-privada-redigida]`
  - `sk-...` (16+ chars) → `sk-[redigido]`
  - `gh[pousr]_...` (20+ chars) → `gh-[redigido]`
  - `AKIA...` → `AKIA[redigido]`
  - `xox[baprs]-...` → `xox-[redigido]`
  - `Bearer <token 16+>` (case-insensitive) → `Bearer [redigido]`
  - campos `api_key`, `api_secret`, `access_token`, `auth_token`, `secret`, `password`, `passwd`, `senha` seguidos de `:`/`=` e valor 6+ → valor `[redigido]`
- Limites de captura: 20 000 chars para texto do usuário/assistente, 60 ferramentas, 2000 chars por conteúdo/erro de ferramenta, 40 arquivos, 40 comandos, 20 erros.
- `normalizeWs` colapsa espaços/quebras para um espaço e faz `trim` (usado em evidência, statement, títulos etc.).
- `clip(text, max)` corta e acrescenta `\n…[truncado]`.
- O estado pendente do turno é apenas em memória do plugin: uma recarga no meio do turno pode fazer o próximo `context` criar um novo slot; o `idle` usa o slot pendente ou cria um novo se ausente.

## 8. Extração de memória

`extractTurn(store, config, slotID)`:

### 8.1 Passagem determinística (sempre)

`deterministicProposals(slot)` examina `slot.user_text` normalizado:

- Ignora textos com menos de 12 ou mais de 4000 caracteres.
- Divide em sentenças por `.!?` seguido de espaço ou quebra de linha; mantém sentenças de 12 a 300 caracteres.
- Ignora sentenças que contenham "lembre-se/memorize/anote/guarde isso/registre isso" (já tratadas como pedido explícito).
- Classifica e emite no máximo 2 propostas:
  - **`restricao`**: contém `nunca`, `evite`, `não use`, `nao use`
  - **`preferencia`**: contém `sempre`, `nunca`, `prefir[ao]`, `preferimos`, `evite`, `não use`, `nao use` (sem os termos de restrição)
  - **`decisao`**: contém `decidimos`, `ficou definido`, `vamos usar`, `adotamos`, `escolhemos`
  - **`comando`**: contém `o comando`, `comando é`, `comando e`, `para rodar`, `para testar` **e** `rodar`, `executar`, `testar`
- Escopo `global` se houver `todos os projetos`, `qualquer projeto` ou `globalmente` (case-insensitive); caso contrário `projeto`.
- A evidência é a própria sentença; o statement é a sentença cortada em 300 chars.
- Aplicadas com `source = "deterministico"` via `saveVerifiedNote`.

### 8.2 Passagem auxiliar (LLM)

- Condições: `config.llm.enabled` e `llmBlocked(store).blocked === false`. Se bloqueado, registra `llm_bloqueado` em `discard_log` e retorna só o determinístico; se desabilitado, retorna só o determinístico sem log.
- Seleciona até 20 notas semelhantes via busca FTS no texto `user_text + assistant_text` (inclui hipóteses e globais), usadas como contexto no prompt.
- `extractTurnPrompt` (`memd/src/llm.ts`): instrui o modelo a propor apenas memória durável, no máximo `llm.maxNotesPerTurn` (padrão 3), com evidência literal, tipos válidos, lições como hipótese, sem segredos, saída JSON estrita:
  `{"notes":[{statement,type,scope,evidence,files,conditions,replaces}],"tasks":[{id,title,state,next_steps,detail}],"episode_boundary":false}`.
  O turno é resumido por `slotExcerpt` em até `llm.maxInputChars` (padrão 12 000) incluindo usuário, assistente, ações, ferramentas (até 12, erro até 400 chars, saída até 500 chars), arquivos, comandos, erros, branch e commit. A lista de memória semelhante no prompt é limitada a 8 notas.
- **Filtro de turno trivial** (`skipTrivialTurns`, padrão `true`): se o turno não gerou proposta determinística, não tem ferramentas/ações/arquivos/comandos/erros e tem `user_text < 160` e `assistant_text < 600` chars, a chamada auxiliar é pulada e o resultado determinístico é retornado.
- Resposta é extraída com `parseJsonLoose` (remove cercas de código, pega do primeiro `{` ao último `}` e faz `JSON.parse`).
- `sanitizeProposals` valida até `maxNotesPerTurn` notas: statement ≥ 6 e evidence ≥ 6; tipo/escopo válidos; corta statement em 300, evidence em 600, conditions em 300; `files` lista de strings; `replaces` string.
- Propostas do modelo são salvas com `source = "extrator"` e passam pelo **mesmo** verificador (`saveVerifiedNote`).
- Tarefas (até 3) com `title.trim().length >= 3` são upsertadas via `upsertTask(project.id, task, slot.id)`.
- Registra uma chamada auxiliar em `model_calls` (`kind='aux'`, `source='extract_turn'`, provider/model da config, tokens estimados por `ceil(chars/4)`, latência real, `finish='ok'`).
- Resultado agrega contagens (`notes`, `duplicates`, `rejected`, `tasks`); `source = "misto"` se o modelo produziu novas notas ou duplicatas, senão `"deterministico"`.
- Após uma extração auxiliar bem-sucedida, `maybeEnqueueAliasJob` enfileira `alias_notes` para o projeto gerar/atualizar aliases de busca das notas que ainda não têm aliases para o modelo atual (§21.3).
- Em erro:
  - Sempre grava `extracao_falhou` em `discard_log` com `{ slotID, error }`.
  - Se `rateLimited` (HTTP 429 ou `reason === "rate_limit"`): define `llm_state.until = now + (retryAfterMs ?? 30 min)` via `markLLMBlocked` e relança `LLMError` — o job falha e entra em backoff.
  - Outros erros (rede, timeout, JSON inválido, HTTP não-429): **não** relança; retorna o resultado determinístico e o job é concluído. O evento fica registrado em `discard_log`.
- `suggestGlobal` (nota de outro projeto com jaccard ≥ 0.82) existe como utilitário exportado, mas não é chamado pelo fluxo principal.

### 8.3 Extração de episódio

Job `extract_episode` (§15) chama `extractEpisode`:
- Se LLM desabilitado: `{ updated: false, reason: "llm_desativado" }`.
- Se bloqueado: lança `LLMError` `rateLimited` com retry de no mínimo 60 s.
- Sem turnos: `episodio_vazio`.
- Prompt `extractEpisodePrompt` usa os últimos 10 turnos do episódio, cada extrato limitado a `min(3000, max(1200, floor(maxInputChars/8)))` chars, e pede JSON:
  `{"goal","outcome","symptom","lesson","conditions","evidence","trigger","instruction","discarded","steps"}`.
- A lição é validada e aplicada por `applyEpisodeLesson` (§15.3), que confere se a evidência aparece literalmente em algum turno do episódio.
- **Sem atividade**: episódio sem ferramentas/ações/erros/comandos não chama o LLM; é consolidado com `applyEpisodeLesson(store, episodeID, {})` (sem lição/checklist) para não gerar custo nem repetição.
- A chamada de episódio é registrada em `model_calls` (`kind='aux'`, `source='extract_episode'`) com tokens reais (ou estimados como fallback) e latência.

## 9. Verificação, proveniência e ciclo de vida das notas

### 9.1 Verificação de evidência (`verify.ts`)

`locateEvidence(slot, evidence)`:
- Normaliza espaços; exige comprimento entre 6 e 600.
- Procura a evidência normalizada (espaços e caixa) literalmente em:
  1. `slot.user_text` → tipo `usuario` (prioridade máxima)
  2. texto de **testes** (`testText(tools)`) → `teste`
  3. texto de ferramentas (`toolText(tools)`: `nome + comando + caminho`, `content`, `error`, `metadata` serializado) → `ferramenta`
  4. `slot.assistant_text` → `assistente`
- A detecção de teste usa `TEST_COMMAND`: comandos `bun`, `npm`, `pnpm`, `yarn`, `npx`, `vitest`, `jest`, `pytest`, `python -m pytest/unittest`, `go test`, `cargo test`, `make test/check`, `dotnet test`, `mvn test`, `gradle test`, `rspec`, `phpunit`, além da palavra `test/teste/testes`.
- Falhas retornam `evidencia_curta`, `evidencia_longa` ou `evidencia_nao_encontrada`.

`classifyStatus(type, evidenceType)`:
- `licao` → sempre `hipotese`.
- `usuario`, `teste` ou `ferramenta` → `confirmada`.
- `assistente` → `hipotese`.
- Campo `confidence` de proposta/LLM é ignorado por construção (`ExtractedNote.confidence` existe no tipo mas não é lido).

### 9.2 `saveVerifiedNote`

1. Statement: `redact` + `normalizeWs`, cortado em `maxStatement` (padrão 300); rejeita se < 6 (`afirmacao_curta`).
2. Evidência armazenada: `redact` + `normalizeWs`, cortada em 600. A busca de evidência usa a evidência original da proposta contra o slot.
3. Tipo: usa o proposto se válido; senão `inferTypeFromText(statement)`:
   - `preferencia` para `prefir...`, `gosto`, `odeio`, `sempre use`, `nunca use`, `estilo`, `convenc...`
   - `decisao` para `decid...`, `escolh...`, `adotamos`, `vamos usar`, `ficou definido`
   - `comando` para `comando`, `rodar`, `execut...`, `npm `, `pnpm `, `bun `, `yarn `, `make `, `pytest`, `cargo `, `go test`
   - `restricao` para `cuidado`, `evite`, `nunca `, `sempre `, `não use`, `nao use`, `restri...`
   - padrão `fato`
4. Escopo: `global` apenas se proposto e `allowScopeGlobal !== false`; senão `projeto`.
5. Status: `forceStatus` (usado por `saveExplicit`) ou `classifyStatus(type, evidenceType)`.
6. Arquivos: `existingFiles(project.directory, proposal.files)` mantém apenas caminhos que existem e são arquivos regulares, resolve relativos contra o diretório do projeto e armazena relativos (ou o caminho original se fora do projeto), até 300 chars.
7. **Deduplicação na gravação**: entre notas válidas do mesmo projeto e mesmo tipo (últimas 200 por `updated_at`), considera duplicata se o statement normalizado em minúsculas for igual ou se `jaccard(statement, statement) >= 0.82`.
8. Se duplicata:
   - `independentConfirmations(store, duplicate, slotID, evidenceType)` é verdadeiro se a nota tem fontes, nenhuma delas do mesmo `slotID`, e existe fonte com tipo de evidência diferente **ou** episódio diferente (ambos não nulos e distintos).
   - `confirmations += independent ? 1 : 0`; `times_seen += 1`.
   - Status: `confirmada` se já era confirmada ou se era hipótese e recebeu confirmação independente; senão permanece `hipotese`.
   - Adiciona fonte `confirmacao`, arquivos, recalcula importância e embedding, invalida bloco estável; retorna `{ note, duplicate: true }`.
9. Se nova:
   - Insere com `source` (padrão `"extrator"`), `conditions` (300 chars), `importance` calculada, `valid = 1`.
   - Adiciona fonte `origem` com o tipo de evidência; arquivos; indexa em `notes_fts`; gera embedding; se `proposal.replaces` existir chama `replaceNote` (marca a antiga `valid = 0`, `replaced_by = nova`); invalida bloco estável.

### 9.3 Importância

`noteImportance(note)`:

```
base = decisao 0.70 | preferencia 0.65 | restricao 0.65 |
       comando 0.60 | licao 0.60 | fato 0.55 | outro 0.50
+ 0.15 * min(confirmations, 2) / 2
+ 0.10 * min(times_seen, 5) / 5
+ 0.10 * min(use_count, 10) / 10
- 0.15 se status === "hipotese"
- 0.15 se idade > 180 dias e use_count === 0
limitado a [0.05, 1.00]
```

A idade é medida desde `updated_at`. `recalcImportance` é chamado em duplicatas, na consolidação (`sleepProject`) e ao salvar.

### 9.4 Memória explícita (`saveExplicit`)

Usada por `/v1/remember`, `/memoria lembrar` e pelo pedido explícito do usuário no início do turno:
- Remove prefixos de pedido ("lembre-se de que", "memorize", "anote que", "guarde", "remember that" etc.) com `stripMemoryPrefix`.
- Tipo: dica explícita ou `inferTypeFromText`.
- Escopo: dica ou `global` se o texto mencionar `todos os projetos`, `em qualquer projeto`, `sempre` ou `globalmente`.
- Evidência: o próprio texto limpo se estiver contido no `user_text` do slot; senão os primeiros 400 chars do `user_text`.
- Status forçado: `hipotese` se `licao`; caso contrário `confirmada`.
- `source = "usuario"`, `allowScopeGlobal = true`.

### 9.5 Esquecer (`forgetNotes`)

- `findForgetCandidates` combina busca por ID com prefixo (`LIKE '${query}%'` em `notes.id`, válidas) com `searchNotes` (até 10) e deduplica.
- A API sem `confirm: true` apenas retorna a pré-visualização dos candidatos (`preview: true`).
- Com `confirm: true`, `forgetNotes` **apaga de verdade**: `note_sources`, `note_files`, `notes`, entrada em `notes_fts` e `embeddings`; limpa `replaced_by` de notas que apontavam para o ID; se `removeTurns: true`, remove turnos que ficaram sem nenhuma fonte, além de `slots_fts`, `episode_slots` e `task_slots`; por fim **sempre limpa o whiteboard do projeto** e invalida o bloco estável.
- O turno em que o usuário pede para esquecer chama `forgetNotes` diretamente (sem preview) para o melhor candidato com jaccard ≥ 0.4.

### 9.6 Mesclagem de duplicatas (`mergeDuplicateNotes`)

Executada na consolidação:
- Considera até 1000 notas válidas do projeto, ordenadas por importância decrescente.
- Mescla pares do mesmo tipo com `jaccard >= 0.85`.
- Vencedora: a confirmada, se só uma for; em empate, a primeira (mais importante).
- Soma `times_seen` e `confirmations`; status final `confirmada` se qualquer uma era confirmada.
- Copia fontes da perdedora (convertendo `origem` em `confirmacao`) e arquivos; marca a perdedora `valid = 0`, `replaced_by = vencedora`.

### 9.7 Exportação

`exportMarkdown(projectID)` gera Markdown com cabeçalho, notas válidas agrupadas por tipo (ordenadas por status, importância e atualização), indicando status e arquivos, e ao final as tarefas de todos os estados.

## 10. Busca e recuperação

### 10.1 Tokenização e consulta FTS

- `norm`: NFD, remove diacríticos, minúsculas.
- `wordTokens`: normaliza, substitui caracteres fora de `[a-z0-9_.:/-]` por espaço, divide e mantém tokens de 3 a 60 chars.
- `contentTerms(text, max)`: quebra tokens também em `. / : _ -`, descarta partes < 3 chars ou stopwords (português e inglês), deduplica, retorna até `max` (padrão 12; embeddings usam 400; jaccard usa 100).
- **Expansão lexical controlada** (`SYNONYM_GROUPS` em `util.ts`): um pequeno léxico de domínio PT/EN (por exemplo teste/test/testing, erro/error, arquivo/file, comando/command, projeto/project, banco/database, segurança/security, dependência/dependency, decisão/decision) expande os termos da consulta com sinônimos próximos. `expandTerms` mantém os termos originais primeiro e acrescenta sinônimos deduplicados até um limite (padrão `max * 2`, mínimo `n + 4`). O vocabulário é conservador e não altera o texto indexado das notas.
- `buildFtsQuery`: usa `expandTerms(contentTerms(text, max))` e monta `termo1 OR termo2 ...`; termos com 4+ chars viram prefixos entre aspas com `*` (`"term"*`), menores viram frases exatas (`"ter"`). Retorna vazio se não houver termos.
- **Aliases semânticos no FTS**: `Store.indexNote` lê `note_aliases.aliases` e os anexa à coluna `evidence` de `notes_fts` (sem alterar `notes.evidence`). Assim uma consulta FTS também encontra termos gerados pela DeepSeek; o fallback `LIKE` faz `LEFT JOIN note_aliases` e pesquisa `COALESCE(a.aliases, '')`. Os aliases **não** entram no embedding vetorial (`hash-v2`), apenas no FTS/LIKE.
- Tabelas FTS5 usam tokenizer `unicode61 remove_diacritics 2`.

### 10.2 Busca de notas (`searchNotes`)

- Filtros: `valid = 1`; projeto do usuário **ou** `scope = 'global'` se `includeGlobal`; `status = 'confirmada'` se `!includeHypotheses`; `type` opcional.
- FTS: `bm25(notes_fts, 0.0, 4.0, 1.0)` — peso 4 para `statement`, 1 para `evidence`, busca `limit * 4`.
- Fallback `LIKE`: usado apenas se a consulta FTS lançar erro; converte termos e exige todos via `AND` sobre `statement` ou `evidence`, limite `limit * 2`.
- Pontuação base: para cada resultado na ordem (índice `i` a partir de 0),
  `score = (1 / (60 + i)) * boost(note, projectID, ts)` (RRF suave: a diferença entre posições vizinhas é pequena o suficiente para que confirmação/importância/recência superem hipóteses concorrentes algumas posições acima).
- `boost`:
  - status: confirmada `1.35`, hipótese `0.55`
  - mesmo projeto: `1.15`
  - confirmações: `1 + 0.25 * min(confirmations, 3) / 3`
  - uso: `1 + 0.15 * min(use_count, 5) / 5`
  - importância: `0.7 + 0.6 * importance`
  - recência: `0.9 + 0.3 * exp(-ageDays / 120)`
- **Híbrido** (`options.hybrid`): calcula embedding hash da consulta com 512 dimensões fixas (`searchNotes` chama `vectorSearch(..., 512, ...)`), busca os `limit * 3` vizinhos válidos (mesmo projeto/globais) com cosseno > 0.05, aplica filtros de hipótese/tipo e soma `1 / (60 + índice + 1) * boost` (RRF) ao score existente.
- `markNotesUsed(ids, ts)` incrementa `use_count` e `last_used_at`.

### 10.3 Busca de turnos (`searchSlots`)

- FTS em `slots_fts` com `bm25(slots_fts, 0.0, 3.0, 1.0, 1.0)` — `user_text` peso 3, `assistant_text` 1, `actions_text` 1 — filtrando `project_id`, ordenado por rank. Em erro retorna lista vazia (sem fallback LIKE).

### 10.4 Reflexo (`reflex`)

- Executado no início do turno e na atenção.
- Busca notas (limite 10, inclui hipóteses e globais; híbrido quando `embeddings.mode === "hash"`) e turnos (limite 4). Determinístico, sem LLM, com meta de latência < 100 ms.
- Os IDs das notas ficam em `slots.reflex_json` e alimentam o adendo dinâmico e `markNotesUsed`.

### 10.5 Embeddings locais (`embeddings.ts`)

- Modelo `hash-v2`; dimensão padrão 512 (`config.embeddings.dim`). Ao iniciar o daemon, `reembedNotes` recalcula embeddings de notas válidas ausentes ou gerados por modelo/dimensão antigos; `vectorSearch` considera apenas embeddings do modelo/dimensão atuais.
- `hashEmbedding(text, dim)`: para cada `contentTerm` (até 400), normaliza-o pelo termo canônico do léxico de sinônimos (`canonicalTerm` — por exemplo `testing` e `teste` caem no mesmo bucket): índice = `fnv1a(canonical) % dim`; sinal = `(fnv1a(canonical, 0x9e3779b9) & 1) === 0 ? +1 : -1`; soma `sinal * (1 + ln(1 + len(canonical)/4))`; normaliza L2.
- Texto indexado por nota: `statement + "\n" + evidence`.
- Armazenado como BLOB Float32 na tabela `embeddings`; atualizado ao salvar/reforçar nota, removido ao esquecer.
- `vectorSearch` lê todos os embeddings de notas válidas do projeto (e globais) e ordena por cosseno.
- Só é gerado se `embeddings.mode === "hash"`. No `/v1/inject`, o modo híbrido é **ativo por padrão** quando `embeddings.mode === "hash"` (use `body.hybrid === false` para desligar); o plugin envia `hybrid: true`. No `/v1/search`, o híbrido também é padrão com `embeddings.mode === "hash"` (desligável com `hybrid: false`), e `hybrid: true` é respeitado explicitamente.

## 11. Injeção no prompt

### 11.1 Bloco estável

Função `buildStableBlock(store, project, config)`:

- Seleciona notas válidas **confirmadas** do projeto ou globais, ordenadas com notas do próprio projeto primeiro, depois importância e atualização (até 400).
- Separa `preferencia` das demais (`fato`, `decisao`, `comando`, `restricao`, `licao`).
- Monta, conforme `config.locale` (`pt` padrão ou `en`):
  1. Título `## Memória do projeto (estável)` / `## Project memory (stable)`
  2. `### Preferências` — até 24 linhas, orçamento `injection.preferenceTokens` (padrão 220)
  3. `### Projeto` — até 60 linhas, orçamento `injection.projectTokens` (padrão 420)
  4. `### Tarefas abertas` — até 12 tarefas abertas, orçamento `injection.taskTokens` (padrão 140)
- `injection.stableTokens` (padrão 800) é um **teto total efetivo** do bloco (incluindo título, seções e regras); os orçamentos por seção são aplicados dentro do espaço restante.
- `appendLines` conta tokens estimados (`ceil(chars/4)`) incluindo o cabeçalho; para de adicionar linhas ao estourar o orçamento e omite a seção se só couber o cabeçalho.
- **Regras fixas** (precedência do código/testes/arquivos atuais, hipóteses não são fatos, `[revalidar]`) agora ficam no **bloco estável** (uma vez por sessão, cacheável), não no adendo dinâmico.
- Formato compacto de linha de nota: `- [tipo] enunciado (arquivos)` para confirmadas e `- [hipótese|tipo] enunciado (arquivos)` para hipóteses; enunciados são truncados em 160 chars na injeção (o texto completo permanece no banco/busca) e no máximo 2 arquivos são exibidos (com sufixo `+N`). Tarefas: `- título — next_steps` (ambos até 120 chars).
- No primeiro `/v1/inject` da sessão (`sessions.stable_text IS NULL`), o texto é gerado, armazenado com hash SHA-1 curto (12 chars) e tokens, e retornado com `frozen: false`; nas chamadas seguintes retorna o texto congelado com `frozen: true`.
- Alterações explícitas de notas no projeto zeram `stable_text` (via `invalidateStable`), fazendo a próxima chamada remontar o bloco.

### 11.2 Adendo dinâmico

Função `buildDynamicBlock(store, input, config)`:

1. Cabeçalho `## Memória (adendo desta chamada)` / `## Memory (this call only)`.
2. **Resultados da busca local**:
   - Candidatos: `reflexNoteIDs` (recebidos ou derivados de `slot.reflex_json`) ou, se ausentes e houver query, `searchNotes` com limite 12 (inclui hipóteses/globais; híbrido conforme `input.hybrid`).
   - Para cada nota válida (até 12): ignora se `stableText` contiver o enunciado (evita repetição); hipóteses são limitadas a `injection.maxHypotheses` (padrão 2) no bloco inteiro; calcula `stale` via `checkStale` com orçamento de 10 verificações git por bloco; renderiza `- [tipo] ou [hipótese|tipo] enunciado (arquivos) [revalidar]`; para quando o texto acumulado exceder `injection.dynamicTokens * 0.4` (padrão 1400 → 40% = 560 tokens).
3. **Atenção**:
   - Inclui o texto `attention` recebido (por exemplo, notas salvas/removidas no turno).
   - Inclui notas de até 3 `trigger_events` pendentes da sessão (mais recentes), sem repetir notas já listadas ou presentes no bloco estável, marcando `[revalidar]` apenas se o cache por HEAD indicar mudança.
4. **Checklist aprendido**: até 7 itens `status = 'ativa'` do projeto, ordenados por confirmações/aplicações/atualização; linha `- instrução _(quando: gatilho)_`.
5. **Quadro de trabalho**: conteúdo do whiteboard do projeto+sessão, `trim`, cortado em `injection.whiteboardTokens * 4` chars (padrão 800 → 3200 chars).
6. Se houver **plano ativo** no projeto (`plans.status = 'ativo'` mais recente), inclui a seção `Plano ativo` com título, objetivo, etapa atual, aceite da etapa, checkpoint e próxima etapa, truncada por `injection.planTokens` (padrão 180 tokens). O resumo é gerado por `renderPlanInjection`.
7. Se houver **mapa do projeto**, inclui a seção `Mapa do projeto` com o resumo do mapa, até 14 módulos (arquivos/testes/dependências) e até 3 módulos relevantes para a consulta atual (por termos do caminho/sumário/símbolos), truncada por `map.injectTokens` (padrão 180 tokens). O resumo é gerado por `renderMapInjection`.
8. Se não houver nenhuma seção além do título, retorna `text: ""`, `noteIDs: []`, `checklistIDs: []`, `hash: ""`, `tokens: 0`.
9. Não acrescenta as regras fixas: elas pertencem ao bloco estável (§11.1).

Resultado: `text`, `noteIDs`, `checklistIDs`, `hash` (12 hex), `tokens`.

### 11.3 Por que estável + dinâmico

O bloco estável vai no array `system` uma única vez na sessão (prefixo cacheável do provedor). O adendo dinâmico fica no **sufixo** (última mensagem do usuário), de modo que mudanças nele não invalidam o cache do prefixo. O benchmark (suíte D) verifica que o hash estável não muda entre chamadas da mesma sessão e que os orçamentos são respeitados.

Observação: notas criadas durante uma sessão só entram no bloco estável se ele for invalidado (por exemplo, no início de outro turno após extração que altere o projeto); caso contrário aparecem pelo adendo dinâmico/reflexo, e a próxima sessão as incorpora.

## 12. Atenção e gatilhos

- `POST /v1/attention` (ou hook `tool.execute.after`):
  - Executa `reflex` na query, seleciona até 5 notas.
  - Insere `trigger_events` com `signal`, `query` (400 chars), `action='injete'`, `outcome='pendente'`, `note_ids`.
  - Retorna IDs e texto renderizado.
- No plugin, erros de ferramenta (`status === "error"`) disparam atenção com sinal `tool_error:<nome>`, query `nome + mensagem` (800 chars), com **debounce de 15 s por sessão**. O hook usa `manager.current()` (não força início do daemon).
- A injeção lê até 3 `trigger_events` pendentes por sessão e inclui as notas correspondentes. Não há rotina que marque `outcome` como resolvido; o limite de 3 mais recentes atua implicitamente como janela. A configuração `triggers.repeatError` e `triggers.editsWithoutTest` está declarada com defaults `2` e `3`, mas não há detecção automática implementada baseada nesses valores.

## 13. Tarefas

- `openTasks(projectID, limit)`: tarefas com `state = 'aberta'`, ordenadas por `updated_at DESC`.
- `upsertTask(projectID, proposal, slotID?)`:
  - Título normalizado, até 200 chars; vazio lança `titulo_vazio`.
  - Estado padrão `aberta`; válidos `aberta`, `concluida`, `descartada`.
  - Localiza tarefa por `id` explícito (do projeto) ou por similaridade de título (`jaccard >= 0.8`) entre abertas (até 100).
  - Atualiza campos; `closed_at = ts` quando sai de `aberta`; registra vínculo em `task_slots` se `slotID`.
  - Criação usa `source = 'extrator'`.
- `updateTask(projectID, input)`: com `id`, atualiza título/estado/next_steps e `closed_at`; sem `id`, delega a `upsertTask` se houver título.
- Origens: propostas de tarefas do modelo auxiliar (`extractTurn`, até 3 por turno) e endpoints `/v1/tasks` (usados por `/memoria tarefas-concluir` e pela ferramenta `memory_task`).
- As tarefas abertas aparecem no bloco estável (até 12 e conforme orçamento) e em `workingState`.

## 14. Quadro de trabalho (whiteboard)

- Escopo: `(project_id, session_id)` — estado por sessão, não compartilhado entre sessões (apesar de a descrição da ferramenta mencionar "compartilhado entre sessões").
- `putBoard` incrementa `version` a cada gravação e limita o conteúdo a 12 000 chars.
- `getBoard`, `clearBoard` (DELETE da linha).
- Injetado como seção `Quadro de trabalho` no adendo dinâmico, cortado em `whiteboardTokens * 4` chars.
- Também pode ser preenchido pelo job `reflect` (via `reflectPrompt`), atrás de `config.reflection.enabled` (padrão `false`). Atualmente não há endpoint/evento que enfileire `reflect` automaticamente.
- `forgetNotes` limpa todo o whiteboard do projeto.

## 15. Episódios e consolidação (sono)

### 15.1 Quando roda

- Manualmente via `/memoria sono`, `memdctl sleep` (`main.ts --sleep`, que executa `sleepProject` para todos os projetos não excluídos) ou `POST /v1/sleep/run`.
- Automaticamente pelo worker (`scheduleSleep`): para cada projeto não excluído com `last_turn_at` ocioso por pelo menos `sleep.idleMinutes` (padrão 30 min), sem jobs `sleep`/`extract_turn`/`extract_episode` pendentes/rodando e com turnos `consolidated = 0`, enfileira um job `sleep`.

### 15.2 `sleepProject`

1. `segmentEpisodes(projectID, maxSlotsPerRun)`:
   - Pega até 200 turnos não consolidados do projeto, em ordem temporal.
   - Agrupa em episódios, quebrando quando:
     - muda a sessão;
     - intervalo entre turnos consecutivos > 30 minutos;
     - mudança de tópico (ambos textos do usuário com mais de 40 chars e jaccard < 0.1);
     - o grupo já tem 40 turnos.
   - Grupos com menos de 120 chars somados de usuário+assistente **e** sem ferramentas nem erros são marcados `consolidated = 1` e descartados (ruído).
   - Caso contrário cria episódio `state = 'fechado'`: `goal` = primeiro `user_text` (240 chars), `outcome` = último `assistant_text` (240 chars), `symptom` = primeiro erro (240 chars), `started_at`/`ended_at` dos turnos; liga os turnos em `episode_slots`; marca os turnos `consolidated = 1`.
2. `mergeDuplicateNotes` (§9.6).
3. Recalcula importância de todas as notas válidas do projeto.
4. Enfileira `extract_episode` (com `runAfter = now + 500 ms`) para até 10 episódios com `state != 'consolidado'`.
5. Gera o guia do projeto (`generateGuide`).
6. Registra `meta.last_sleep = now`.
7. Retorna `{ episodes, merged, guide, queuedEpisodes }`.

### 15.3 Lição e checklist a partir de episódio

`applyEpisodeLesson(store, episodeID, lesson)`:
- Exige episódio existente.
- Se uma evidência foi fornecida, procura-a literalmente (normalizada, minúsculas) concatenando `user_text`, `assistant_text`, `actions_text` e texto das ferramentas de cada turno do episódio; se não encontrada, rejeita `evidencia_nao_encontrada`.
- Sem evidência, usa o primeiro turno do episódio e sua `user_text` (300 chars).
- Atualiza `goal`, `outcome` (300 chars), `symptom`/`lesson`/`conditions` (240/300/300) e marca o episódio como `consolidado`.
- `repeatedErrors(episodeID)`: normaliza erros dos turnos, substitui dígitos por `#`, mantém chave até 160 chars (≥ 12) e conta ocorrências; retorna o erro mais repetido.
- Se houver `lesson` e (erro repetido ≥ 2 **ou** `trigger` informado), cria/atualiza candidato de checklist (`candidateFromEpisode`) com gatilho = `trigger` ou erro repetido, instrução = `instruction` ou `lesson`, condição e evidência; grava `failures_before = repetição do erro`.
- Retorna `{ updated, checklist?: id, rejected? }`.

## 16. Checklist aprendido

### 16.1 Criação e confirmação

`candidateFromEpisode(store, projectID, episodeID, candidate)`:
- Valida gatilho ≥ 6 chars (240 máx.) e instrução ≥ 8 chars (300 máx.).
- Procura item existente do projeto por similaridade: `jaccard(gatilho) >= 0.7` ou `jaccard(instrução) >= 0.7` ou gatilho existente contém o novo (com novo > 12 chars).
- Se existir: `confirmations += 1`, vincula episódio em `checklist_episodes`; se estava `candidata` e `confirmations + 1 >= 2` (isto é, a terceira menção no total), aprova.
- Se não existir: cria com status `candidata`, `confirmations = 0`, vínculo ao episódio e retorna.

### 16.2 Aprovação, limite e aposentadoria

- `approveChecklist`: status → `ativa`; se houver mais de 7 ativos no projeto, aposenta o de menor `score`:
  `score = confirmations * 2 + applications / 10 - (failures_before > 0 && failures_after >= failures_before ? 1 : 0)`.
- `retireChecklist`: status → `aposentada`.
- `recordApplication`: incrementa `applications` para IDs injetados no adendo.
- `recordOutcome`: se `failed`, incrementa `failures_after`; aposenta o item se `applications >= 5` e `failures_after >= applications * 0.6` (taxa de falha ≥ 60%).
- Endpoints: `/v1/checklist` (lista por status/confirmações), `/v1/checklist/approve`, `/v1/checklist/retire`.

### 16.3 Injeção

- Apenas itens `ativa` do projeto entram no adendo dinâmico, até 7, ordenados por confirmações, aplicações e atualização.
- `dynamic.checklistIDs` é retornado ao plugin e reenviado no `endTurn` para contabilizar aplicações e resultado.

## 17. Revalidação contra o git

- Cada nota pode ter arquivos em `note_files` (com `commit_sha` do turno de origem).
- `gitChangedFiles(dir, fromCommit, files)` (timeout 150 ms): retorna `true` se `git diff --name-only <fromCommit||HEAD>..HEAD -- <arquivos>` tiver saída ou se `git status --porcelain -- <arquivos>` mostrar modificações não commitadas; retorna `undefined` em erro de git (nunca marca stale por acidente).
- `checkStale(store, note, directory, head, budget)`:
  - consome orçamento (padrão 10 por bloco dinâmico);
  - consulta `revalidate_cache` por `(note_id, head_sha)`;
  - se não houver cache, consulta o git usando o primeiro `commit_sha` registrado, grava o resultado no cache e retorna `{ stale, checked }`.
- `revalidateProject`: percorre todas as notas válidas do projeto com arquivos e aquece o cache para o `HEAD` atual; retorna `{ checked, stale }`.
- Uso: o adendo dinâmico marca notas stale com `[revalidar]` (verificações em cache são gratuitas). `/memoria revalidar` enfileira o job `revalidate` (assíncrono); `POST /v1/revalidate` com `run: true` executa sincronamente.

## 18. Estado de trabalho e compactação

`workingState(store, projectID, sessionID)` (endpoint `POST /v1/compact`) monta um resumo determinístico, sem LLM:
- `Objetivo:` do episódio mais recente da sessão ou do último `user_text` (240 chars), ou "não registrado".
- `Resultado até agora:` do `outcome` do episódio.
- `Próximos passos:` tarefas abertas (até 8) com `next_steps`.
- `Arquivos em edição:` união de `files_json` dos últimos 12 turnos da sessão (até 12).
- `Erros recentes:` até 4 erros (240 chars) dos últimos turnos.
- Linha final com nome do projeto e lembrete para preservar decisões e correções do usuário.

## 19. Guia do projeto

`generateGuide(store, config, projectID)`:
- Usa notas válidas **confirmadas** do projeto (até 120, por tipo e importância) e até 10 tarefas abertas.
- Gera Markdown com título, aviso sobre marcadores, seções `Comandos`, `Decisões`, `Preferências`, `Restrições`, `Fatos do projeto`, `Lições`, `Tarefas abertas` e `Contexto fixo (resumo)` (bloco estável).
- Persiste `guide_text`, `guide_hash` (SHA-1) e `guide_updated_at` em `projects`.
- Comportamento de arquivo: somente quando `config.guide.mode === "file"`. Nesse caso grava um bloco entre `<!-- memoria:inicio -->` e `<!-- memoria:fim -->` em `AGENTS.md` do projeto; se o arquivo existir sem os marcadores, grava em `.memd/AGENTS.md` para não sobrescrever conteúdo manual; se não existir, cria `AGENTS.md`.
- Com `guide.mode = "off"` (padrão) ou `"instructions"`, apenas calcula e persiste em banco (não escreve arquivo e não injeta automaticamente nas instruções do agente).
- Chamado no `sleepProject`, em `/v1/guide/refresh` e no job `guide`.

## 20. Fila de jobs e worker

### 20.1 Tipos de job

| `kind` | Payload | Ação |
| --- | --- | --- |
| `extract_turn` | `{ slotID }` | `extractTurn` |
| `extract_episode` | `{ episodeID }` | `extractEpisode` |
| `alias_notes` | `{ force? }` | `enrichAliases` via LLM (até `aliasBatchSize`, padrão 24 notas por job; `force` regenera mesmo as que já têm alias) |
| `ledger_commit` | `{}` | `flushProjectLedger`: materializa snapshots/eventos e commita no repositório git local do projeto |
| `map_refresh` | `{ force? }` | `refreshProjectMap`: reescaneia o projeto e atualiza mapa geral + submaps por módulo (respeita `map.enabled/autoRefresh`, exceto `force`) |
| `sleep` | `{}` | `sleepProject` (também pode enfileirar `alias_notes`) |
| `guide` | `{}` | `generateGuide` |
| `revalidate` | `{}` | `revalidateProject` com `HEAD` atual |
| `reflect` | `{ focus? }` | `reflect` (se `reflection.enabled`; atualiza whiteboard via LLM) |

### 20.2 Ciclo e concorrência

- `Worker.start()` agenda `tick` a cada `max(2000, min(15000, checkEveryMinutes * 60000 / 6))` ms — com padrão 5 min, o intervalo é 15 s — e um primeiro tick após 1,5 s.
- `tick()` ignora se já está rodando ou parado; executa `scheduleSleep()` e processa até **4 jobs** por tick.
- Seleciona o próximo `state = 'pendente' AND run_after <= now` ordenado por `run_after`, marca `rodando`, executa e marca `concluido` em sucesso.
- `poke()` (chamado no fim do turno, `/v1/episodes/consolidate`, `/v1/revalidate`, `/v1/...`) dispara um tick fora de banda.
- No boot do daemon (depois de confirmar que não há outro daemon vivo), jobs órfãos em `state = 'rodando'` são recolocados como `pendente` com `run_after = now`; `--check`/`--sleep` não fazem essa recuperação para não interferir em um daemon em execução.

### 20.3 Backoff e falhas

- Em exceção: `attempts += 1`; atraso = `min(3_600_000, 30_000 * 2^(attempts - 1))` (30 s, 60 s, 120 s, 240 s, 480 s, 960 s, teto 1 h).
- Para `LLMError` com `rateLimited`: o atraso é `max(backoff, retryAfterMs ?? 30 min)`, `markLLMBlocked(now + atraso)` é chamado e o job volta a `pendente` com `run_after` — mesmo após 6 tentativas, jobs rate-limited não viram `falhou`, continuam reprogramados até o LLM voltar.
- Para `LLMError.permanent` (chave ausente, HTTP 401/403): job vira `falhou` imediatamente, `last_error` registrado (500 chars) e grava `job_falhou` em `discard_log`.
- Para `LLMError` **não** rate-limited e não permanente com `attempts >= 6` (`MAX_ATTEMPTS`): job vira `falhou` e grava `job_falhou` em `discard_log`.
- Outros erros ou tentativas < 6: job volta a `pendente` com `run_after = now + atraso` e `last_error`.
- Ao trocar provedor/modelo de LLM, `resetLLMStateIfChanged` no boot remove `meta.llm_state` antigo e antecipa `run_after` dos jobs pendentes para `now`, evitando que jobs fiquem parados esperando o backoff do provedor anterior.
- Job desconhecido lança `job_desconhecido:<kind>` e segue o mesmo fluxo de erro.

## 21. Modelo auxiliar (LLM)

O `memd` suporta dois provedores selecionados por `llm.provider`:

### 21.1 Provedor `opencode` (padrão)

- **Descoberta do serviço**: tenta `OPENCODE_SERVICE_FILE`, `llm.serviceFile` (padrão `~/.local/state/opencode/service.json`), `~/.local/state/opencode/service.json` e `~/.config/opencode/service.json`. Usa o primeiro JSON com `url` e `password`. A senha não é persistida.
- **Chamada**: `POST <url>/api/experimental/generate/text` com:
  - `Authorization: Basic base64("opencode:" + password)`
  - corpo `{ "prompt": "<prompt>", "model": { "providerID": "opencode", "id": "deepseek-v4.1-flash-free" } }` (configurável)
  - timeout `llm.timeoutMs` (padrão 60 000 ms) via `AbortSignal.timeout`.
- **Erros**: rede/timeout → `LLMError("falha_de_rede: ...")`; resposta não-2xx ou sem `body.text` → `LLMError` com mensagem do corpo ou `http_<status>`; `rateLimited` se HTTP 429 ou `body.reason === "rate_limit"`; `retryAfterMs` do corpo se numérico.

### 21.2 Provedor `deepseek` (API DeepSeek)

- **Chave**: resolvida de `process.env[llm.apiKeyEnv]` (padrão `DEEPSEEK_API_KEY`) ou do arquivo `llm.apiKeyFile` (`~/.memd/deepseek.key`, modo `600`). Sem chave → `LLMError("deepseek_api_key_ausente", { permanent: true })`, que marca o job como `falhou` imediatamente.
- **Chamada**: `POST <llm.apiBase>/chat/completions` (`https://api.deepseek.com`) com `Authorization: Bearer <chave>`, corpo OpenAI-compatible:
  `{ model, messages: [system "Você responde somente com JSON válido, sem markdown.", user prompt], response_format: { type: "json_object" }, max_tokens: llm.maxOutputTokens, stream: false }`.
  Modelos verificados na API: `deepseek-flash` (usado por padrão na configuração local) e `deepseek-v4-pro`.
- **Erros**: HTTP 429/rate limit → `LLMError.rateLimited` com backoff; HTTP 401/403 ou chave ausente → `permanent` (job `falhou` direto); rede/timeout → `falha_de_rede`; resposta sem `choices[0].message.content` → `resposta_invalida`.
- **Tela de cadastro local**: `scripts/deepseek-key-ui.ts` sobe em `http://127.0.0.1:7199`, salva a chave em `~/.memd/deepseek.key` (`600`) e ajusta `~/.memd/config.json` (`provider: "deepseek"`, `modelID: "deepseek-flash"`), reiniciando o `memd`.
- A API DeepSeek **não expõe endpoint de embeddings** (POST `/embeddings` retorna 404). A cobertura semântica é feita por **aliases de busca** gerados pelo modelo de chat (§21.3).

### 21.3 Aliases semânticos (`semantic.ts`)

- Job `alias_notes` é enfileirado por `sleepProject` (consolidação/autonomia) e por `POST /v1/aliases/backfill` — **não** após cada turno, para evitar uma chamada de API por turno. Busca até `llm.aliasBatchSize` (padrão 24) notas elegíveis do projeto sem aliases para o modelo atual (`note_aliases.model != llm.modelID`). Elegível = `status = 'confirmada'` ou `importance >= llm.aliasMinImportance` (padrão 0.45).
- `aliasPrompt` pede de 5 a 10 termos/expressões curtas em português e inglês (sinônimos, paráfrases, termos técnicos) por nota, respondendo JSON `{ "aliases": [{ "id": "note_...", "terms": [...] }] }`.
- Termos são sanitizados (minúsculas, 3–60 chars, máximo 12, sem duplicatas) e gravados em `note_aliases`; `Store.indexNote` reindexa a nota em `notes_fts` com os aliases anexados à coluna `evidence`. O fallback `LIKE` também pesquisa aliases.
- A chamada é registrada em `model_calls` (`kind='aux'`, `source='alias_notes'`) com tokens estimados e latência.
- Comando `/memoria reindexar` (`alias`/`aliases`) e endpoint `/v1/aliases/backfill` permitem regenerar aliases de notas existentes; `force: true` regenera as elegíveis em lotes de `aliasBatchSize`.

### 21.4 Estado global e prompts

- **Estado global**: `meta.llm_state = { until, reason, at, provider, model }`. `llmBlocked(store, config)` só considera bloqueado se `until > now` **e** provedor/modelo coincidirem com a configuração atual; trocar de provedor/modelo ignora o bloqueio antigo. `resetLLMStateIfChanged` (chamada no boot do `memd`) remove o estado antigo e acelera `run_after` de jobs pendentes para `now`. `markLLMBlocked` grava o bloqueio com provedor/modelo. `/v1/status` expõe `llm.provider`, `llm.providerID`, `llm.modelID`, `llm.blockedUntil` (0 se expirado) e `llm.reason`.
- **Prompts** (`llm.ts`): extração de turno (§8.2), extração de episódio (§8.3), reflexão de quadro (`reflectPrompt`, até 30 candidatos, resposta `{ "whiteboard": "..." }`, quadro limitado a 2000 chars) e aliases (§21.3).
- **Custo e orçamento**: `generateText` captura `usage.prompt_tokens`/`usage.completion_tokens` reais da API DeepSeek (com fallback para estimativa chars/4) e os chamadores gravam em `model_calls` (`kind='aux'`, fontes `extract_turn`, `extract_episode`, `alias_notes` e `reflect`). `auxUsageToday` soma tokens/chamadas auxiliares do dia UTC e compara com `llm.maxAuxTokensPerDay` (padrão 200 000) e `llm.maxAuxCallsPerDay` (padrão 400); ao exceder, as chamadas auxiliares são puladas e o sistema segue com o determinístico (`/v1/status` expõe `llm.budget` e `/v1/stats` expõe `auxiliary.bySource`). Jobs com `LLMError.permanent` ou não-rate-limited após 6 tentativas viram `falhou` e geram `job_falhou` em `discard_log`; rate-limited continuam em backoff.

## 22. Plugin do OpenCode

### 22.1 Configuração e inicialização

- `Plugin.define({ id: "memoria-estendida", setup(ctx) })`.
- `loadPluginConfig(ctx.options)` combina variáveis de ambiente, `options` do `opencode.json` e arquivo `~/.config/opencode/memoria.json` (este tem precedência menor; ver §24).
- Se `enabled === false`, encerra com log e não registra nada.
- Log de diagnóstico opcional (`debug: true`): escreve em `~/.memd/plugin.log` com rotação ao passar de 1 MB (trunca o arquivo). Nunca lança exceção.
- `MemdManager`:
  - `ensure()` é single-flight (reaproveita promessa em andamento).
  - Tenta `config.url` e `~/.memd/service.json.url`; valida com `/healthz` (500 ms) e `/v1/status`.
  - Se o PID de `service.json` estiver vivo mas não responder, aguarda até 3 s sondando a cada 200 ms para não iniciar um segundo daemon.
  - Se `autostart: true`, inicia o processo: `process.execPath <memdEntry> --port <port>` com `BUN_BE_BUN=1`, `MEMD_HOME`, `detached: true`, `stdio: "ignore"`, `cwd = dirname(dirname(entry))` (raiz do repositório/memd), `unref()`.
  - `memdEntry` padrão: `resolve(realpath(import.meta.dir), "../../memd/src/main.ts")`, resolvendo o symlink do plugin.
  - Aguarda até `startTimeoutMs` (6 s) sondando a cada 200 ms. Se falhar, retorna `undefined` e a sessão segue sem memória.
- Sessões: `sessionInfo` cacheia `ctx.session.get` por 60 s; identidade do projeto em cache permanente por diretório; snapshot git cacheado por 15 s.

### 22.2 Hooks

| Hook/evento | Comportamento |
| --- | --- |
| `ctx.session.hook("context")` | captura início do turno, chama `startTurn`/`inject` e aplica blocos (`applyInjection`); injeta somente leitura para subagentes (`compact`), ignora sessões sem diretório e quando `inject: false` |
| `ctx.session.hook("experimental.idle")` | lê histórico, `captureTurn`, chama `endTurn` com checklist e `failed`, limpa estado pendente; ignora `background` não vazio e não registra turnos de subagentes (somente leitura) |
| `ctx.tool.hook("execute.after")` | registra ferramentas não-`memory_*` em `/v1/evidence` (tool, status, input, output, branch e commit via `gitSnapshot`) para verificação independente; em erro, envia `/v1/attention` com debounce de 15 s por sessão |
| `ctx.event.subscribe({ types: ["session.step.ended"] })` | telemetria de tokens/custo/cache do modelo principal; `id = step_<event.id ?? assistantMessageID ?? Date.now()>` |
| `ctx.command.transform` | registra `/memoria` (inclui `reindexar` para regenerar aliases) e `/mem` |
| `ctx.tool.transform` | registra `memory_search`, `memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_plan`, `memory_map`, `memory_specialization`, `memory_snapshot`, `memory_metacognition`, `memory_focus`, `memory_strategy`, `memory_status` |

A limpeza retornada pelo `setup` aborta o `AbortController` da assinatura de eventos.

### 22.3 Comandos

Todos respondem como mensagem sintética (`ctx.session.synthetic({ sessionID, text, description: "memória" })`), truncada em 12 000 chars; não disparam o modelo. Prefixos `/memoria` ou `/mem`.

| Comando | Implementação |
| --- | --- |
| `/memoria` (ou `status`, `ajuda`, `help`) | resumo de contagens/LLM + ajuda |
| `/memoria buscar <termo>` (`search`) | `GET` via `/v1/search`; lista notas com score e turnos |
| `/memoria notas [termo]` (`notes`) | `/v1/notes?limit=80` |
| `/memoria lembrar <texto>` (`remember`) | `POST /v1/remember` |
| `/memoria esquecer <termo>` (`forget`) | `POST /v1/forget` sem confirmação (só candidatos + dica de IDs) |
| `/memoria esquecer-confirmar <ids...>` (`forget-confirm`) | `POST /v1/forget` com `confirm: true`; aceita tokens iniciados por `note_` |
| `/memoria tarefas` (`tasks`) | lista tarefas abertas |
| `/memoria tarefas-concluir <id>` | atualiza estado para `concluida` |
| `/memoria checklist` | lista itens de checklist com status e confirmações |
| `/memoria episodios` / `episódios` / `episodes` | lista até 20 episódios com lição |
| `/memoria sono` (`sleep`) | `POST /v1/sleep/run` |
| `/memoria guia` (`guide`) | `POST /v1/guide/refresh` |
| `/memoria exportar` (`export`) | markdown de `/v1/export` |
| `/memoria stats` | métricas de notas, episódios, checklist, modelo principal e auxiliar (30 dias) |
| `/memoria revalidar` | enfileira revalidação via `/v1/revalidate` (retorno imediato `queued: true`; a mensagem mostra contadores zerados até o job rodar) |
| `/memoria reindexar` (`alias`, `aliases`) | enfileira `/v1/aliases/backfill` para gerar aliases semânticos das notas sem aliases/modelo atual |
| `/memoria plano [ver <id>]` (`plan`) | lista planos do projeto ou exibe um plano com etapas/checkpoint |
| `/memoria mapa [módulo]` (`map`) | exibe o mapa geral ou o submapa do módulo informado |
| `/memoria mapa atualizar` | força `POST /v1/map/refresh` e mostra o resumo atualizado |
| `/memoria git` (`ledger`) | mostra os últimos commits do repositório git local de memória e eventos pendentes |
| `/memoria restaurar <sha> <note\|plan> <id>` | restaura uma nota ou um plano a partir de um snapshot do ledger git local |
| `/memoria sincronizar` (`sync`) | chama `/v1/ledger/pull` e importa edições manuais validadas de planos/notas do repo git para o SQLite |
| `/memoria snapshot [atualizar]` | lê `GET /v1/snapshot` ou força `POST /v1/snapshot/refresh` |
| `/memoria metacognicao [dias]` | relatório determinístico `GET /v1/metacognition` |

### 22.4 Ferramentas (`memory_*`)

| Ferramenta | Schema | Comportamento |
| --- | --- | --- |
| `memory_search` | `{ query (req), limit?, hybrid? }` | busca notas e turnos (híbrido ativo por padrão); retorna texto formatado + metadata de contagens |
| `memory_remember` | `{ text (req), type?, roles?, scope? }` | grava via `/v1/remember`; `scope: "agente"` promove para especialização; escrita só Software Engineer |
| `memory_forget` | `{ query?, noteIDs?, confirm? }` | sem `confirm=true` lista candidatos; com `confirm=true` remove os IDs/termo |
| `memory_task` | `{ action: list\|add\|update, id?, title?, state?, next_steps?, detail? }` | lista, adiciona ou atualiza tarefa |
| `memory_board` | `{ action: read\|write\|clear, content? }` | lê/grava/limpa quadro da sessão atual |
| `memory_plan` | `{ action: list\|get\|next\|create\|update\|add_step\|update_step\|checkpoint\|start_step\|release_lease\|record_result, ... }` | gerencia o plano versionado + máquina de estados: `next` retorna `run`/lease; `start_step` valida dependências/lease e inicia tentativa; `record_result` valida evidência independente/lease e avança estado |
| `memory_map` | `{ action: get\|list\|module\|refresh, module? }` | consulta o mapa geral do projeto, o submapa de um módulo (arquivos, símbolos, dependências, testes, comandos) ou regenera o mapa agora |
| `memory_specialization` | `{ action: list\|candidates\|promote\|demote, role?, noteID?, scope?, reason?, confirm? }` | especializações cross-project validadas (`agent_specializations`); promoção/rebaixamento só Software Engineer e com auditoria |
| `memory_snapshot` | `{ action: get\|module\|refresh, module? }` | Project Snapshot executivo/módulo; `refresh` só Software Engineer |
| `memory_metacognition` | `{ days?, verbose? }` | relatório determinístico de processo + recomendações baseadas em evidências |
| `memory_strategy` | `{ action: list\|recommend\|create\|apply\|validate\|retire, ... }` | estratégias validadas por experiência; mutações exigem Software Engineer/capability |
| `memory_status` | `{ verbose? }` | contagens; `verbose` acrescenta métricas de tokens/cache/custo |

Todas resolvem o projeto pela sessão via `projectForSession` e usam o mesmo `MemdManager.ensure()`; em indisponibilidade respondem `memd indisponível...` sem lançar. Ferramentas de escrita (e ações mutáveis de `memory_plan`/`memory_map`/`memory_specialization`/`memory_snapshot`) exigem sessão primária `software-engineer` e capability de escrita; subagentes/agentes desconhecidos são somente leitura.

### 22.5 Telemetria

- Assina apenas `session.step.ended`.
- Extrai `data.sessionID`, `assistantMessageID`, `tokens.{input,output,reasoning}`, `tokens.cache.{read,write}`, `cost`, `finish`, `event.created`.
- Envia fire-and-forget para `/v1/telemetry` (timeout 1200 ms); erros são ignorados.
- `INSERT OR REPLACE` por `id` garante deduplicação.

## 23. Contrato HTTP do memd

- Base padrão: `http://127.0.0.1:7099` (configurável `host`/`port`).
- Autenticação: `Authorization: Bearer <conteúdo de ~/.memd/token>` em todas as rotas **exceto** `GET /healthz`. Resposta 401 `{ "error": "unauthorized" }`. Rotas `POST` de escrita exigem também `x-memd-capability` válido emitido por `POST /v1/capability/issue` apenas para sessão primária `software-engineer`; negações vão para `~/.memd/security.log`. Exceções de leitura/telemetria: `/v1/inject`, `/v1/search`, `/v1/attention`, `/v1/compact`, `/v1/rag/retrieve`, `/v1/telemetry`, `/v1/evidence`, `/v1/capability/issue`.
- Corpo/resposta: JSON UTF-8; erros `{ "error": "..." }` com 400 (validação/JSON inválido), 404 `not_found` ou 500 (mensagem redigida, 500 chars). Erros de parse JSON retornam 400 `json_invalido`.
- `project` em corpo é `{ id, directory, remote? }`; `/v1/turn/*` e `/v1/attention` exigem esse formato (inclui criação do projeto); `/v1/inject` aceita o mesmo object via `resolveProject`.

| Método e rota | Corpo/query | Resposta / efeito |
| --- | --- | --- |
| `GET /healthz` | — | `{ ok: true, version: "0.3.0" }` (sem auth) |
| `GET /v1/status` | — | `{ ok, version, db, llm: { enabled, provider, providerID, modelID, blockedUntil, reason }, workerRunning, counts: { projects, sessions, slots, notes, hypotheses, episodes, tasks, pendingJobs }, lastSleep }` |
| `POST /v1/turn/start` | `{ project, sessionID, slotID?, messageID?, text, branch?, commit?, ts? }` | `{ enabled, slotID, reflex: { notes, slots }, saved?, forgot? }` |
| `POST /v1/turn/end` | `{ project, sessionID, slotID?, messageID?, userText?, assistantText?, tools?, branch?, commit?, ts?, checklistIDs?, failed? }` | `{ slotID, queued }`; aciona `worker.poke()` |
| `POST /v1/inject` | `{ project, sessionID, slotID?, query?, attention?, hybrid? }` (`hybrid` padrão `true` quando `embeddings.mode = "hash"`; `false` desliga) | `{ stable: { text, hash, tokens, frozen }, dynamic: { text, noteIDs, checklistIDs, hash, tokens }, now, slotID, projectID }` |
| `POST /v1/attention` | `{ project, sessionID, signal, query }` | `{ ids, text }` |
| `POST /v1/search` | `{ projectID, query, type?, includeHypotheses?, includeGlobal?, limit?, hybrid? }` (`hybrid` padrão `true` quando `embeddings.mode = "hash"`) | `{ notes: [{ id, type, status, statement, evidence, evidence_type, files, score }], slots: [{ id, session_id, ts, user_text (500), assistant_text (500) }] }` |
| `GET /v1/notes` | `?projectID&query&limit` (máx. 200, padrão 100) | `{ notes: [NoteRow + files] }`; com `query` usa busca; sem, válidas do projeto |
| `GET /v1/slots` | `?projectID&limit` (máx. 200, padrão 30) | `{ slots: [SlotRow] }` |
| `POST /v1/remember` | `{ project, sessionID?, text, type?, scope? }` | resultado de `saveExplicit` (`{ note?, duplicate?, rejected? }`); cria slot pseudo manual |
| `POST /v1/forget` | `{ projectID, query?, noteIDs?, confirm?, removeTurns? }` | sem confirm: `{ preview: true, candidates: [...] }`; com confirm: `{ preview: false, notes, deleted, slotsDeleted }` |
| `GET /v1/tasks` | `?projectID` | `{ tasks: [TaskRow] }` (abertas, até 100) |
| `POST /v1/tasks` | `{ projectID, action?, id?, title?, state?, next_steps?, detail? }` | se `action === "update"` ou `id`: `{ task }` via `updateTask`; senão cria via `upsertTask` com `title` obrigatório |
| `GET /v1/episodes` | `?projectID` | `{ episodes: [EpisodeRow] }` (até 100) |
| `POST /v1/episodes/consolidate` | `{ projectID }` | enfileira `extract_episode` para episódios não consolidados (até 50), `{ queued }` |
| `POST /v1/episodes/apply` | `{ episodeID, goal?, outcome?, symptom?, lesson?, conditions?, evidence?, trigger?, instruction? }` | resultado de `applyEpisodeLesson` |
| `GET /v1/checklist` | `?projectID` | `{ items: [ChecklistRow] }` |
| `POST /v1/checklist/approve` | `{ id }` | `{ item }` |
| `POST /v1/checklist/retire` | `{ id }` | `{ retired: boolean }` |
| `GET /v1/whiteboard` | `?projectID&sessionID` | `{ board: { content, version, updated_at } \| null }` |
| `POST /v1/whiteboard` | `{ projectID, sessionID, content?, clear? }` | `{ cleared: true }` ou `{ content, version, updated_at }` |
| `POST /v1/sleep/run` | `{ projectID }` | `{ episodes, merged, guide, queuedEpisodes }`; aciona `worker.poke()` e pode enfileirar `alias_notes` |
| `POST /v1/aliases/backfill` | `{ projectID, force? }` | enfileira job `alias_notes` para notas sem aliases do modelo atual; `force: true` regenera os aliases elegíveis em lotes de `aliasBatchSize`; `{ queued, force }` |
| `GET /v1/plans` | `?projectID=&planID=&status=` | `{ plan }` se `planID`; senão `{ plans: [PlanView] }` |
| `POST /v1/plans` | `{ project, sessionID?, title?, goal?, scope?, acceptance?, risks?, steps? }` | cria plano + etapas; `{ plan }` |
| `POST /v1/plans/update` | `{ projectID, planID, title?, goal?, scope?, acceptance?, status?, currentStepID?, checkpoint?, risks? }` | `{ plan }` |
| `POST /v1/plans/step` | `{ projectID, planID, stepID?, title?, description?, status?, dependsOn?, acceptance?, noteIDs?, slotIDs?, files?, commitSha? }` | sem `stepID` adiciona etapa; com `stepID` atualiza; `{ plan }` |
| `POST /v1/plans/checkpoint` | `{ projectID, planID, checkpoint, currentStepID? }` | salva checkpoint/etapa atual; `{ plan }` |
| `GET /v1/ledger` | `?projectID=` | `{ projectID, repo, pending, commits (50), events (100, payload redigido) }` |
| `POST /v1/ledger/commit` | `{ projectID, snapshot? }` | com `snapshot: true` registra `ledger.snapshot` (snapshot completo); executa `flushProjectLedger` e retorna `{ committed, sha?, events?, files?, reason? }` |
| `POST /v1/ledger/pull` | `{ projectID }` | sincroniza edições manuais do repo git para SQLite (`syncFromGit`); retorna `{ updated, plans, notes, errors }` |
| `POST /v1/ledger/restore` | `{ projectID, commitSha, entityType: "note"\|"plan", entityID }` | restaura snapshot do git para o SQLite (reindexa FTS/embedding/aliases no caso de nota; recria etapas no plano) e registra evento `*.restored`; retorna `{ restored, entityType, entityID, entity?, reason? }` |
| `GET /v1/map` | `?projectID=&module=` | sem `module`: `{ map: ProjectMapView, modules: [ModuleMapView] }`; com `module`: `{ module: ModuleMapView }` |
| `POST /v1/map/refresh` | `{ projectID, force? }` | reescaneia o projeto; se `fingerprint` não mudou (e `force` não é true), não cria nova versão/evento/commit; retorna `{ ok: true, changed, map }` |
| `POST /v1/guide/refresh` | `{ projectID }` | `{ text, written? }` |
| `POST /v1/compact` | `{ projectID, sessionID }` | `{ text }` (estado de trabalho) |
| `POST /v1/revalidate` | `{ projectID, run? }` | com `run: true`: `{ checked, stale }`; senão enfileira e retorna `{ queued: true }` |
| `POST /v1/telemetry` | `{ id?, kind?, source?, sessionID, projectID?, ts?, messageID?, tokens?: { input, output, reasoning, cache: { read, write } }, cost?, latencyMs?, finish?, providerID?, modelID? }` | `{ ok: true }`; `INSERT OR REPLACE` em `model_calls` |
| `GET /v1/stats` | `?projectID` | janela de 30 dias: `notes` por tipo/status, `totals`, `model` (calls, inputTokens, outputTokens, cacheRead, cacheHitRate, costUSD), `auxiliary` (calls, inputTokens, outputTokens), `jobs` por estado, `lastSleep` |
| `GET /v1/export` | `?projectID` | `{ markdown }` |
| `GET /v1/discard` | `?projectID` | `{ discards: [{ ts, reason, payload (redigido, 500) }] }` (últimos 100) |

### Rotas adicionadas nas fases recentes

| Método e rota | Efeito |
| --- | --- |
| `POST /v1/capability/issue` | emite capability de escrita em memória para sessão primária `software-engineer` (recusa subagentes/outros agentes) |
| `POST /v1/evidence` | registra evento de ferramenta (tool/status/input/output/branch/commit) em `tool_evidence` para verificação independente |
| `POST /v1/notes/archive` / `POST /v1/notes/restore` / `POST /v1/notes/purge` | arquiva (`valid=0, archived=1`), restaura intencionalmente (`/v1/notes/restore`) ou expurga com confirmação/reconstrói o ledger local; `/v1/privacy` descreve destinos sem conteúdo |
| `GET /v1/plans/next` | plano/etapa atual, prontas/bloqueadas, `run` (estado, tentativas, ciclos, lease), resumo do mapa/módulos |
| `POST /v1/plans/lease` / `POST /v1/plans/release` | adquire/renova ou libera lease exclusivo de execução por sessão |
| `POST /v1/plans/start` | adquire lease e inicia a próxima etapa pronta (valida dependências e limite de 3 tentativas) |
| `POST /v1/plans/result` | registra resultado estruturado; `completed` exige evidência independente (`tool_evidence`/commit/slots) e, se houver `doneWhen`, todos os critérios estruturados |
| `POST /v1/plans/verify` | verifica critérios `doneWhen` da etapa (`test`, `command`, `file_exists`, `file_content`, `commit`, `manual`) sem alterar estado |
| `GET /v1/agent/context` | camadas CAAA (canônica/adaptativa/projeto/foco/dinâmica) por agente + tokens |
| `GET /v1/agent/specializations` / `/candidates` | lista especializações/candidatos cross-project |
| `POST /v1/agent/specializations/promote` / `/demote` | promove/rebaixa especialização com validação e auditoria (bloqueia conteúdo sensível) |
| `GET /v1/snapshot` / `GET /v1/snapshot/markdown` | Project Snapshot executivo/módulo em JSON/Markdown com seções/hashes e saúde ligada ao commit |
| `POST /v1/snapshot/refresh` | gera snapshot incremental determinístico e registra `snapshot.updated` |
| `GET /v1/metacognition` | relatório determinístico de processo (planos/tentativas/ferramentas/modelos/RAG/memória/erros/learning) e recomendações |
| `GET /v1/memory/utility` | utilidade de memórias (`memory_utility`) e resultados atribuídos (`memory_outcomes`) para o projeto |
| `GET /v1/strategies` / `POST /v1/strategies` / `/select` / `/apply` / `/validate` / `/retire` / `GET /v1/strategies/tracking` | estratégias validadas por experiência (`agent_strategies`/`strategy_applications`/`strategy_tracking` em 4 estados) |

Observações de contrato:
- IDs de telemetria padrão quando omitidos: `<kind>_<sessionID>_<messageID ?? random>`.
- `cacheHitRate = cache_read / (input + cache_read)` (arredondado em 3 casas).
- `/v1/forget` sem `confirm` retorna candidatos até 10.

## 24. Configuração e variáveis de ambiente

### 24.1 Serviço — `~/.memd/config.json`

Carregado por `loadConfig` com merge recursivo sobre defaults; se o arquivo não existir, é criado com os defaults.

| Chave | Padrão | Efeito |
| --- | --- | --- |
| `host` | `127.0.0.1` | interface de escuta |
| `port` | `7099` | porta (sobrescrita por `--port`) |
| `db` | `~/.memd/memoria.db` | caminho do SQLite |
| `tokenFile` | `~/.memd/token` | arquivo do Bearer token |
| `locale` | `pt` | rótulos da injeção (`pt`/`en`) |
| `llm.enabled` | `true` | liga/desliga modelo auxiliar (determinístico sempre ativo) |
| `llm.provider` | `opencode` | `opencode` (serviço local do app) ou `deepseek` (API DeepSeek) |
| `llm.providerID` | `opencode` | provider no serviço local quando `provider = "opencode"` |
| `llm.modelID` | `deepseek-v4.1-flash-free` | modelo auxiliar; para `provider = "deepseek"`, usar `deepseek-flash` ou `deepseek-v4-pro` |
| `llm.serviceFile` | `~/.local/state/opencode/service.json` | descritor do serviço OpenCode |
| `llm.timeoutMs` | `60000` | timeout da chamada auxiliar |
| `llm.maxNotesPerTurn` | `3` | máximo de notas propostas pelo modelo por turno |
| `llm.maxInputChars` | `12000` | orçamento de caracteres do extrato do turno no prompt |
| `llm.apiBase` | `https://api.deepseek.com` | base da API OpenAI-compatible da DeepSeek |
| `llm.apiKeyEnv` | `DEEPSEEK_API_KEY` | variável de ambiente com a chave (prioridade) |
| `llm.apiKeyFile` | `~/.memd/deepseek.key` | arquivo alternativo da chave (modo `600`) |
| `llm.maxOutputTokens` | `800` | `max_tokens` nas chamadas à API DeepSeek |
| `llm.semanticAliases` | `true` | gera aliases de busca via LLM e os indexa no FTS |
| `llm.maxAuxTokensPerDay` | `200000` | teto diário (UTC) de tokens de entrada+saída das chamadas auxiliares; `0` desliga |
| `llm.maxAuxCallsPerDay` | `400` | teto diário (UTC) de chamadas auxiliares; `0` desliga |
| `llm.aliasMinImportance` | `0.45` | notas com importância abaixo disso só recebem aliases se forem `confirmada` |
| `llm.aliasBatchSize` | `24` | máximo de notas por job de geração de aliases |
| `llm.skipTrivialTurns` | `true` | pula extração auxiliar em turnos curtos sem ferramentas/atividades/padrões determinísticos |
| `sleep.idleMinutes` | `30` | ociosidade para autosono |
| `sleep.checkEveryMinutes` | `5` | define intervalo do worker: `min(15 s, checkEvery/6)`, piso 2 s |
| `sleep.maxSlotsPerRun` | `200` | máximo de turnos segmentados por sono |
| `injection.stableTokens` | `800` | teto total efetivo do bloco estável (título + seções + regras) |
| `injection.dynamicTokens` | `1400` | orçamento do adendo; a seção de resultados usa 40% |
| `injection.preferenceTokens` | `220` | orçamento da seção Preferências do estável |
| `injection.projectTokens` | `420` | orçamento da seção Projeto do estável |
| `injection.taskTokens` | `140` | orçamento da seção Tarefas do estável |
| `injection.whiteboardTokens` | `800` | orçamento do quadro (convertido em `*4` chars no corte) |
| `injection.maxHypotheses` | `2` | máximo de notas `hipotese` injetadas no adendo dinâmico |
| `injection.planTokens` | `180` | orçamento do resumo do plano ativo no adendo dinâmico |
| `git.enabled` | `true` | liga o espelho da memória em repositório git local por projeto |
| `git.repoDir` | `~/.memd/repos` | diretório base; cada projeto fica em `<repoDir>/<projectID>/` |
| `git.commitDelayMs` | `2000` | debounce para agrupar eventos em um único commit |
| `git.authorName` | `Memória Estendida` | autor dos commits locais do ledger |
| `git.authorEmail` | `memoria@local` | e-mail dos commits locais do ledger |
| `git.syncFromGit` | `true` | importa edições manuais em `plans/*/steps.json`/`notes/*.json` do repo git para o SQLite (worker + `/v1/ledger/pull`) |
| `map.enabled` | `true` | liga o mapa automático do projeto e os submaps por módulo |
| `map.autoRefresh` | `true` | agenda `map_refresh` automaticamente em início/fim de turno com arquivos alterados/commit diferente e no `sleep` |
| `map.maxFiles` | `5000` | máximo de arquivos de código escaneados |
| `map.maxFileBytes` | `512000` | arquivos maiores não têm conteúdo analisado (só listados) |
| `map.refreshDelayMs` | `3000` | debounce para agrupar pedidos de atualização |
| `map.injectTokens` | `180` | orçamento do resumo do mapa no adendo dinâmico |
| `embeddings.mode` | `hash` | `hash` gera embeddings locais e ativa o híbrido por padrão na injeção/busca; `off` desativa |
| `embeddings.dim` | `512` | dimensão dos embeddings (busca híbrida de notas usa 512 fixo) |
| `reflection.enabled` | `false` | portão do job `reflect` |
| `guide.mode` | `off` | `off`/`instructions` só persistem no banco; `file` escreve bloco em `AGENTS.md` |
| `triggers.repeatError` | `2` | declarado; sem detector automático implementado |
| `triggers.editsWithoutTest` | `3` | declarado; sem detector automático implementado |
| `exclude` | `[]` | diretórios excluídos de início/fim de turno (match por igualdade/prefixo) |

> **Extensões recentes de configuração:** `rag.*` (Multi-RAG: canais/orçamento/feedback), `git.*` (ledger local + `syncFromGit`), `map.*` (mapa automático), `agents.*` (orçamento CAAA), `snapshot.*` (`includeInInject: true`, `reinjectAfterTurns: 25`), `attention.*` (AFM, incluindo `attention.neural.*` e `attention.neural.rl.*` para fator neural/RL por projeto) e `embeddings.mode` inclui opcional `semantic-local` com fallback para `hash` (padrão continua `hash`). Detalhes em [MULTIRAG.md](MULTIRAG.md), [SEGURANCA.md](SEGURANCA.md), [SNAPSHOT.md](SNAPSHOT.md), [ATENCAO.md](ATENCAO.md) e [CAAA.md](CAAA.md).

### 24.2 Plugin — `~/.config/opencode/memoria.json`

Precedência em `loadPluginConfig`: ambiente (`MEMORIA_ENABLED`, `MEMORIA_URL`, `MEMORIA_MEMD_ENTRY`) → `options` do `opencode.json` → arquivo `memoria.json` → defaults. Caminho do arquivo pode ser mudado por `MEMORIA_CONFIG`.

| Chave | Padrão | Efeito |
| --- | --- | --- |
| `enabled` | `true` | chave-mestra do plugin |
| `autostart` | `true` | inicia `memd` sob demanda se ausente |
| `url` | `http://127.0.0.1:7099` | URL preferencial do `memd` |
| `tokenFile` | `~/.memd/token` | token Bearer |
| `memdEntry` | `""` (autodetectado) | caminho de `memd/src/main.ts` |
| `port` | `7099` | porta passada no autostart |
| `timeoutMs` | `1500` | timeout HTTP padrão do cliente |
| `startTimeoutMs` | `6000` | espera pelo daemon após spawn |
| `inject` | `true` | liga o hook de injeção |
| `commands` | `true` | registra `/memoria` e `/mem` |
| `tools` | `true` | registra ferramentas `memory_*` |
| `telemetry` | `true` | assina `session.step.ended` |
| `debug` | `true` | grava log em `~/.memd/plugin.log` |

Timeouts específicos no cliente: `endTurn` mínimo 3000 ms, `inject` mínimo 2500 ms, `search`/`notes`/etc. usam `timeoutMs` (1500 ms), `compact` 8000 ms, `sleep`/`revalidate` 15 000 ms, `telemetry` 1200 ms.

### 24.3 Variáveis de ambiente

| Variável | Consumidor | Efeito |
| --- | --- | --- |
| `MEMD_HOME` | memd, plugin, memdctl, install | diretório de dados (padrão `~/.memd`) |
| `MEMD_CONFIG` | memd | caminho alternativo de `config.json` |
| `MEMORIA_CONFIG` | plugin | caminho alternativo de `memoria.json` |
| `MEMORIA_ENABLED` | plugin | sobrescreve `enabled` (`"false"`/`"0"` desligam) |
| `MEMORIA_URL` | plugin | sobrescreve `url` |
| `MEMORIA_MEMD_ENTRY` | plugin | sobrescreve `memdEntry` |
| `MEMORIA_BUN` | install, memdctl | caminho do binário Bun/OpenCode CLI |
| `OPENCODE_SERVICE_FILE` | memd (LLM) | caminho alternativo do `service.json` do OpenCode |
| `BUN_BE_BUN` | scripts/plugin | usado para executar o CLI do OpenCode como Bun |

## 25. Instalação e operação

### 25.1 Instalação (`scripts/install.sh`)

1. Descobre o Bun/OpenCode (`MEMORIA_BUN`, `bun`, `opencode-cli` ou o CLI embutido do app em `~/Library/Application Support/ai.opencode.desktop/cli/*/opencode-cli`).
2. Cria `~/.config/opencode/plugins/memoria -> <repo>/plugin` (symlink).
3. Registra o plugin em `~/.config/opencode/opencode.json` via `merge-opencode.ts`: preserva o restante, remove entradas antigas que contenham `memoria` ou apontem para o mesmo alvo, adiciona `{ package: "<caminho do symlink>", options: {} }` em `plugins[]`, faz backup `.bak` e exige JSON estrito (comentários JSONC abortam sem sobrescrever).
4. Cria `~/.config/opencode/memoria.json` se ausente (mantém existente).
5. Cria `~/.memd/config.json` se ausente.
6. Gera `~/.memd/token` (32 bytes hex via openssl ou Bun) se ausente.
7. Inicia o `memd` via `memdctl start`.
8. Requer reiniciar o OpenCode para carregar o plugin.
9. Opcionalmente, para usar a API DeepSeek, execute `BUN_BE_BUN=1 "$CLI" scripts/deepseek-key-ui.ts`, abra `http://127.0.0.1:7199` e salve a chave; isso grava `~/.memd/deepseek.key` (`600`), configura `llm.provider = "deepseek"` / `modelID = "deepseek-flash"` e reinicia o `memd`. Também é possível definir `DEEPSEEK_API_KEY` no ambiente do daemon.

### 25.2 Controle do daemon (`scripts/memdctl`)

- `memdctl start [args]` — inicia em background com `nohup`, log em `~/.memd/memd.log`; espera PID em `service.json` por até 10 s.
- `memdctl stop` — SIGTERM (espera ~3 s, depois SIGKILL), remove `service.json`.
- `memdctl restart [args]`
- `memdctl status` — executa `main.ts --check` (imprime JSON com versão, PID, serviço, alive, db, jobs pendentes, lastSleep) e, se rodando, `GET /v1/status`.
- `memdctl logs [N|-f]` — últimas N linhas (padrão 100) ou segue.
- `memdctl sleep` — executa `main.ts --sleep` (todos os projetos não excluídos).
- `memdctl forget <projectID> [termo]` ou `--confirm <noteID...>` — chama `/v1/forget`.
- `memdctl doctor` — mostra repo, bun, memd home, db, token, service, estado, symlink do plugin e `opencode.json`.

`main.ts`:
- `--check`: imprime diagnóstico JSON e fecha o store.
- `--sleep`: roda `sleepProject` em todos os projetos não excluídos e imprime `{ ok, results }`.
- `--port N`: sobrescreve a porta.
- `--no-worker`: sobe HTTP sem worker.
- `--version`: imprime `0.3.0`.
- Ao subir como daemon: se já existir processo vivo com PID diferente em `service.json`, sai com código 3; remove `service.json` obsoleto; cria o worker e o servidor; ao escutar grava `service.json` atomicamente com `url`, `host`, `port`, `pid`, `version`, `startedAt`, `db`; em `SIGINT`/`SIGTERM` para o worker, fecha o servidor, remove `service.json` se ainda for o próprio PID, fecha o store e sai (fallback de 2 s).
- `EADDRINUSE` sai com código 3.

### 25.3 Backup, atualização e desinstalação

- Backup: pare o daemon e copie `memoria.db` (e `-wal`/`-shm` se existirem) junto com `token` e `config.json`; ou use a API de backup do SQLite.
- Restauração: pare, substitua o banco, remova `-wal`/`-shm` antigos, inicie.
- Atualização de código: o plugin é symlink (recarregado pelo watcher do OpenCode); para o `memd`, reinicie com `memdctl restart`.
- Desinstalação: pare o daemon, remova o symlink, `memoria.json`, a entrada correspondente em `opencode.json` e, opcionalmente, `~/.memd`. Procedimentos detalhados e solução de problemas estão em [OPERATIONS.md](OPERATIONS.md).

## 26. Segurança e privacidade

> Controles atuais de escrita/leitura, capability, sync Git validado e confidencialidade na especialização estão detalhados em [SEGURANCA.md](SEGURANCA.md); a orquestração/lease/verificação em [ORQUESTRACAO.md](ORQUESTRACAO.md).

- **Rede**: o `memd` escuta por padrão só em `127.0.0.1`. Se `host` for alterado, não há TLS embutido.
- **Autenticação**: Bearer token comparado de forma simples; token com no mínimo 32 chars em `~/.memd/token` modo `600`, diretório `~/.memd` modo `700`. O `ensureToken` recria o token se ausente/curto e força `chmod 600`.
- **Segredos**: redação antes da persistência (§7) e antes da resposta de `/v1/discard`; prompts ao LLM auxiliar são montados a partir de slots já redigidos. A senha do serviço local do OpenCode é lida do arquivo de serviço a cada chamada e não é gravada no banco.
- **API DeepSeek**: a chave é lida de `DEEPSEEK_API_KEY` ou de `~/.memd/deepseek.key` (modo `600`, diretório `~/.memd` modo `700`); nunca é gravada no banco, em logs ou no repositório. A tela `scripts/deepseek-key-ui.ts` escuta apenas `127.0.0.1:7199`, aceita um único envio e valida o prefixo `sk-`. O endpoint `/api/experimental/generate/text` e o `/chat/completions` usam timeout via `AbortSignal.timeout`.
- **Escopo do armazenamento**: todo conteúdo de memória fica em `~/.memd/memoria.db` (não versionado); o repositório não contém dados de memória, token nem chave de API.
- **Privilégio de remoção**: `memory_forget` e `/memoria esquecer` só removem com confirmação explícita de IDs (`confirm=true`), após pré-visualização.
- **Dados injetados**: o prompt de sistema inclui uma regra explícita de precedência do código/testes/arquivos atuais e alerta que hipóteses devem ser verificadas. O conteúdo é delimitado em seções fixas com rótulos de status e tipo.
- **Subagentes**: sessões com `parentID` recebem injeção somente leitura compacta (memória/plano/mapa/snapshot) e não registram turnos nem escrevem memória; papéis/agentes desconhecidos também são somente leitura.

## 27. Telemetria, estatísticas e descartes

- **Modelo principal**: eventos `session.step.ended` assinados pelo plugin; cada passo vira uma linha `model_calls` com `kind='primary'`, `source='step'`, tokens (input/output/reasoning/cache read/write), custo, finish. Deduplicado por `id`.
- **Modelo auxiliar**: `memd` grava `kind='aux'` com `source='extract_turn'` (extração de turno) e `source='alias_notes'` (aliases semânticos), com provider/modelo efetivos, tokens estimados por caracteres/4 e latência real. A extração de episódios ainda não grava `model_calls`.
- **`GET /v1/stats`** (janela de 30 dias):
  - `notes`: contagem por tipo e status de notas válidas;
  - `totals`: notas, hipóteses, episódios, tarefas abertas, checklist ativa;
  - `model`: chamadas, input, output, cacheRead, `cacheHitRate = cacheRead / (input + cacheRead)`, custo;
  - `auxiliary`: chamadas, input, output;
  - `jobs`: contagem por estado;
  - `lastSleep`.
- **`/v1/discard`**: últimos 100 registros do projeto, payload redigido e cortado em 500 chars. Motivos observáveis: `pedido_explicito:<motivo>`, `llm_bloqueado`, `extracao_falhou`, `job_falhou`, entre outros.
- **Logs**: `~/.memd/memd.log` (stdout/stderr do daemon) e `~/.memd/plugin.log` (diagnóstico do plugin, rotação em 1 MB, controlado por `debug`).

## 28. Benchmark e testes

### 28.1 Testes

- `bun test` (ou `BUN_BE_BUN=1 "$CLI" test` usando o CLI do OpenCode):
  - `plugin/test/messages.test.ts` — captura de mensagens (usuário, assistente, ferramentas, timestamps).
  - `plugin/test/plugin.test.ts` — integração com daemon real em diretório temporário: hooks/ferramentas/comandos, injeção, consolidação, escrita negada a subagente.
  - `memd/test/search.test.ts`, `token-budget.test.ts`, `map.test.ts`, `ledger-plan.test.ts`, `rag.test.ts`, `graph.test.ts`, `indexing.test.ts` — busca, orçamento, mapa, ledger/plano, Multi-RAG, grafo e indexação.
  - `memd/test/agent-context.test.ts`, `specializations.test.ts` — CAAA (papéis, foco dinâmico, estados canônicos, especialização cross-project, candidatos).
  - `memd/test/security.test.ts`, `p0-security.test.ts` — permissões canônicas, injeção como dado, capability de escrita, `syncFromGit` validado e confidencialidade.
  - `memd/test/orchestration.test.ts` — máquina de estados, lease, dependências, limites 3/5 e verificação independente.
  - `memd/test/snapshot.test.ts`, `snapshot-phase2.test.ts` — PSE: determinismo/incremental, saúde por commit, ledger, refresh e injeção/dedup por sessão.
  - `memd/test/metacognition.test.ts` — sinais/recomendações determinísticas, endpoint e ausência de escrita.
  - `memd/test/acceptance.test.ts` — critérios `doneWhen` estruturados, verificação por critério, path traversal e bloqueio de conclusão parcial.
  - `memd/test/outcomes.test.ts` — atribuição memória→resultado, utilidade limitada e sinal `learning` na metacognição.
  - `memd/test/strategies.test.ts` — estratégias validadas por experiência, recomendação, injeção e atribuição.
- Typecheck: `tsc --noEmit -p tsconfig.json` (via `npm run typecheck` ou CLI).
- Resultado de referência atual: **47 testes passando em 20 arquivos (598 asserções)**.

### 28.2 Benchmark (`bench/run.ts`)

- Executa em `MEMD_HOME` temporário (não toca `~/.memd`), com `llm.enabled = false`, medindo componentes determinísticos.
- Fixture: 36 turnos em 3 sessões, com 8 fatos plantados (preferências, restrições, decisões, comandos) no meio de ruído, e uma sessão separada de perguntas para a injeção dinâmica.
- Portões:
  - **A — Recall de longo horizonte**: `recall@5 ≥ 0.90`.
  - **B — Injeção A/B**: cobertura com memória `≥ 0.80`; linha de base sem memória `≤ 0.10` (com orçamentos estáveis zerados para forçar o adendo).
  - **C — Precisão do verificador**: precisão `≥ 0.95`, recall `≥ 0.90`, falsos positivos `≤ 1` (8 propostas válidas + 8 inventadas).
  - **D — Cache e orçamento**: hashes distintos do bloco estável `≤ 1`; tokens estáveis `≤ 1200`; dinâmicos `≤ 2000`.
  - **E — Portão do checklist**: ativo após 1 (`≤ 0`), após 2 (`≤ 0`), após 3 (`≥ 1`); aposentado após falhas.
  - **F — Recuperação ampliada com sinônimos**: corpus sintético de 396 notas (12 fatos confirmados, 24 hipóteses concorrentes e 360 notas de ruído), 36 consultas (termos originais, um sinônimo e dois sinônimos), busca com `hybrid: true` e expansão lexical; portões `recall original@10 ≥ 0.90`, `1 sinônimo@10 ≥ 0.80`, `2 sinônimos@10 ≥ 0.50`, `média@10 ≥ 0.75`.
  - **G — Preferência por confirmação**: nas mesmas 36 consultas, a nota confirmada deve aparecer antes da hipótese concorrente no ranking; portão `confirmada_antes_da_hipótese ≥ 0.80`.
- `bench/run.ts --json` emite o relatório completo; saída 1 se algum portão falhar. Resultado de referência atual: PASSOU (A–E como antes; F recall 1/1/1 com média 1,0 em 396 notas; G 36/36 consultas com confirmada à frente das hipóteses).

### 28.3 Recall real com aliases (`bench/alias-recall.ts`)

- Faz snapshot consistente do banco real via `VACUUM INTO` (padrão `~/.memd/memoria.db`, ou `MEMD_DB`), cria duas cópias (com e sem `note_aliases`), reindexa o FTS em ambas e avalia `searchNotes` com `hybrid: true`, limite 5.
- Gera duas famílias de consultas: termos exclusivos dos aliases de cada nota (que não aparecem no enunciado/evidência) e consultas de controle com termos do enunciado.
- **Medição inicial de 2026-12-15** (4 notas reais, 20 consultas de alias, 4 de controle):
  - consultas de alias: **20/20 (100%) com aliases vs 5/20 (25%) sem aliases**;
  - consultas de controle: 4/4 (100%) com e sem aliases.
- **Nova medição após otimizações** (34 notas reais, 173 consultas de alias, 34 de controle):
  - consultas de alias: **169/173 (97,7%) com aliases vs 42/173 (24,3%) sem aliases**;
  - consultas de controle: 33/34 (97,1%) com e sem aliases.
- O corpus real ainda é modesto; os resultados são validações funcionais do mecanismo de aliases, não provas estatísticas amplas.

### 28.4 Benchmark de tarefa longa (`bench/long-task.ts`)

- Roda em `MEMD_HOME` temporário, sem tocar `~/.memd` e sem LLM.
- Simula projeto com módulos `src/auth`/`src/api`/`tests`, turnos determinísticos, plano com etapas/dependências/aceite/riscos, mapa automático, interrupções e retomadas de sessão, evolução de código/mapa/checkpoint, conclusão do plano e rollback de nota pelo ledger git.
- Mede tokens injetados (bloco estável, adendo dinâmico e plano+mapa) e agrupamento de eventos em commits do ledger.
- Portões: continuidade ≥ 0,9; rollback = 1; stable ≤ 800; dynamic ≤ 1400; plano+mapa ≤ 360 (`planTokens` + `map.injectTokens`); ≥ 3 commits; ≥ 1,5 eventos/commit.
- Resultado de referência (2026-12-15, após PSE): **PASSOU** — continuidade 1; rollback 1; stable máx. 129; dinâmico máx. 567; plano+mapa máx. 224 tokens; 3 commits para 21 eventos. O adendo agora inclui o snapshot compacto. Detalhes atualizados em `bench/README.md`.

### 28.5 Medição com LLM real (`bench/llm-agent.ts`)

- Opcional (`--live`), usa a API DeepSeek configurada (chave em `~/.memd/deepseek.key` ou `DEEPSEEK_API_KEY`) e banco temporário; não toca `~/.memd/memoria.db`.
- Compara respostas COM memória+plano+mapa vs SEM contexto em 4 perguntas sobre o projeto (comando de testes, decisão do refresh token, etapa/checkpoint do plano, módulos/testes do mapa); pontua por palavras esperadas e conta tokens reais.
- Resultado de referência (deepseek-flash, 2026-12-15): **COM memória 4/4 vs SEM memória 1/4**; tokens com memória 1733 vs sem 1065 (8 chamadas). O check de decisão usa palavras literais; respostas paráfrase podem variar.

### 28.6 Outros benchmarks

- `bench/caaa.ts` — camadas CAAA: isolamento entre projetos/papéis, imutabilidade canônica após promoção/injeção, contenção de prompt injection, prefixo estável, auditoria e tokens.
- `bench/snapshot.ts` — Project Snapshot: retomada após interrupção, deduplicação por sessão, recortes Builder/Planner, reutilização incremental, invalidação por commit/dirty, espelho Git e orçamento de tokens.
- `bench/experience.ts` — ganho de experiência multi-projeto/multi-tarefa (sem/candidatas/validadas; holdout; 4 estados; sem crédito indevido).
- `bench/strategies.ts` — estratégias validadas por experiência: promoção cross-project, recomendação, injeção, atribuição de outcome e calibração de thresholds (precisão/recall 0,967).
- `bench/project-agent.ts --live` — projeto multi-etapa com LLM real: interrupção/retomada, tentativa falha, regras/arquivos/aceite, avaliação tolerante a paráfrase, tokens e latência; referência atual 4/4 com contexto vs 1/4 sem (deepseek-flash).
- `bench/llm-agent.ts --live` — A/B de 4 perguntas com/sem memória; referência 4/4 vs 1/4.

## 29. Limitações, nuances e extensões futuras

Limitações conhecidas e decisões explícitas:

- **Sem backfill**: sessões anteriores à instalação não são importadas.
- **Embeddings**: o padrão é hashing local determinístico (`hash-v2`, 512 dims) com alinhamento por sinônimos PT/EN; existe provider opcional `semantic-local` (Ollama/OpenAI-compatible) com fallback para hash, não ativado por padrão. A API DeepSeek não oferece endpoint de embeddings; cobertura semântica adicional vem de aliases via chat (`note_aliases`) e do léxico PT/EN. Sinônimos fora do léxico/aliases ainda têm cobertura limitada. O híbrido é ativo por padrão quando `embeddings.mode === "hash"` (plugin envia `hybrid: true`); pode ser desligado com `hybrid: false`.
- **LLM auxiliar sujeito a 429**: `llm_state` com backoff por provedor/modelo; jobs rate-limited permanecem reprocessando; o extrator determinístico continua. Alternativamente, use `llm.provider = "deepseek"` (API DeepSeek) para evitar a cota gratuita do OpenCode; trocar provedor/modelo limpa o bloqueio anterior. `maxNotesPerTurn` e `maxInputChars` limitam custo.
- **Aliases em lotes**: cada job `alias_notes` processa até `llm.aliasBatchSize` (padrão 24) notas elegíveis do projeto e só é enfileirado na consolidação/sono ou por `/memoria reindexar` (`/v1/aliases/backfill`), não a cada turno; em projetos com muitas notas pode ser necessário repetir a reindexação até cobrir todas. Hipóteses com importância abaixo de `llm.aliasMinImportance` não recebem aliases.
- **Captura de turno depende de `ctx.session.context`**: sessões muito longas custam leitura no idle; textos e ferramentas são truncados (§7).
- **Estado pendente em memória do plugin**: recarga no meio do turno pode duplicar slot (mitigado criando/atualizando pelo mesmo `slot_${messageID}` quando disponível).
- **`sessions.stable_text` congelado**: mudanças de notas durante a sessão só afetam o estável se invalidarem o bloco; normalmente entram pelo adendo dinâmico.
- **Orçamento diário auxiliar**: `llm.maxAuxTokensPerDay`/`llm.maxAuxCallsPerDay` usam o dia UTC e os tokens registrados em `model_calls` (`kind='aux'`); ao exceder, os callers pulam chamadas auxiliares e o extrator determinístico continua. Zere os limites (`0`) para desligar o teto.
- **`skipTrivialTurns`** é heurístico: turnos curtos sem ferramentas e sem padrão determinístico não chamam o LLM; um fato sutil redigido de forma muito curta fora dos padrões determinísticos pode escapar até ser dito com mais contexto (pode ser desligado em `llm.skipTrivialTurns: false`).
- **`triggers.repeatError` e `triggers.editsWithoutTest`** existem na configuração, mas não há detector automático baseado neles; a atenção vem de erros de ferramenta (`tool.execute.after`) e do texto de atenção do turno. `trigger_events` não tem transição de `outcome` para resolvido (a injeção usa os 3 mais recentes pendentes).
- **`guide.mode = "instructions"`** não tem comportamento adicional implementado; apenas `file` escreve arquivo.
- **`reflection.enabled`** protege o job `reflect`, mas não há gatilho/endpoint que enfileire `reflect` atualmente; o quadro pode ser editado via `/v1/whiteboard` ou `memory_board`.
- **Whiteboard é por sessão** (`project_id + session_id`), apesar de a descrição da ferramenta sugerir compartilhamento entre sessões.
- **`memory_task` update** não persiste `detail` (o endpoint de update trata id/title/state/next_steps); `add` persiste `detail`.
- **`/memoria revalidar`** enfileira o job assíncrono e imprime contadores do retorno imediato (`0 verificadas`), pois a execução ocorre depois.
- **`extractTurn` não relança erros não-429** do LLM (registra em `discard_log` e conclui o job com o determinístico); apenas 429/rate-limit gera retry de job.
- **Git de memória por projeto**: o repositório é local em `~/.memd/repos/<projectID>` e o SQLite é a fonte operacional; o git é espelho/histórico (notas, planos, mapas, snapshots, eventos). Rollback é por inspeção/restauração explícita via git (não há UI automática de reversão ainda). Importação manual via `syncFromGit` é validada (ADR-19).
- **Planos**: a injeção mostra só um resumo compacto do plano ativo (teto `injection.planTokens`) com ponteiros da etapa atual e até 3 notas ligadas; etapas/ponteiros completos ficam no banco e em `plans/<id>/plan.md`/`steps.json` no git. Edições manuais em `notes/*.json`/`plans/*/steps.json` podem ser importadas por `syncFromGit`/`POST /v1/ledger/pull` com validação (ADR-19) e restauração pontual por `/v1/ledger/restore`; mapa e snapshot são regeneráveis por `/v1/map/refresh` e `POST /v1/snapshot/refresh`.
- **Mapa automático**: o scanner é determinístico e baseado em heurísticas/regex (suporta TS/JS, Python, Go, Rust e símbolos básicos de Java/Kotlin/C#/Swift); imports dinâmicos/aliases de build muito específicos podem não ser resolvidos. Diretórios ignorados (`node_modules`, `.git`, `dist`, `target` etc.) e limites (`map.maxFiles`, `map.maxFileBytes`) evitam custo alto; working tree sujo marca o mapa como parcial (`git_dirty`). O mapa é atualizado automaticamente em início/fim de turno com arquivos alterados/commit diferente e no `sleep`, além de `POST /v1/map/refresh`; não usa LLM.
- **`llm.enabled = false`** desliga o modelo auxiliar; lições de episódio e reflexão também deixam de rodar.
- **`exclude`** compara caminhos por prefixo de diretório; não há UI/endpoint para editar `projects.excluded`.
- **Escrita do banco**: apenas o `memd` acessa o SQLite; não abra o banco para escrita concorrente com o daemon em execução (para inspeção, prefira a API ou modo somente leitura).
- **`opencode.json` precisa ser JSON estrito** (sem comentários) para o instalador.
- **`session.usage.recorded`** não faz parte do union público de eventos do OpenCode 2.5.1; a telemetria usa `session.step.ended`.

Extensões naturais (não implementadas): backfill controlado, detecção automática dos gatilhos configurados, enfileiramento de reflexão por sessão, edição de escopo global no whiteboard, exportação/importação completa, índice FTS fallback para turnos e UI de auditoria do `discard_log`. (Embeddings `semantic-local` já existem como opção com fallback; resumo LLM opcional do snapshot e ações automáticas da metacognição ainda não.)

## 30. Glossário

- **Slot / turno**: registro de um turno completo (texto do usuário, resposta do assistente, ferramentas, arquivos, comandos, erros, reflexo).
- **Reflexo**: busca local determinística feita no início do turno para trazer notas e turnos relacionados.
- **Nota**: afirmação durável e atômica com tipo, status, evidência e proveniência.
- **Hipótese**: nota cujo status não é confirmado por evidência de usuário/teste/ferramenta (ou qualquer lição).
- **Confirmação independente**: reforço vindo de outro turno com tipo de evidência diferente ou de outro episódio.
- **Bloco estável**: texto de memória congelado por sessão e injetado no system prompt uma única vez.
- **Adendo dinâmico**: texto de memória relevante à chamada atual, anexado ao sufixo da conversa.
- **Episódio**: agrupamento temático/temporal de turnos não consolidados.
- **Sono / consolidação**: processo que segmenta episódios, mescla duplicatas, recalcula importância, enfileira extração de lições e gera o guia.
- **Checklist aprendido**: regra condicional candidata/ativa/aposentada extraída de lições de episódios.
- **Whiteboard / quadro**: estado temporário da sessão usado para foco e próximos passos.
- **Discard log**: registro redigido de propostas e extrações rejeitadas e falhas.
- **`memd`**: daemon local de memória.
- **`memdctl`**: utilitário de linha de comando para o daemon.
- **Alias semântico**: termo ou expressão curta (sinônimo/paráfrase PT/EN) gerado por LLM para uma nota e indexado no FTS5/LIKE, melhorando a busca sem depender de embeddings externos.
- **Provedor auxiliar**: origem das chamadas de LLM do sistema — `opencode` (serviço local do app) ou `deepseek` (API DeepSeek via `/chat/completions`).
- **`hash-v2`**: modelo de embedding local determinístico com alinhamento canônico de sinônimos do léxico PT/EN.

## 31. Perguntas frequentes (FAQ)

**O sistema deixa o modelo mais inteligente?**
Não altera os pesos nem a inteligência geral. Ele melhora a continuidade e o conhecimento disponível no contexto (memória de longo prazo, decisões, restrições e correções). O ganho medido é em recuperação de memória; ganho em tarefas complexas ainda precisa ser medido com o agente completo, com e sem memória.

**Todos os projetos do OpenCode têm acesso?**
Sim. O plugin e o daemon são globais para o usuário/máquina, mas o banco isola dados por `projectID` (`prj_...`). Por padrão, notas são `scope = "projeto"`; notas `scope = "global"` aparecem em todos os projetos. Subagentes (`parentID`) recebem injeção somente leitura (sem escrita/turnos); diretórios em `exclude`/`projects.excluded = 1` ficam de fora. Clones com o mesmo remote git compartilham a identidade do projeto.

**Como faço o sistema lembrar de algo?**
Diga na conversa “lembre-se de que…”, use `/memoria lembrar <texto>` ou a ferramenta `memory_remember`. Para valer em todos os projetos, inclua “em todos os projetos”, “em qualquer projeto” ou “globalmente” (ou explicitamente `scope: global` via API). O extrator também captura padrões determinísticos como “sempre…”, “nunca…”, “prefiro…”, “decidimos…” e comandos de teste/execução.

**De onde vêm as notas?**
De duas passagens: (1) extrator determinístico de alta precisão, sempre ativo; (2) modelo auxiliar (OpenCode local ou API DeepSeek), cujas propostas passam pelo mesmo verificador de evidência literal. Tudo o que é rejeitado fica em `discard_log`.

**Qual a diferença entre `confirmada` e `hipotese`?**
`confirmada` vem de evidência do usuário, de teste ou de ferramenta; `hipotese` vem de evidência apenas do assistente ou de qualquer lição. Hipóteses aparecem com esse rótulo e não devem ser tratadas como fatos; podem ser confirmadas por confirmação independente (outro turno com tipo de evidência diferente ou outro episódio).

**Onde ficam os dados e as chaves?**
Tudo fica em `~/.memd/`: banco `memoria.db` (SQLite WAL), token `token` (`600`), chave DeepSeek opcional `deepseek.key` (`600`), `config.json`, `service.json`, logs. Nada disso é versionado no repositório. O plugin é um symlink em `~/.config/opencode/plugins/memoria` registrado em `~/.config/opencode/opencode.json`.

**Como usar a API DeepSeek?**
Rode a tela local (`scripts/deepseek-key-ui.ts` em `127.0.0.1:7199`), defina `DEEPSEEK_API_KEY` no ambiente ou ajuste `llm.apiKeyFile`. A API DeepSeek não tem endpoint de embeddings; o sistema usa chat (`deepseek-flash`/`deepseek-v4-pro`) para extração, lições e aliases de busca. Trocar de provedor/modelo limpa o bloqueio antigo de `llm_state` e reativa jobs pendentes.

**Como esquecer uma informação?**
Use `/memoria esquecer <termo>` ou `memory_forget` sem `confirm` para ver os candidatos e seus IDs; só depois confirme com `/memoria esquecer-confirmar <ids>` ou `memory_forget` com `confirm=true` e `noteIDs`. A remoção apaga de verdade (nota, fontes, arquivos, aliases, FTS e embedding) e limpa o whiteboard do projeto.

**O que são aliases e como medi-los?**
São termos/paráfrases PT/EN gerados pela DeepSeek e indexados no FTS5/LIKE. `/memoria reindexar` (ou `POST /v1/aliases/backfill` com `force: true`) regenera até 12 notas por job. `bench/alias-recall.ts` mede o impacto em uma cópia do banco real (com e sem aliases). Na medição inicial com 4 notas: recall de consultas por alias subiu de 25% para 100%, sem regressão nas consultas de controle.

**Como resetar ou migrar?**
O sistema não faz backfill de sessões antigas. Para backup, pare o daemon e copie `~/.memd` (ou `memoria.db` + `token` + `config.json` + `deepseek.key`). Para reinstalar o plugin, rode `./scripts/install.sh`; para atualizar o daemon, `./scripts/memdctl restart`. O `opencode.json` precisa ser JSON estrito.

## 32. Estado verificado da instalação local

Verificação feita em **2026-12-15** neste ambiente (os contadores mudam com o uso):

- `memd` v0.3.0 ativo em `127.0.0.1:7099`, worker rodando, `pendingJobs: 0`; jobs órfãos em `rodando` são recuperados no boot.
- LLM auxiliar: `provider: "deepseek"`, `modelID: "deepseek-flash"`, chave em `~/.memd/deepseek.key` (`600`), sem bloqueio (`blockedUntil: 0`); orçamento diário ativo (`maxAuxTokensPerDay: 200000`, `maxAuxCallsPerDay: 400`; último status ~63 mil tokens / 28 chamadas no dia).
- Banco com 4 projetos, 7 sessões, 63 turnos, 34 notas válidas (20 hipóteses), 18 episódios consolidados e 6 tarefas abertas no momento da verificação.
- Configuração econômica ativa: `maxInputChars: 12000`, `maxOutputTokens: 800`, `stableTokens: 800` (teto total), `dynamicTokens: 1400`, `maxHypotheses: 2`, `planTokens: 180`, `map.injectTokens: 180`, `aliasBatchSize: 24`, `aliasMinImportance: 0.45`, `skipTrivialTurns: true`; git de memória em `~/.memd/repos/<projectID>/`.
- Testes: **20 pass, 0 fail** (6 arquivos, 136 asserções); `tsc --noEmit` sem erros.
- Benchmark A–G: **PASSOU** (A–E originais, F sinônimos em 396 notas, G preferência confirmação × hipótese 36/36).
- Benchmark de tarefa longa (`bench/long-task.ts`): **PASSOU** (continuidade 1; rollback 1; tokens stable/dinâmico/plano+mapa máx. 129/240/224; 3 commits para 16 eventos).
- Recall real com aliases (`bench/alias-recall.ts`): 34 notas, 173 consultas de alias — 97,7% com aliases vs 24,3% sem; controle 97,1% em ambos.
- Repositório git 100% local: nenhuma alteração foi commitada nem enviada para a web; nenhum segredo está no repositório.
- Ledger git por projeto: repositórios locais em `~/.memd/repos/<projectID>/`, com snapshots de notas/tarefas/episódios, `plans/<id>/plan.md` + `steps.json` e `maps/project.*` + `maps/modules/<módulo>/map.*`; commits agrupados por evento pelo job `ledger_commit`.
- Mapas automáticos gerados para os 4 projetos (Projeto Padrão: 8 módulos, 41 arquivos de código, 6 testes; TorrentTV: 9 módulos, 19 arquivos, 1 teste; Projeto A e IA sem código detectado no diretório).

## 33. Repositório git de memória por projeto e planos

### 33.1 Git como espelho histórico, SQLite como fonte operacional

- Cada projeto tem um repositório git **local e separado** em `~/.memd/repos/<projectID>/` (ou sob `git.repoDir`). Sem remote por padrão.
- O SQLite continua sendo a fonte de verdade para busca/injeção; o git guarda eventos append-only, snapshots e histórico auditável (diff/log/rollback manual).
- Layout: `events/YYYY-MM-DD/<ts>-<event>.json`, `notes/<id>.json`, `tasks/<id>.json`, `episodes/<id>.json`, `plans/<id>/plan.md`, `plans/<id>/steps.json`, `project.json`.
- Eventos significativos (`note.created`, `note.updated`, `note.forgotten`, `note.replaced`, `note.merged`, `task.created`, `task.updated`, `episode.created`, `episode.consolidated`, `plan.created`, `plan.updated`, `plan.step.created`, `plan.step.updated`, `plan.checkpoint`, `sleep.completed`, `ledger.snapshot`) são gravados em `ledger_events` e agendam o job `ledger_commit` com debounce (`git.commitDelayMs`, padrão 2000 ms), agrupando eventos em um commit por lote.
- No primeiro commit (ou em `ledger.snapshot`), todos os snapshots atuais do projeto são materializados; depois, apenas as entidades afetadas.
- Ponteiros em `ledger_links` (entidade → commit SHA → path) e em `plans.git_commit_sha`/`git_path`.
- Falha no git mantém eventos pendentes e o job faz backoff; `git.enabled = false` marca eventos como `ignorado` e mantém o sistema operando sem git.

### 33.2 Camada de planejamento (SQLite + espelho git)

- Entidades: `plans` (título, objetivo, escopo, critérios de aceite, status, checkpoint, riscos, `current_step_id`, `git_commit_sha`/`git_path`) e `plan_steps` (posição, título, descrição, status, `depends_on`, critério de aceite, ponteiros `note_ids`, `slot_ids`, `files_json`, `commit_sha`).
- Formato do espelho: **`plan.md`** (humano: Objetivo, Escopo, Critérios de aceite, Checkpoint atual, Etapas, Riscos e rollback, ponteiros) + **`steps.json`** (máquina: mesmo conteúdo estruturado + ponteiros). Especificação completa em [PLANO.md](PLANO.md).
- API/ferramentas: endpoints `/v1/plans*` e `/v1/ledger*`; ferramenta `memory_plan`; comandos `/memoria plano [ver <id>]` e `/memoria git`.
- Injeção: no adendo dinâmico, se houver plano `ativo`, inclui um resumo curto de `renderPlanInjection` limitado por `injection.planTokens` (padrão 180): título/status, objetivo, etapa atual, aceite da etapa, checkpoint e próxima etapa.
- Transições automáticas: etapa `fazendo` vira `current_step_id`; etapa `concluida` que era a atual avança para a próxima não concluída (ou `null`).

## 34-B. Multi-RAG (Fases A–D iniciais)

A recuperação dos canais especializados (`semantic`, `planning`, `procedural`, `episodic`, `temporal`, `code`, `document`, `graph`) é orquestrada por `memd/src/rag/` com roteamento determinístico, fusão RRF, rerank determinístico, orçamento global e telemetria por canal (`rag_channel_stats`). Indexação incremental de código/documentos (`code_chunks`, `document_chunks`) e grafo materializado (`graph_nodes`/`graph_edges`) complementam o mapa. Endpoints: `POST /v1/rag/retrieve`, `POST /v1/rag/index`, `GET /v1/graph`, `POST /v1/graph/rebuild`. Configuração `rag.*`. Detalhes completos em [MULTIRAG.md](MULTIRAG.md).

## 34-C. Agentes Software Engineer, Planner e Builder

Agentes V2 do OpenCode em `agents/`: `software-engineer` (primary, orquestrador e único escritor de memória), `planner` (subagent read-only) e `builder` (subagent de implementação/testes, sem escrita de memória). O instalador copia os arquivos para `~/.config/opencode/agents/`; `default_agent` local aponta para `software-engineer`. Ciclo, permissões, envelopes e limites em [AGENTES.md](AGENTES.md). Subagentes recebem memória/plano/mapa em modo somente leitura via `/v1/inject`; o hook de idle continua ignorando escrita de turnos por subagentes.

## 34. Mapa automático do projeto e submaps por módulo

- `refreshProjectMap(store, config, projectID)` em `memd/src/maps.ts` escaneia deterministicamente o diretório do projeto (sem LLM, custo zero de tokens). Para TS/JS usa a AST do TypeScript (`typescript.createSourceFile`) para símbolos/imports; resolve `tsconfig/jsconfig` `paths`/`baseUrl` e packages de workspace (monorepo via `package.json` `name`).
- Módulo = diretório relativo dos arquivos de código (`.` para arquivos na raiz); cada módulo ganha um submapa em `module_maps`; o mapa geral fica em `project_maps`.
- Extrações por módulo: arquivos (`path`, `lines`, `language`), símbolos exportados (TS/JS `export`, Python `def/class`, Go, Rust e básicos Java/Kotlin/C#/Swift), imports internos resolvidos para módulos, dependências externas, módulos dependentes, testes (`*.test.*`, `*.spec.*`, `tests/`, `__tests__/`), comandos do manifesto mais próximo (`package.json`, `Makefile`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `pom.xml`), dependências pai/filho.
- O mapa geral guarda resumo, comandos do projeto, lista de módulos resumida, arestas entre módulos, testes, arquivos e `fingerprint` (`HEAD` + dirty + tamanho/mtime dos arquivos escaneados), além de `source_commit_sha`/`git_dirty`.
- Armazenamento: SQLite (`project_maps`, `module_maps`) como fonte operacional e espelho no repo git do projeto em `maps/project.md`, `maps/project.json`, `maps/modules/<caminho>/map.md` e `map.json` (evento `map.updated`).
- Atualização automática por padrão (`map.enabled`, `map.autoRefresh`): agenda `map_refresh` no início do turno se não há mapa ou o commit mudou, no fim do turno se arquivos foram tocados, e no `sleep`; `map.refreshDelayMs` agrupa atualizações. Manual: `POST /v1/map/refresh` ou `/memoria mapa atualizar`.
- Injeção: o adendo dinâmico inclui `Mapa do projeto` com resumo, até 14 módulos e até 3 módulos relevantes para a consulta (por termos do caminho/sumário/símbolos), limitado por `map.injectTokens` (padrão 180).
- **Idempotência**: `refreshProjectMap(..., force=false)` compara `fingerprint` (HEAD + dirty + tamanho/mtime dos arquivos/manifestos) e `source_commit_sha`; se nada mudou, retorna o mapa atual sem incrementar versão nem gravar evento/commit. `force: true` (ou `/v1/map/refresh` com `force: true`) força nova versão. O auto-refresh é agendado no fim de todo turno (debounce), no início do turno quando não existe mapa/commit mudou e no `sleep`, capturando também edições via shell.
- Consulta: ferramenta `memory_map` (`get`, `list`, `module`, `refresh`), comandos `/memoria mapa [módulo]` e `/memoria mapa atualizar`, endpoints `GET /v1/map` (`module` opcional) e `POST /v1/map/refresh`.
- **Ponteiros cruzados**: `plans` guarda `map_id/map_version/map_fingerprint/map_commit_sha`; `plan_steps` guarda `module_paths` e `ledger_event_ids` além de notas/turnos/arquivos/commit; quando o mapa é commitado, `module_maps.git_commit_sha/git_path` e `plans.map_commit_sha` são atualizados. A injeção do plano ativo inclui os ponteiros da etapa atual e até 3 notas ligadas (`noteIDs`) fora do bloco estável.
- **Subagentes**: sessões com `parentID` recebem injeção **somente leitura** de memória/plano/mapa via `/v1/inject` (não registram slot nem escrita de memória no hook de idle).
- **Restauração/rollback**: `POST /v1/ledger/restore` e `/memoria restaurar <sha> <note|plan> <id>` restauram snapshot do repo git local para o SQLite; a restauração registra novo evento (`note.restored`/`plan.restored`) em vez de reescrever histórico.
