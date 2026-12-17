# Estratégias de engenharia validadas por experiência

> **Idioma:** [Português](ESTRATEGIAS.md) | [English](en/ESTRATEGIAS.md)

Camada de aprendizado que transforma experiências acumuladas em recomendações de estratégia com evidência entre projetos — sem alterar identidade canônica, permissões ou pesos do modelo.

## Modelo de dados

- **`agent_strategies`**: `id`, `project_id` (origem), `role` (`software-engineer|planner|builder` ou vazio/geral), `scope` (`projeto|agente|global`), `title`, `description`, `context_tags` (JSON), `source_note_ids` (JSON), `status` (`candidata|validada|aposentada`), contadores `helpful`/`harmful`/`neutral`, `distinct_projects`, `confidence`, `last_used_at`, timestamps.
- **`strategy_applications`**: uma linha por aplicação/resultado (`strategy_id`, `project_id`, `plan_id`, `step_id`, `attempt_id`, `outcome`, `evidence`, `created_at`), usada para contar projetos distintos e evitar superestimar repetições no mesmo projeto.
- **`strategy_tracking`**: funil por `(strategy_id, project_id, step_id)` com `recommended_at`, `selected_at`, `applied_at`, `verified_at`, `outcome`, `evidence` e `session_id`.

## Regras

- Estratégia nasce como `candidata`.
- `applyStrategyOutcome`: `completed` → `helpful++`; `failed` → `harmful++`; `blocked` → `neutral++`.
- `confidence = (helpful - harmful) / total * evidência`, com peso de evidência crescendo até 5 resultados e penalização quando `distinct_projects < 2`.
- Uma candidata **não-global** é promovida automaticamente a `validada` quando: `helpful >= 2`, `helpful > harmful` e `distinct_projects >= 2`.
- Estratégia `global` exige `confirm: true` para criação e para validação explícita (`validateStrategy`).
- `retireStrategy` marca `aposentada` e remove das recomendações/lista ativa; histórico em `strategy_applications` e ledger permanece.
- Nenhuma operação altera notas, permissões ou prompt canônico.

## Uso nas decisões

- **Recomendação** (`recommendStrategies`): considera somente estratégias `validada` visíveis ao projeto (`project_id` atual ou `scope in ('agente','global')`), compatíveis com o papel (`role`) e pontua por confiança + sobreposição de `context_tags` com a consulta + taxa de sucesso.
- **Injeção**: seção curta `Estratégias recomendadas` no adendo dinâmico (orçamento `agents.strategiesTokens`, padrão 140), com título, descrição e evidência (`X/Y sucessos em N projeto(s)`). IDs injetados são guardados em `retrieval_usage.strategy_ids`.
- **Funil de crédito (4 estados)**: recomendada (entra no adendo/`retrieval_usage.strategy_ids` + `strategy_tracking.recommended_at`) → selecionada (`select`, `selected_at`) → aplicada (Software Engineer declara `appliedStrategyIDs` no `record_result`, `applied_at`) → verificada (somente após o resultado aceito; `verified_at`). **Só estratégia efetivamente aplicada recebe crédito**; recomendação, injeção ou seleção sem declaração em `appliedStrategyIDs` nunca creditam. `memory_outcomes.strategy_ids` preserva a rastreabilidade e o reenvio idempotente com a mesma chave não duplica crédito.
- **Metacognição**: `signals.learning.strategies` expõe `total`, `validated`, `candidates`, `topValidated` e `weakCandidates` (>=2 falhas e falhas >= sucessos); gera recomendação `revisar_estrategias` (warn).

## API e tool

- `GET /v1/strategies?projectID=&role=&status=&query=&limit=` → `{ strategies, recommended }`.
- `POST /v1/strategies` (escrita protegida por capability) — cria candidata.
- `POST /v1/strategies/select` — seleciona estratégia para a etapa (`selected_at`); o Planner indica a estratégia no relatório e o Software Engineer persiste a escolha.
- `POST /v1/strategies/apply` — registra resultado de aplicação.
- `POST /v1/strategies/validate` — valida explicitamente (`confirm` obrigatório para global).
- `POST /v1/strategies/retire` — aposenta estratégia.
- `GET /v1/strategies/tracking?projectID=&stepID=&strategyID=` — audita o funil de 4 estados por etapa/estratégia.
- Contrato de retorno: `memory_plan`/`POST /v1/plans/result` aceitam `appliedStrategyIDs` (lista das estratégias efetivamente usadas na tentativa) além de `idempotencyKey`/`resultID`; apenas esses IDs recebem crédito no resultado.
- Tool OpenCode **`memory_strategy`** (`list`, `recommend`, `create`, `select`, `apply`, `validate`, `retire`); `list`/`recommend` são leitura; `create`/`select`/`apply`/`validate`/`retire` são mutações e exigem Software Engineer/capability (Planner/Builder não persistem seleção).

## Limitações e cautela

- Correlação entre estratégia injetada e resultado não prova causalidade; por isso a confiança é limitada, exige projetos distintos e recomendações de revisão não alteram conhecimento automaticamente.
- O baseline de contexto/recomendação ainda precisa de benchmark multi-projeto e mais evidência para calibrar thresholds (2 sucessos/2 projetos é conservador para começar).
- Estratégias com `scope=projeto` ficam restritas ao projeto de origem; `agente`/`global` são cross-project por papel/geral, exatamente como as especializações.

## Verificação

