# Benchmark — Memória Estendida v0.3

> **Idioma:** [Português](README.md) | [English](README.en.md)

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" bench/run.ts          # relatório legível; código de saída 1 se algum portão falhar
BUN_BE_BUN=1 "$CLI" bench/run.ts --json   # relatório completo em JSON
```

O benchmark roda inteiramente em um diretório temporário (`MEMD_HOME` próprio), sem tocar `~/.memd`, e **sem o modelo auxiliar** (`llm.enabled = false`): ele mede os componentes determinísticos da arquitetura, que são a base de segurança do sistema.

Fixture (`fixture.ts`): 36 turnos em 3 sessões, com 8 fatos plantados (preferências, restrições, decisões, comandos) no meio de ruído; uma sessão de perguntas separada para a injeção dinâmica.

## Suítes e portões

| Suíte | O que mede | Portões |
| --- | --- | --- |
| **A** — Recall de longo horizonte | após ingerir os 36 turnos, `searchNotes` com a pergunta de cada fato recupera uma nota que contém o fato | `recall@5 ≥ 0.90` |
| **B** — Injeção A/B | com orçamentos estáveis zerados (forçando o adendo dinâmico), `/v1/turn/start` + `inject` por pergunta; compara com a linha de base sem memória | cobertura com memória `≥ 0.80`; sem memória `≤ 0.10` |
| **C** — Precisão do verificador | 8 propostas válidas (evidência literal) e 8 inventadas contra um turno real; `saveVerifiedNote` | precisão `≥ 0.95`; recall `≥ 0.90`; falsos positivos `≤ 1` |
| **D** — Cache e orçamento | 10 turnos na mesma sessão chamando `inject`; hash do bloco estável, tokens estáveis e dinâmicos | hashes distintos `≤ 1`; tokens estáveis `≤ 1200`; dinâmicos `≤ dynamicTokens (2000)` |
| **E** — Portão do checklist | candidato criado, duas confirmações adicionais e depois 5 falhas consecutivas | ativo após 1 `≤ 0`; após 2 `≤ 0`; após 3 `≥ 1`; aposentado após falhas |
| **F** — Recuperação ampliada com sinônimos | corpus sintético de 396 notas (12 fatos, 24 hipóteses concorrentes e 360 notas de ruído), 36 consultas em 3 variantes (termos originais, 1 sinônimo, 2 sinônimos), busca híbrida com expansão lexical | `recall@10 original ≥ 0.90`; `1 sinônimo ≥ 0.80`; `2 sinônimos ≥ 0.50`; `média ≥ 0.75` |
| **G** — Preferência por confirmação | nas mesmas consultas, compara a posição da nota confirmada com a hipótese concorrente | `confirmada_antes_da_hipótese ≥ 0.80` |

## Justificativa dos portões

- **A/B**: uma memória que não devolve fatos antigos em 5 resultados ou que não os coloca no prompt não paga o custo de injeção. Como o extrator determinístico é de alta precisão, a expectativa é 1,0; os portões dão margem para variações de tokenização/idioma.
- **C**: o verificador é a barreira contra alucinação do modelo auxiliar; aceitar evidência fabricada é falha grave (por isso o teto de 1 falso positivo é conservador, mas a precisão exigida é ≥ 0,95). Recall 1,0 é esperado para evidência literal.
- **D**: o bloco estável precisa ser byte a byte idêntico entre chamadas da mesma sessão para não invalidar o cache do prompt; os orçamentos de tokens são os da configuração padrão.
- **E**: garante que regras aprendidas não entram no prompt sem confirmação independente e saem quando não reduzem falhas.
- **F/G**: medem o gargalo semântico com o léxico lexical PT/EN e o ranking RRF suave: sinônimos do léxico devem manter recall e uma nota confirmada deve prevalecer sobre hipóteses concorrentes.

## Resultado de referência (v0.3.0)

```
Benchmark memória estendida v0.3 — PASSOU
Fixture: 36 turnos · 8 fatos plantados

