# Agentes — Software Engineer, Planner e Builder

> **Idioma:** [Português](AGENTES.md) | [English](en/AGENTES.md)

Arquitetura de orquestração sobre o OpenCode 2.5.x (formato de agentes V2):

```text
Software Engineer (primary / orquestrador)
├── planner (subagent, somente leitura)
└── builder (subagent, implementação e testes)
```

## Arquivos e instalação

Os agentes vivem no repositório em `agents/`:

- `agents/software-engineer.md` — agente principal (`software-engineer`);
- `agents/planner.md` — subagente `planner`;
- `agents/builder.md` — subagente `builder`.

O instalador (`scripts/install.sh`) copia esses arquivos para `~/.config/opencode/agents/`. Também é possível copiá-los manualmente para essa pasta; o OpenCode descobre automaticamente `~/.config/opencode/agents/<nome>.md`.

O `opencode.json` local foi ajustado com `"default_agent": "software-engineer"`, tornando o Software Engineer o agente padrão de novas sessões (sessões existentes mantêm o agente salvo). Para voltar ao Build nativo, remova `default_agent` ou altere para `"build"`.

## Responsabilidades

| Agente | Modo | Papel | Memória |
| --- | --- | --- | --- |
| `software-engineer` | primary | Coordena o ciclo, decide quando chamar Planner/Builder, valida evidências, mantém plano/checkpoints | **único escritor** |
| `planner` | subagent | Analisa requisitos, arquitetura, riscos, decompõe/replaneja | somente leitura |
| `builder` | subagent | Implementa uma etapa, altera arquivos, roda testes e devolve evidências | somente leitura |

### Permissões (frontmatter V2)

- **Software Engineer**: só pode acionar `subagent` `planner`/`builder`; operações `git push *`, `rm -rf *`, `git reset --hard *` pedem aprovação (`ask`).
- **Planner**: `edit`, `shell` e `subagent` negados; ferramentas de escrita de memória (`memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_specialization`) negadas. Permanece com leitura de arquivos, busca, `memory_search`, `memory_map`, `memory_status`, `memory_snapshot`, `memory_metacognition` e leitura/listagem de planos.
- **Builder**: edição e shell permitidos para implementação/testes; `subagent` negado; ferramentas de escrita de memória (`memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_plan`, `memory_specialization`) negadas; comandos destrutivos/publicação pedem aprovação.

Observação: as regras de escrita de memória também são reforçadas nos prompts; o Software Engineer é sempre quem persiste notas, planos, tarefas e checkpoints.

## Ciclo do Software Engineer

```text
RECUPERAR → ANALISAR → PLANEJAR/REPLANEJAR → EXECUTAR → VALIDAR → REVISAR → FINALIZAR
```

1. Consulta memória/plano/mapa antes de agir (`memory_status`, `memory_plan`, `memory_map`, `memory_search`).
2. Se não há plano, requisito novo/ambíguo, erro recorrente ou impacto arquitetural → delega ao `planner`.
3. Valida a resposta do planner e persiste plano/etapas/decisões via `memory_plan` e `memory_remember`.
4. Quando existe etapa pronta e clara → delega ao `builder` com objetivo, `stepId`, critério de aceite, ponteiros e instrução de retorno estruturado.
5. Valida testes/comandos/arquivos; só então marca a etapa concluída e salva checkpoint.
6. Duas falhas no mesmo problema, bloqueio ou mudança de requisito → chama o `planner` para revisar/replanejar.
7. Critérios de aceite atendidos e verificados → plano concluído + resumo/lição durável + resposta com evidências.

### Limites e regras de segurança

- Máximo 3 tentativas por etapa e 5 ciclos planner↔builder sem progresso; ao exceder: registrar bloqueio/checkpoint e pedir decisão ao usuário.
- Nunca declarar concluído sem evidência verificável.
- Operações destrutivas, publicação/upload/push exigem autorização explícita.
- Subagentes recebem contexto enxuto e não escrevem na memória; o Software Engineer consolida o resultado.

## Retorno esperado dos subagentes

**Planner** (JSON/Markdown estruturado):
`decision`, `diagnosis`, `proposedSteps` (title/description/acceptance/dependsOn/modulePaths/files), `risks`, `acceptance`, `blockers`, `memoryNotes`.

**Builder** (JSON estruturado):
`status` (`completed|failed|blocked`), `summary`, `filesChanged`, `commands`, `tests` (`command`, `passed`, `output`), `evidence`, `blockers`, `attempts`, `memorySuggestions`.

## Camadas CAAA (canônica, adaptativa, dinâmica)

A identidade canônica está nos arquivos `agents/*.md` (versão hash exposta em `memd/src/agents.ts` e auditada em `agent_canonical_versions` + ledger). A **especialização** é uma camada cross-project validada (`agent_specializations`, promovida por papel/global via `memory_specialization` ou endpoints); a **memória adaptativa do projeto** é derivada das notas confirmadas/não expiradas do projeto filtradas por `agent_roles` (com fallback por tipo); o **foco dinâmico** é derivado do plano/etapa/checkpoint e da consulta e persistido em `agent_states` (`dynamic_json`). O `/v1/inject` recebe `agent` da sessão e adiciona as seções `Memória adaptativa (agente)` e `Foco dinâmico (agente)` (subagentes usam `compact: true` com tetos menores). `GET /v1/agent/context` expõe essas camadas para auditoria. Detalhes em [CAAA.md](CAAA.md).