- `memd/test/strategies.test.ts`: criação/validação global com confirmação, promoção cruzando 2 projetos, visibilidade por papel, recomendação por tags, injeção + `retrieval_usage.strategy_ids`, crédito explícito via `appliedStrategyIDs` em `recordPlanResult`, sinal/recomendação na metacognição e aposentadoria.
- `memd/test/strategy-funnel.test.ts`: funil determinístico com A (selecionada/aplicada) e B (apenas recomendada) — só A recebe crédito e `strategy_applications`; B permanece sem crédito/tracking aplicado; reenvio idêntico com mesma `idempotencyKey` não duplica contadores, aplicações, `memory_outcomes` nem tracking.

## Benchmark (`bench/strategies.ts`)

`bun bench:strategies` valida determinísticamente: promoção automática por evidência multi-projeto, não-validação de estratégia ruim, validação de estratégia do Planner, precisão de recomendação por papel/contexto, isolamento entre papéis, confirmação para global, injeção apenas de validadas, registro em `retrieval_usage.strategy_ids`, crédito apenas via `appliedStrategyIDs` em `recordPlanResult` (com `recommended_only_no_credit`), metacognição (`weakCandidates`/`revisar_estrategias`), aposentadoria e calibração sintética de thresholds.

Resultado de referência: **PASSOU** (15/15, incluindo `recommended_only_no_credit` e tracking de 4 estados); regra atual com precisão 0,967 e recall 0,967 (60 estratégias × 8 trials sintéticos); a regra mais conservadora (`helpful>=3 && harmful<=1`) eleva precisão a 1,0 mas reduz recall a 0,433 — mantendo a regra atual como equilíbrio inicial.

## Evidência atual (e o que ainda falta provar)

Resultados disponíveis hoje:

- **`bench/strategies.ts`**: 15/15 portões; calibração sintética (60 estratégias × 8 trials) com precisão/recall 0,967 para a regra atual; promoção cross-project, isolamento por papel, injeção e atribuição funcionando no cenário controlado.
- **`bench/ab-opencode.ts --live`** (piloto real 4 braços, tarefa `cart`, deepseek-flash, execução atual):
  - baseline convencional: score **1,0** em 26 passos, 49,7s, 85.325 tokens e $0,019888;
  - memória básica (plugin/memd, agente `build`): score **0,5** em 6 passos, 9,8s, 9.749 tokens e $0,002236;
  - arquitetura sem estratégias: score **0,4** em 13 passos, 37,1s, 23.902 tokens e $0,006342;
  - arquitetura + estratégia validada: score **1,0** em 10 passos, 28,0s, 19.625 tokens e $0,004872.
  - Ganho de **+0,6** sobre a arquitetura sem estratégias; empate de score com baseline, com menos tokens/custo nesta amostra.
  - Tarefa `auth` no braço com estratégia validada: score **1,0** em 10 passos, 22,4s, 16.923 tokens e $0,003939.
  - Em execuções anteriores o baseline ora acertou o contrato por inferência, ora falhou (variabilidade); ainda não é superioridade estatística nem cobre multi-sessão/interrupção.
- **`bench/project-agent.ts --live`** (contexto vs sem contexto): 4/4 vs 1/4 em perguntas de retomada/regras/implementação.

Lacuna principal: ainda não há um benchmark **multi-projeto/multi-tarefa** medindo se o agente que recebe estratégias validadas toma decisões melhores do que o agente sem estratégias. O piloto A/B atual compara arquitetura completa vs OpenCode convencional em uma única tarefa onde o contrato ainda era inferível pelo baseline.

### Atribuição em 4 estados (implementada)

Hoje o acompanhamento é explícito em `strategy_tracking` (`recommended_at`, `selected_at`, `applied_at`, `verified_at`, `outcome`):

1. **Recomendada**: gravada quando a estratégia entra no adendo (`retrieval_usage.strategy_ids` + `strategy_tracking.recommended_at`).
2. **Selecionada**: agente/Planner declara a estratégia para a etapa via `memory_strategy action=select` ou `POST /v1/strategies/select` (`selected_at`).
3. **Aplicada**: Software Engineer declara `appliedStrategyIDs` no `record_result` (tool `memory_plan`/`POST /v1/plans/result`), correspondendo às estratégias efetivamente usadas na tentativa (`applied_at`).
4. **Verificada**: somente essas estratégias aplicadas recebem o outcome após o resultado ser aceito (critérios `doneWhen`/evidência independente) e são gravadas em `strategy_applications` + `memory_outcomes.strategy_ids` (`verified_at`).

**Recomendação por si só nunca recebe crédito.** O benchmark `bench/strategies.ts` agora tem o portão `recommended_only_no_credit` e verifica os quatro timestamps; `GET /v1/strategies/tracking` audita o funil por etapa/estratégia.

## Benchmark de ganho de experiência (`bench/experience.ts`)

`bun bench:experience` cria 3 projetos de treino + 2 projetos holdout e 8 tarefas (5 complexas com estratégia necessária + 3 simples) em bancos isolados por braço:
- **sem_estrategias**: 3/8 (38%), complexas 0/5;
- **candidatas**: 3/8 (38%), complexas 0/5 (candidata promissora não validada não é suficiente);
- **validadas**: **8/8 (100%)**, complexas 5/5;
- delta +0,625 sobre os dois baselines; `no_false_credit=0`; tracking 4 estados presente em 8 tarefas; estratégia consome ~26 tokens por tarefa (limite 140).

Também foi ajustado o scoring de recomendação: o contexto (`match_score`, peso 0.45) empatou em importância com confiança (0.45), e quando alguma estratégia casa com a consulta, estratégias sem nenhum match de tag deixam de ser recomendadas apenas por terem confiança alta de outro domínio.

Limitação: simulação determinística de escolha (agente escolhe a primeira recomendação elegível), não projeto OpenCode real multi-sessão; próximo passo é um A/B/C real (convencional vs arquitetura sem estratégias vs arquitetura com estratégias validadas) em múltiplas tarefas/repetições.