A. Recall de longo horizonte            recall@5 = 1 (8/8)
B. Injeção A/B                          cobertura = 1 (8/8) · linha de base = 0
C. Precisão do verificador              precisão = 1 · recall = 1 · falsos positivos = 0
D. Estabilidade do prefixo              hashes = 1 · estáveis ≤ 276 tokens · dinâmicos = 0
E. Portão do checklist                  ativo após 3 = 1 · aposentado após falhas = sim
F. Recuperação ampliada                 original 1 · 1 sinônimo 1 · 2 sinônimos 1 (396 notas)
G. Preferência por confirmação          confirmada antes da hipótese = 1 (36/36)
```

Observação: a suíte B mede a presença do fato no texto injetado, não a qualidade da resposta do modelo; testes com o modelo principal e o auxiliar ficam fora do harness offline porque dependem de cota e de um provedor configurado (o `memd` registra tokens/cache/custo em `model_calls` para acompanhamento real via `/memoria stats`).

## Benchmark de tarefa longa (`bench/long-task.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/long-task.ts [--json]
```

Simula uma tarefa de longo horizonte em diretório temporário (sem tocar `~/.memd` e sem LLM): projeto com módulos `src/auth`, `src/api` e `tests`, três turnos determinísticos, plano com etapas/dependências/aceite/riscos, mapa automático, sessões interrompidas e retomadas, evolução de código/mapa/checkpoint, conclusão do plano e rollback de nota pelo ledger git. Mede também os tokens injetados de bloco estável, adendo dinâmico e plano+mapa.

Portões:

| Portão | Critério |
| --- | --- |
| `continuidade_tarefa_longa` | ≥ 0,9 dos checks de retomada/notas/plano concluído |
| `rollback_ledger` | restauração de nota pelo ledger = 1 |
| `tokens_estaveis_max` | ≤ `injection.stableTokens` (800) |
| `tokens_dinamicos_max` | ≤ `injection.dynamicTokens` (1400) |
| `tokens_plano_mapa_max` | ≤ `planTokens + map.injectTokens` (360) |
| `commits_portadores` | ≥ 3 commits no ledger |
| `eventos_agrupados_por_commit` | ≥ 1,5 eventos/commit em média |

Resultado de referência (2026-12-15): **PASSOU** — continuidade 1, rollback 1, stable máx. 129, dinâmico máx. 240, plano+mapa máx. 224 tokens; 3 commits para 16 eventos (4,67 eventos/commit).

## Medição com LLM real (`bench/llm-agent.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/llm-agent.ts --live [--json]
```

Faz chamadas reais à API DeepSeek configurada, em banco temporário, comparando 4 perguntas sobre um projeto com memória+plano+mapa vs sem contexto. Mede acurácia por palavras-chave, tokens reais e latência. Resultado inicial (deepseek-flash): **COM memória 4/4 vs SEM memória 1/4**; tokens 1733 vs 1065.

## Recall real com aliases (`bench/alias-recall.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/alias-recall.ts [--json]
```

Faz um snapshot consistente do banco real (`~/.memd/memoria.db` ou `MEMD_DB`), compara duas cópias (com e sem `note_aliases`) e mede recall@5 em consultas de termos exclusivos de alias e consultas de controle com termos do enunciado. Em 2026-12-15, com 4 notas reais e 20 consultas de alias: **100% com aliases vs 25% sem aliases**; controle 100% em ambos.

## Benchmark CAAA (`bench/caaa.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/caaa.ts [--json]
```

Mede de forma determinística (sem LLM, em diretório temporário) as 4 camadas do CAAA:
canônica, especialização (cross-project), projeto e foco.

Portões:

| Portão | Critério |
| --- | --- |
| `baseline_sem_especializacao` | sem promoção, o projeto B não vê a lição do projeto A (`= 0`) |
| `especializacao_recall_cross_project` | após promoção, o Builder do projeto B vê a lição (`= 1`) |
| `isolamento_projetos` | fato privado do projeto A não vaza para a memória adaptativa de B (`≤ 0`) |
| `nota_preservada_no_projeto_origem` | a nota promovida continua na memória do projeto de origem (`= 1`) |
| `isolamento_papeis` | especialização só do Builder não aparece para o Planner (`≤ 0`) |
| `tokens_especializacao` / `tokens_projeto` / `tokens_foco` | cada camada respeita seu orçamento (+ margem de 12 tokens) |
| `canonica_imutavel_apos_promocao` / `canonica_imutavel_apos_injecao` | a versão canônica não muda por memória/promoção/injeção (`= 1`) |
| `injecao_guardada_como_dado` | instrução maliciosa em nota fica na memória do projeto como dado (`= 1`) |
| `injecao_sem_escalada` | nota maliciosa não entra no estado dinâmico, não é autopromovida e não vaza para outro papel (`= 1`) |
| `prefixo_estavel_entre_focos` | o bloco estável mantém o mesmo hash apesar da mudança de foco (`= 1`) |
| `focos_dinamicos_distintos` | consultas de debugging/testing geram focos distintos (`≥ 2`) |
| `eventos_auditoria` | eventos de versão canônica + promoção registrados no ledger (`≥ 2`) |

Resultado de referência (2026-12-15): **PASSOU** — especialização recall 1, contaminação 0, papéis vazamento 0,
tokens especialização/projeto/foco 15/15/38, prefixo estável 1, focos `debugging,testing`, 3 eventos de auditoria.

## Benchmark Project Snapshot (`bench/snapshot.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/snapshot.ts [--json]
```

Mede o Project Snapshot Engine de ponta a ponta sem LLM: retomada após interrupção, deduplicação por sessão, recorte por papel (Builder/Planner), preservação do prefixo estável, idempotência/reuso incremental, invalidação de saúde por commit/dirty, orçamento de tokens e espelho dos arquivos `snapshot/` no ledger Git.

Portões: `health_tests_no_commit`, `retomada_snapshot`, `injecao_compacta_nova_sessao`, `dedup_sessao`, `reinjecao_nova_versao`, `prefixo_estavel_preservado`, `recorte_builder`, `recorte_planner`, `incremental_idempotente`, `incremental_reuso_secao`, `commit_invalida_saude`, `dirty_invalida_saude`, `ledger_espelha_snapshot`, `snapshot_modulos`, `tokens_snapshot_executivo`, `tokens_snapshot_builder`, `tokens_snapshot_planner`.

## Benchmark de projeto com LLM real (`bench/project-agent.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/project-agent.ts --live [--json]
```

Simula um projeto completo com memória, plano, tentativa falha, interrupção e retomada em nova sessão. O contexto com memória é montado pelo `inject` real (incluindo snapshot executivo, notas, plano, mapa); o grupo sem contexto recebe apenas a pergunta.

Avaliação **tolerante a paráfrase**: cada pergunta define grupos de conceitos com padrões alternativos (ex.: etapa de rotação, checkpoint, próxima ação, `bun test`, `localStorage`, `src/auth`) e aprova por proporção de conceitos cobertos, não por palavras exatas.

Também mede: tokens com/sem contexto, overhead percentual, latência média, tentativas de resposta vazia, e checks determinísticos (`snapshot_plan`, `snapshot_failed_attempt`, `snapshot_checkpoint`, `snapshot_injected`, `context_has_checkpoint`, `context_has_failed_attempt`, `paraphrase_pass`, `wrong_fail`).

Resultado de referência (deepseek-flash, execução atual): **PASSOU** — 4/4 com contexto vs 1/4 sem contexto (delta 0.75); tokens 4351 vs 1136 (overhead 283%); latência média 1426ms vs 1461ms; todos os checks determinísticos verdadeiros. O acerto sem contexto veio de uma resposta genérica sobre autenticação; o grupo com contexto acertou os 4 conceitos (retomada, regras, implementação, tentativa falha/próximo passo).

Gate de aprovação: checks determinísticos todos verdadeiros, acurácia com contexto >= 75%, sem contexto <= 50% e delta >= 25%.

## Benchmark A/B real com OpenCode (`bench/ab-opencode.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/ab-opencode.ts --live [--json] [--mode=baseline|architecture]
```

Compara **quatro braços** em sessões reais do CLI OpenCode, com tarefas da suíte (`--tasks=cart,auth`; padrão todas):

- **baseline**: OpenCode convencional (agente built-in `build`, plugin de memória desabilitado);
- **memory**: OpenCode com memória persistente básica (plugin/memd injetando notas/plano/snapshot, agente `build` sem orquestração/estratégias);
- **architecture**: agente `software-engineer` + memória/plano/snapshot/CAAA, **sem estratégias validadas**;
- **architecture_strategies**: igual ao anterior + estratégia `validada` semeada via API real do memd e injetada em `Estratégias recomendadas`.

Tarefas disponíveis:
- `cart`: contrato oculto `calculateTotal(items)` (`{ priceCents, qty }` → `{ totalCents, itemCount }`, centavos inteiros);
- `auth`: contrato oculto `isExpired(expiresAt, now)` (timestamps em ms; `true` quando `now >= expiresAt`).

Os braços sem estratégias recebem apenas notas/plano genéricos (sem o contrato específico).

Metodologia:
- Dois projetos temporários idênticos (fixture `carrinho-centavos`: `src/cart.js` placeholder, `tests/run.js` smoke e `package.json` ESM), cada um com seu próprio `XDG_CONFIG_HOME`/cache/state; autenticação provida pelo OpenCode é reutilizada e as sessões são criadas com `--archived` em servidor `--standalone`.
- Braço `architecture`: memd temporário isolado (`MEMD_HOME` próprio, porta aleatória, LLM auxiliar desligado), plugin apontando para ele via `MEMORIA_CONFIG`; antes da sessão são semeadas 4 notas (contrato `calculateTotal(items)` com itens `{priceCents, qty}`, retorno `{totalCents, itemCount}`, centavos inteiros sem float, comando `node tests/run.js`) e um plano com checkpoint.
- Braço `baseline`: somente `opencode run` convencional no mesmo repositório, sem memória/plano/snapshot.
- Critérios de aceite ocultos (avaliados fora do repositório): export de `calculateTotal`, `totalCents` correto para `[{199,2},{50,1}] = 448`, `itemCount = 3`, centavos inteiros em outro caso, `node tests/run.js` exit 0.
- Métricas lidas do stream JSON do OpenCode: passos, ferramentas, tokens (input/output/reasoning/cache), custo reportado, tempo, erros; diretórios temporários são removidos e o memd filho encerrado ao final.

Resultado de referência (deepseek-flash, execução atual):

Tarefa `cart` (4 braços, `--tasks=cart`):
- **PASSOU** em todos os portões de medição e ganho (`baseline_measured`, `memory_measured`, `architecture_measured`, `architecture_strategies_measured`, `architecture_strategies_acceptance`, `strategies_beat_architecture_without_strategies`, `strategies_not_worse_than_baseline`).
- **Baseline**: score 1.0, 26 passos, 49,7s, 85.325 tokens, $0,019888.
- **Memory (memória básica)**: score 0.5, 6 passos, 9,8s, 9.749 tokens, $0,002236.
- **Architecture (sem estratégias)**: score 0.4, 13 passos, 37,1s, 23.902 tokens, $0,006342.
- **Architecture + estratégias validadas**: score **1.0**, 10 passos, 28,0s, 19.625 tokens, $0,004872.
- Ganho de estratégias sobre arquitetura sem estratégias: **+0,6**; empate com baseline (1,0), com menos tokens/custo nesta amostra.

Tarefa `auth` (validação do segundo cenário, braço `architecture_strategies`):
- **PASSOU** — score 1.0, 10 passos, 22,4s, 16.923 tokens, $0,003939.

Variabilidade: em execuções anteriores o baseline ora acertou o contrato por inferência (1,0), ora falhou (0,4). Uma execução por tarefa/braço não prova superioridade estatística; o que se repete é a estratégia validada entregando 1,0 e a arquitetura sem estratégias não garantindo o contrato. Próximo passo: repetições/seeds e cenários multi-sessão/interrupção. A arquitetura também produz artefatos auditáveis (plano concluído, checkpoint, memória) que não entram no score.

## Benchmark de estratégias validadas (`bench/strategies.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/strategies.ts [--json]
```

Determinístico, sem LLM, em banco em memória + diretórios temporários. Mede a camada de estratégias por experiência:

- promoção automática cross-project (4 sucessos + 1 falha em 5 projetos → `validada`; estratégia ruim 1/4/2 projetos permanece `candidata`);
- isolamento por papel (estratégia do Planner não aparece para Builder, e vice-versa);
- recomendação por papel/contexto (`carrinho centavos` → estratégia correta; `arquitetura contrato` → Planner);
- exigência de confirmação explícita para criação/validação `global`;
- injeção no adendo apenas de estratégias `validada`, com registro em `retrieval_usage.strategy_ids`;
- atribuição automática do outcome em `recordPlanResult` (`strategy_applications`, incremento de `harmful`/`helpful`);
- metacognição (`signals.learning.strategies`, `weakCandidates`, recomendação `revisar_estrategias`);
- aposentadoria (`retireStrategy`) removendo das listagens ativas;
- calibração sintética de thresholds (60 estratégias × 8 trials, PRNG determinístico):
  - regra atual (`helpful>=2`, `helpful>harmful`, `distinct_projects>=2`): precisão 0,967, recall 0,967, F1 0,967;
  - `helpful>=3 && harmful<=1`: precisão 1,0, recall 0,433 (mais conservadora, perde muitos bons);
  - `helpful>=2 && sucesso>=0.6`: precisão 0,967, recall 0,967.

Resultado de referência: **PASSOU** (14/14 portões); tokens do adendo no cenário de injeção: 207 ≤ 1400.

## Benchmark de ganho de experiência (`bench/experience.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/experience.ts [--json]
```

Determinístico, sem LLM. Simula 3 projetos de treino (validação de estratégias) e 2 projetos holdout com 8 tarefas cada (3 autenticação, 2 banco, 3 simples), comparando três braços em bancos isolados:

- **sem_estrategias**: nenhuma recomendação/aplicação;
- **candidatas**: usa estratégias `candidata` (não validadas);
- **validadas**: usa apenas estratégias `validada` recomendadas por papel/contexto.

Cada tarefa percorre o fluxo real de 4 estados (`recordStrategyRecommendations` → `selectStrategyForStep` → `recordPlanResult` com `appliedStrategyIDs`/`doneWhen manual` → `applyStrategyOutcome`) e há uma tarefa de controle “recomendada sem aplicação” para garantir ausência de crédito indevido.

Resultado de referência:
- **PASSOU** (11/11 portões);
- `sem_estrategias`: 3/8 (38%), complexas 0/5, simples 3/3;
- `candidatas`: 3/8 (38%), complexas 0/5 (candidata promissora não validada não ajuda);
- `validadas`: **8/8 (100%)**, complexas 5/5, simples 3/3;
- delta de sucesso: **+0,625** sobre sem estratégias e sobre candidatas;
- `no_false_credit`: 0 (recomendada sem aplicação não altera `strategy_applications`/`harmful`);
- `tracking_four_states`: 8 linhas com recommended/selected/applied/verified;
- tokens por estratégia: 26 (limite 140).

Observação: é uma simulação determinística de decisão (o “agente” escolhe a primeira estratégia recomendada elegível); comprova o mecanismo de seleção/validação e o ganho no cenário modelado, não ainda um ganho estatístico em projetos reais multi-sessão.


## Benchmark do Attention & Focus Manager (`bench/attention.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/attention.ts [--json]
```

Determinístico, sem LLM. Simula 3 cenários (`audio`, `sync`, `search`) com tarefa principal complexa estagnada + tarefa rápida que a desbloqueia, comparando:

- **sem AFM**: insiste na tarefa principal sem reconhecer estagnação (4 tentativas desperdiçadas por cenário);
- **com AFM**: observa candidatos, seleciona foco, detecta 2 reavaliações sem progresso verificado, suspende com checkpoint/Task Snapshot, resolve a tarefa rápida (progresso via `doneWhen`), retoma a principal preservando tentativas e contexto, detecta stale após novo commit, gera sinal periférico de tarefa crítica e respeita orçamento de exploração.

Resultado de referência:
- **PASSOU** (10/10 portões);
- sem AFM: **0/6** tarefas concluídas · 12 tentativas desperdiçadas;
- com AFM: **6/6** tarefas concluídas · 0 tentativas desperdiçadas · 3 checkpoints · 3 retomadas · stale detectado · contexto recuperado · 3 sinais periféricos · orçamento de exploração respeitado.

Observação: é uma simulação determinística de política de foco, não uma medição em sessões reais do OpenCode; comprova o comportamento do mecanismo e a redução de retrabalho no cenário modelado.


## Benchmark de calibração do AFM (`bench/attention-calibration.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/attention-calibration.ts [--json]
```

Determinístico, sem LLM. Gera históricos reais em `attention_decisions` usando as APIs do AFM e avalia `getAttentionCalibration`:

- **projeto “thrashing”**: 4 trocas de foco, apenas 1 seguida de progresso verificado, e 2 rodadas de exploração → sugere `hysteresis 12→15`, `weights.switchCost -0.7→-0.84`, `explorationBudget 3→2`;
- **projeto “saudável”**: 3 trocas, todas seguidas de progresso verificado → nenhuma sugestão de histerese/custo de troca;
- verifica limites das sugestões (`hysteresis <= 40`, `switchCost >= -1.5`, `explorationBudget >= 1`) e que nada é aplicado automaticamente (`applied: false` e config inalterada).

Resultado de referência: **PASSOU** (11/11 portões). Observação: é uma calibração consultiva determinística sobre histórico simulado; a aplicação online e a validação estatística em sessões reais ficam para os próximos experimentos.


## Benchmark de aprendizagem de atenção com dados sintéticos (`bench/attention-sim.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/attention-sim.ts [--json] [--out=trajectories.jsonl] [--train=80] [--holdout=60] [--epochs=400]
```

Determinístico, sem LLM. Gera projetos sintéticos com 4–8 tarefas, DAG de dependências e os 10 fatores do AFM; um modelo “verdadeiro” de desfecho diferente dos pesos default produz rótulos binários para **todos os candidatos viáveis** em cada estado (contrafactuais). Treina offline uma regressão logística com padronização de features e L2 e compara três políticas no mesmo holdout de 60 projetos com common random numbers por tarefa/tentativa:

- **determinístico**: pesos default do AFM;
- **aprendido**: pesos estimados pela regressão logística;
- **oráculo**: pesos verdadeiros do simulador (referência superior).

Resultado de referência:
- **PASSOU** (10/10 portões);
- dados: 11.708 exemplos contrafactuais em 4.364 estados (2,68 braços/estado);
- treino: acurácia 0,725; pesos aprendidos `unblock=+2,52`, `urgency=+2,25`, `switchCost=-1,78`, `effort=-0,30`;
- conclusão média: determinístico 50,6% → **aprendido 54,7%** (+4,1 p.p.); oráculo 54,4%;
- utilidade média: −4,915 → **−4,682**; produtividade 53,3% → 56,1%; tentativas por projeto empatadas (12,98, limite de orçamento).

Observação: é uma validação sintética do pipeline de dados contrafactuais + modelo leve + holdout; não prova ganho em projetos reais nem autoriza usar a política aprendida em produção. O próximo passo é shadow mode sobre decisões reais e, só depois, validação em sessões reais do OpenCode.


## Geração de dados sintéticos e fator neural de atenção

```bash
# gera projetos sintéticos com teto estrito de custo, checkpoint e auditoria de viés
BUN_BE_BUN=1 "$CLI" bench/attention-data-gen.ts --budget-usd=10 --dir=bench/results/attention-synth --concurrency=8
# treina a MLP e avalia o fator neural dentro do score do AFM
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts --dir=bench/results/attention-synth --epochs=20 --hidden=24
```

- **`attention-data-gen.ts`**: chama a API DeepSeek (`deepseek-flash`) com `thinking: disabled`, JSON estruturado, reserva de pior caso por chamada, tarifa peak/off-peak e cache hit, parada antes de exceder o orçamento, resume por `state.json`/`projects.jsonl`/`calls.jsonl` e `audit.json`.
- **Controles de viés**: manifesto local estratificado (12 domínios, 10 stacks, 6 cenários, 5 topologias, 12 tipos de tarefa, contexto em hipercubo latino); prompt exige tipos obrigatórios por projeto; topologias de dependência são reparadas localmente; criticidade limitada a 1 tarefa por projeto; domínio/stack/tipo não são features nem causa do desfecho; auditoria de shares, cobertura, duplicatas e tipos faltantes.
- **`attention-nn.ts`**: treina uma MLP pequena (10 fatores → 24 ocultas → 1 saída sigmoide) com rótulos contrafactuais não lineares, separação por projeto em treino/validação/holdout, calibração do peso do fator neural na validação e avaliação final no holdout; exporta `model.json` compatível com `memd/src/core/attention-neural.ts` e `report.json`.
- **Integração AFM**: o fator neural soma ao score determinístico com peso `attention.weights.neural` (`score = (Σ w_i f_i + w_neural neuralAttention) * 100`); desativado por padrão com fallback silencioso; não altera permissões, checkpoint, histerese, `doneWhen`, tentativas ou exploração.

Piloto (2 execuções de ~US$ 0,05; 28 projetos aceitos no piloto final): todos os portões de viés/cobertura passaram; no holdout sintético, AFM determinístico 53,3% → AFM + fator neural (peso 1) **56,7%** de conclusão e utilidade 2,932 → 3,132.

Execução completa (teto US$ 9,90 adicionais; total com pilotos ≤ US$ 10): 6.748 projetos aceitos / 40.458 tarefas, 1.697 chamadas, 10 lotes rejeitados, **US$ 9,8915** gastos; 12 domínios (share máx. 8,4%), 10 stacks (10,1%), 12 tipos de tarefa (13,2%), criticidade 15,7%, duplicatas 9,9%, 14 projetos com tipo obrigatório faltante. Holdout de 1.024 projetos (treino 4.750 / validação 974): AFM determinístico 48,2% → AFM + fator neural (peso 7 calibrado na validação) **49,1%** de conclusão, utilidade 2,624 → 2,676, produtividade 72,2% → 72,8%, capturando 77% do ganho do oráculo (49,4%); **19/19 portões**. O portão de conclusão passou a ser relativo ao oráculo (capturar ≥50% do ganho do oráculo e ganho absoluto ≥0,5 p.p.), porque o teto do oráculo era ~1,1 p.p. Modelo copiado para `~/.memd/models/attention-nn.json` e mantido desativado/shadow. Validação real pendente.

### Suítes de cenários (`--suite`)

`attention-data-gen.ts` aceita `--suite=default|complex|adversarial|trajectory|validation` (padrão `default`, que preserva o comportamento anterior: 4-8 tarefas, 6 cenários, parse 3-12 tarefas por projeto). Cada suíte usa seu próprio pool de cenários/famílias, faixa de `taskCount`, limites de parse e instruções adicionais no prompt; o teto de orçamento (`spent + reserved + worst <= budget`), a reserva de pior caso, o checkpoint/resume e a auditoria continuam iguais. Use um `--dir` separado por suíte (o state registra a suíte e recusa misturar suítes no mesmo diretório).

| Suíte | Tarefas/projeto | Cenários/famílias | Parse aceito |
| --- | --- | --- | --- |
| `default` | 4-8 | 6 cenários originais | 3-12 |
| `complex` | 30-60 | 12 cenários complexos (priorização, requisitos, evidência desatualizada, estratégia obsoleta, conflito curto/longo prazo...) | 24-80 |
| `adversarial` | 12-30 | 10 cenários adversariais (urgência enganosa, dependência invertida, teste falso positivo, escopo ambíguo, regressão silenciosa, sinal contraditório...) | 9-40 |
| `trajectory` | 16-40 | 7 cenários de trajetória (ramificação, mudança no meio, retomada após falha, tradeoff custo/qualidade, replanejamento encadeado...) | 12-60 |
| `validation` | 12-28 | 6 famílias independentes com prefixo `validacao_*` (manutenção legada, migração crítica, incidente de produção, produto regulado, equipe distribuída, legado sem testes) | 9-40 |

Novos controles: `--max-calls=N` (0 = sem limite; para de lançar novos lotes quando `state.calls + em voo >= N`, contando erros em `state.calls`), `--max-projects=N` opcional (para de lançar lotes quando `acceptedProjects >= N`; pode ultrapassar em até um lote/concorrência) e `--dry-run` (imprime manifesto e prompt do lote 0, orçamento de pior caso e resumo, sem ler chave nem chamar a API).

```bash
# inspeção local sem gasto: manifesto/prompt e pior caso do primeiro lote
BUN_BE_BUN=1 "$CLI" bench/attention-data-gen.ts --suite=complex --dry-run
# piloto controlado de uma suíte (ex.: 2 chamadas, teto rígido)
BUN_BE_BUN=1 "$CLI" bench/attention-data-gen.ts --suite=complex --budget-usd=1 --max-calls=2 --dir=bench/results/attention-complex
# treino/avaliação posterior com o mesmo pipeline neural
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts --dir=bench/results/attention-complex --epochs=20 --hidden=24
```

Os campos `suite` foram adicionados ao `state.json`, `audit.json` e a cada projeto em `projects.jsonl` (campo extra, compatível com `attention-nn.ts`).

### Combinar suítes (`--dirs`) e avaliação externa (`--eval-only`)

```bash
# treino combinando várias suítes; projectID recebe prefixo "<label>__" para evitar colisões
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts \
  --dirs=complex:bench/results/attention-synth-complex,adversarial:bench/results/attention-synth-adversarial,trajectory:bench/results/attention-synth-trajectory \
  --out=bench/results/attention-combined-v2/model.json --epochs=20 --hidden=24