## Memória e subagentes

O hook de contexto do plugin já injeta memória/plano/mapa em subagentes (`parentID`) em modo somente leitura via `/v1/inject`; o hook de idle ignora escrita de slots/memória por subagentes. O Software Engineer é quem registra notas, atualiza etapas e checkpoints no plano e consolida o aprendizado.

## Uso

- Selecione o agente **Software Engineer** no OpenCode (ou use o padrão configurado) e descreva o objetivo.
- Para forçar planejamento explícito, peça: “use o planner para revisar/planejar…”; para implementação: “use o builder para executar a etapa…”.
- Acompanhe o progresso com `/memoria plano`, `/memoria mapa`, `/memoria git`, `/memoria stats`.

## Limitações atuais

- A máquina de estados (`plan_runs`/`plan_step_attempts`/lease, limites 3 tentativas/5 ciclos) está implementada no `memd` e exposta via `memory_plan` (`next`, `start_step`, `release_lease`, `record_result`), mas **a delegação Planner↔Builder ainda depende do Software Engineer chamar essas ferramentas** — não há scheduler automático que acione Planner/Builder sozinho.
- A ingestão do relatório do Builder ainda é uma chamada explícita do Software Engineer (`record_result`), não automática pelo hook de subagente.
- O `record_result` valida evidência independente e, quando a etapa define `doneWhen`, valida **cada critério estruturado** (test/command/file_exists/file_content/commit/manual) via `verify_step`; etapas sem `doneWhen` mantêm a verificação genérica (ferramenta/commit/slots).
- Subagentes recebem contexto compacto (`compact: true` no `/v1/inject`: tetos menores de stable/plan/board/snapshot/agentes/RAG e até 2 itens por canal RAG).
- Subagentes são somente leitura em memória; Planner/Builder não escrevem notas/planos/especializações. Um agente revisor/tester dedicado ainda não foi criado.
- A reinjeção do snapshot é deduplicada por versão da sessão; para perda de contexto, o hook de compactação do plugin marca `forceSnapshot` e `snapshot.reinjectAfterTurns` (padrão 25) força reexibição periódica. Se o OpenCode não emitir o hook de compactação, resta apenas a rede de segurança por turnos.


## Orquestração determinística (P1)

O ciclo Planner↔Builder agora tem suporte de máquina de estados persistida (`plan_runs`/`plan_step_attempts`/`tool_evidence`): lease exclusivo por sessão, limite de 3 tentativas por etapa e 5 ciclos sem progresso, dependências validadas em `start_step`, verificação independente de evidências via ferramentas reais e ações `memory_plan start_step`/`release_lease`. Detalhes em [ORQUESTRACAO.md](ORQUESTRACAO.md).


## Project Snapshot (PSE)

O snapshot executivo determinístico (`memory_snapshot`, `GET /v1/snapshot`) entrega consciência situacional do projeto: identidade, fonte git, saúde (testes ligados ao commit), progresso do plano/run, trabalho aberto, memória, agentes, módulos e ponteiros, com seções versionadas por hash. Detalhes em [SNAPSHOT.md](SNAPSHOT.md).


## Metacognição

A tool `memory_metacognition` (e `GET /v1/metacognition`) entrega sinais e recomendações determinísticas de processo derivados de planos/tentativas/evidências/telemetria/feedback RAG, sem escrita e sem auto-promoção. Detalhes em [METACOGNICAO.md](METACOGNICAO.md).


## Estratégias validadas por experiência

A tool `memory_focus` e as rotas `GET/POST /v1/focus/*` implementam o Attention & Focus Manager: janela determinística de candidatos, foco único com histerese/custo de troca, checkpoint obrigatório e Task Snapshot antes de suspender, retomada com detecção de stale e orçamento de exploração. Leitura disponível a todos os agentes; escrita apenas ao Software Engineer com capability. O worker também executa a varredura determinística de atenção periférica (`attention_signals`), injetada como sinais e refletida no snapshot (`focus`) e na metacognição (`signals.attention`); a ação `calibration` / `GET /v1/focus/calibration` produz ajustes consultivos de pesos/histerese a partir de `attention_decisions` sem alterar a config automaticamente. O benchmark `bench/attention-sim.ts` valida o pipeline de aprendizagem com projetos sintéticos e rótulos contrafactuais (regressão logística leve em holdout), ainda sem uso em produção. Detalhes em [ATENCAO.md](ATENCAO.md).

A tool `memory_strategy` e `GET /v1/strategies` expõem estratégias `validada` por papel/contexto com evidência entre projetos (`helpful`/`harmful`/`distinct_projects`). Estratégias recomendadas entram no adendo dinâmico (`Estratégias recomendadas`) para ciência do agente; recomendação/injeção não gera crédito. O Planner indica a estratégia no relatório e o Software Engineer persiste a seleção via `memory_strategy action=select`/`POST /v1/strategies/select` (escrita restrita ao Software Engineer com capability); no `record_result` o Software Engineer declara em `appliedStrategyIDs` apenas as estratégias efetivamente aplicadas. Só essas recebem outcome após a etapa ser aceita (funil `recommended → selected → applied → verified` em `strategy_tracking`; reenvio idempotente não duplica). Detalhes em [ESTRATEGIAS.md](ESTRATEGIAS.md).