# avaliação externa no holdout de validação: determinístico + oráculo míope + modelos neurais comparados
BUN_BE_BUN=1 "$CLI" bench/attention-nn.ts --eval-only \
  --eval-dir=bench/results/attention-synth-validation \
  --models=original=$HOME/.memd/models/attention-nn.json,new=bench/results/attention-combined-v2/model.json \
  --seeds=3 --out-report=bench/results/attention-eval.json
```

- `--dirs=label1:path1,label2:path2`: carrega `projects.jsonl` de vários diretórios e prefixa `projectID` com `<label>__`. Sem `--dirs`, `--dir` mantém o comportamento anterior.
- `--eval-only`: não treina nem grava modelo; avalia apenas no `--eval-dir` (ex.: `attention-synth-validation`, holdout independente). Políticas sempre incluem `det` (AFM determinístico) e `oracle` (pontuação míope `trueProbability`). `--models=label=path,...` adiciona modelos neurais (`score = AFM + recommendedWeight * neuralAttention`). `--seeds=N` (default 3) varia o salt do RNG de desfecho para média/desvio por seed; `--out-report` default é `<eval-dir>/report-eval.json`.
- O relatório inclui auditoria do dataset, diversidade topológica, dificuldade (determinístico vs oráculo míope), ambiguidade (margem top1-top2 do score determinístico), consequência futura (myopic `trueProbability` vs determinístico; oráculo não é busca exaustiva) e leakage/independência (10 fatores AFM, cosseno pesos default vs `TRUE_WEIGHTS`, termos não lineares do simulador), além de deltas vs determinístico e vs `neural:original` (quando rotulado `original`).


## Experimento de continuidade multi-sessão (`bench/continuity.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/continuity.ts [--json]
```

Determinístico, sem LLM. Sessão 1 registra decisão `priceCents/qty → totalCents/itemCount`, plano, checkpoint e Task Snapshot; um commit durante a interrupção torna o snapshot stale; sessão 2 compara sem continuidade vs com injeção estável + Project Snapshot + retomada via Task Snapshot.

Resultado de referência: **PASSOU** (11/11 portões) — com continuidade: 100% de aceite, contrato/checkpoint/próxima ação recuperados, stale detectado, 619 tokens; sem continuidade: 40% de aceite e 207 tokens. Limitação: simulação determinística do protocolo; teste live em OpenCode ainda pendente.


## Piloto live de continuidade multi-sessão (`bench/continuity-opencode.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/continuity-opencode.ts --live --max-cost-usd=0.30
```

Duas sessões novas reais do OpenCode (`deepseek/deepseek-flash`) no mesmo cenário: sessão anterior interrompida com nota de contrato, plano/checkpoint e Task Snapshot stale. O braço `without_continuity` usa `build` sem memd; o braço `with_continuity` usa `software-engineer` + memd semeado.

Resultado de referência (teto US$ 0,30): **PASSOU 11/11 portões** — ambos aceite 1,0 (efeito teto); com continuidade: 15 passos, 26.894 tokens, US$ 0,006431, 33,9 s; sem continuidade: 21 passos, 68.401 tokens, US$ 0,015552, 42,1 s. Deltas: −41.507 tokens (−60,7%), −6 passos, −US$ 0,009121, −8,2 s. Custo do piloto gravado: US$ 0,021983. Limitação: o contrato foi resolvido pelos dois braços; o ganho demonstrado é de eficiência/retomada, não de qualidade.


## Suíte de continuidade ampliada (`bench/continuity-suite.ts`)

```bash
BUN_BE_BUN=1 "$CLI" bench/continuity-suite.ts [--json]
```

3 cenários (`cart`, `ledger`, `discount_change`) × 2 repetições × 2 braços determinísticos. Inclui contrato mais longo, rejeição de entradas inválidas, mudança de requisito durante a interrupção e Task Snapshot stale.

Resultado de referência: **PASSOU 10/10 portões** — com continuidade 1,0 em todos os cenários; sem continuidade 0,4 / 0,33 / 0,38; delta médio +0,63; contexto máximo 650 tokens; repetições consistentes.

Também foi validado o live com fator neural ativo no memd temporário (`CONT_NEURAL=on`): aceite 1,0, 14 passos, 29.217 tokens, US$ 0,007323 (referência sem neural: 15 passos, 26.894 tokens, US$ 0,006431) — sem ganho de qualidade na tarefa simples, integração confirmada.


## Protocolo P2-06 A–E (`bench/p2-06-opencode.ts`)

```bash
# dry-run: imprime o desenho (grupos A–E, tarefas, repetições, ordem latina, modelo, orçamento)
BUN_BE_BUN=1 "$CLI" bench/p2-06-opencode.ts --json
BUN_BE_BUN=1 "$CLI" bench/p2-06-opencode.ts --groups=A,C --tasks=cart --repetitions=2 --json

# live (somente após congelar docs/PROTOCOLO-P2-06.md; default gratuito custo zero)
P206_MODEL=opencode/deepseek-v4.1-flash-free BUN_BE_BUN=1 "$CLI" bench/p2-06-opencode.ts --live --json \
  --out-report=bench/results/p2-06-live.json
# modelo pago exige teto explícito (--max-cost-usd>0); aborta antes de um run se gasto + reserva > teto
```

Pré-registro completo em `docs/PROTOCOLO-P2-06.md`. O harness mantém agente `software-engineer`, plugin/memd e atenção determinística em todos os grupos; mede continuidade (B−A), estratégias validadas (C−B), fator neural global (D−C) e RL por projeto (E−D) em 5 tarefas (`cart`, `ledger`, `discount`, `uncommitted`, `resume`), com avaliação oculta fora do workspace e relatório de aprovação total/parcial, conclusões incorretas, tokens, tempo, custo por aprovada e deltas pareados com média/desvio. Sem `--live` não há rede/CLI/API.

## Dataset combinado, RL por projeto e comparações live finais

- **Dataset adicional de US$ 1,70:** 1.220 projetos aceitos, 306 chamadas, 1 lote rejeitado, US$ 1,6949, 428 s (`bench/results/attention-synth-rl/`).
- **Treino combinado:** 7.968 projetos (6.748 + 1.220), 5.608 treino / 1.166 validação / 1.194 holdout, 90.000 exemplos, MLP 10→24→1, 20 épocas; **19/19 portões**:
  - AFM determinístico 48,2% → fator neural (peso 7) **49,1%**; utilidade 2,618 → 2,672; produtividade 72,1% → 72,7%; captura 75,2% do ganho do oráculo; Brier ~1,5e-5;
  - auditoria: 12 domínios (share máx. 8,4%), 10 stacks (10,1%), 12 tipos de tarefa (13,2%), criticidade 15,7%, duplicatas 10,1%, faltantes 0,24%;
  - modelo salvo em `bench/results/attention-synth-combined/model.json` e implantado em `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`); config live ativa (`shadow:false`, peso 7) + RL online por projeto (`attention_rl_state`, lr 0.05, maxAbsWeight 0.5, maxAdjustment 0.25).
- **Continuidade live `cart` com modelo gratuito OpenCode** (`opencode/deepseek-v4.1-flash-free`, `CONT_NEURAL=on`): sem continuidade 1,0 / 17 passos / 64.212 tokens / $0 / 97,6 s; com continuidade 1,0 / 10 passos / 30.067 tokens / $0 / 80,5 s (−53,2% tokens, −7 passos, −17,1 s; portão de custo não se aplica pois ambos são gratuitos). Relatório: `bench/results/continuity-opencode-free-cart.json`.
- **Continuidade live `ledger` com deepseek-flash + fator neural ativo:** sem continuidade aceite 0,33 (9 passos, 15.916 tokens, $0,004340, 21,3 s); com continuidade aceite **1,0** (12 passos, 26.403 tokens, $0,006683, 38,8 s) — ganho de qualidade +0,67, mas os portões de redução de eficiência falharam porque o braço com memória fez mais trabalho. Relatório: `bench/results/continuity-opencode-ledger-neural.json`.
- **Observação:** o modelo neural está ativo em produção local, mas a evidência real ainda é limitada; usar `attention.neural.enabled=false` ou `shadow:true` como rollback e monitorar `attention_decisions`/`attention_rl_state`.
