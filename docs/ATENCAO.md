# Attention & Focus Manager (AFM)

> **Idioma:** [Português](ATENCAO.md) | [English](en/ATENCAO.md)

Módulo determinístico do `memd` (`memd/src/core/attention.ts`) que decide **o que merece atenção agora**, protege o foco em execução e preserva tarefas suspensas. Subordinado às permissões e à identidade canônica: atenção/foco só mudam prioridade, nunca autorizações.

## Máquina de 7 estados
`OBSERVE → SELECT → FOCUS → REASSESS → SUSPEND/RESUME → EXPLORE`, com trilha auditável em `attention_decisions` (de/para, motivo, score, custo de troca, progresso Δ).

A especificação formal (tabela de transições, guardas, efeitos, erros e política de decisão) está em [`ATENCAO-FSM.md`](./ATENCAO-FSM.md), com casos de teste determinísticos em `memd/test/attention-fsm.test.ts`.

## Candidatos
- Derivados de `plan_steps` do plano ativo + `tasks` abertas (fonte única de verdade; nada duplicado).
- Janela configurável (`attention.candidateWindow`, padrão 6); restantes continuam disponíveis na fila.
- Score determinístico e explicável por fatores: importância, urgência, impacto, desbloqueio (dependências no plano), esforço, progresso verificado, confiança (estratégia recomendada), espera, custo de troca e aprendizado (`attention.weights`).
- **Progresso só é verificado por evidência**: critérios `doneWhen` via `verifyStepAcceptance` (arquivo/teste/commit/evidência de ferramenta); nunca auto-declaração de percentual.

## Foco, histerese e custo de troca
- Um trabalho principal por `project_id/session_id/agent`.
- Troca de foco exige vantagem maior que a histerese (`attention.hysteresis`, padrão 12) ou `force: true`/incidente crítico.
- Toda troca ou suspensão exige **checkpoint obrigatório** (`checkpoint_obrigatorio`) e grava Task Snapshot do trabalho anterior com motivo “troca de foco”.
- Suspender/retomar **não** altera `plan_step_attempts`, `plan_runs` nem contadores de limite de 3/5 tentativas.

## Task Snapshot
`task_snapshots` guarda uma fotografia por trabalho suspenso: progresso/critérios verificados, arquivos, descobertas, hipóteses, tentativas, próxima ação, motivo da pausa, condições de retomada, commit de origem e hash. É derivado/estruturado (não é fonte de verdade paralela). Na retomada, se o commit atual mudou desde a suspensão, `resume` retorna `stale: true`.

## Reavaliação e exploração
- `reassess` compara o progresso verificado atual com o último registrado; `attention.reassessWithoutProgress` (padrão 2) avaliações consecutivas sem progresso levam a `REASSESS` (decisão `reconsider`).
- Mesmo quando há progresso verificado, `reassess` compara o foco ativo com a melhor alternativa: se a alternativa superar o ativo por margem >= `hysteresis` (ou for crítica), retorna `switchSuggested` e estado `REASSESS` (decisão `reconsider`), evitando que uma tarefa produtiva permaneça em foco indefinidamente diante de outra muito superior; a troca continua exigindo checkpoint.
- `explore` incrementa orçamento limitado (`attention.explorationBudget`, padrão 3); exceder retorna `orcamento_exploracao_excedido`. `SELECT` de novo foco zera o contador de exploração.
- `maxSuspendedPerAgent` (padrão 3) limita tarefas suspensas simultâneas; `quickTasksBeforeReassess` (padrão 2) sinaliza `needsReassess` após tarefas rápidas consecutivas.

## API, tool e injeção
- `GET /v1/focus/state?projectID=&sessionID=&agent=`
- `GET /v1/focus/candidates?projectID=&sessionID=&agent=`
- `GET /v1/focus/snapshots?projectID=&status=&workID=`
- `GET /v1/focus/decisions?projectID=&limit=`
- `GET /v1/focus/signals?projectID=&status=&kind=&limit=`
- `GET /v1/focus/calibration?projectID=&minSamples=`
- `POST /v1/focus/{observe,select,reassess,suspend,resume,explore}` (escrita com `x-memd-capability`, somente Software Engineer primário).
- `POST /v1/focus/scan` executa a varredura determinística de atenção periférica; `POST /v1/focus/signals/ack` reconhece por `id`, `kind` ou `all`.
- Tool `memory_focus`: ações de leitura `state`, `candidates`, `snapshots`, `signals`, `calibration`; ações de escrita `observe/select/reassess/suspend/resume/explore/scan/ack` (por Software Engineer).
- Injeção compacta no adendo dinâmico: `Atenção e foco` com estado, foco ativo, progresso, contadores e top 3 candidatos (somente quando existe estado de atenção para a sessão).

## Configuração
```json
{
  "attention": {
    "enabled": true,
    "candidateWindow": 6,
    "maxSuspendedPerAgent": 3,
    "reassessWithoutProgress": 2,
    "quickTasksBeforeReassess": 2,
    "hysteresis": 12,
    "agingPerCycle": 2,
    "explorationBudget": 3,
    "peripheralErrorThreshold": 3,
    "peripheralWindowMinutes": 15,
    "neural": {
      "enabled": false,
      "modelPath": "~/.memd/models/attention-nn.json",
      "shadow": true,
      "rl": {
        "enabled": false, "learningRate": 0.05,
        "maxAbsWeight": 0.5, "maxAdjustment": 0.25
      }
    },
    "weights": {
      "importance": 1.0, "urgency": 0.8, "impact": 0.7, "unblock": 0.8,
      "effort": -0.4, "progress": 0.6, "confidence": 0.6, "wait": 0.5,
      "switchCost": -0.7, "learning": 0.4, "neural": 0.0
    }
  }
}
```

## Atenção periférica (eventos do `memd`)
`scanAttentionSignals` roda de forma determinística, sem LLM, a cada tick do worker e sob demanda via `POST /v1/focus/scan`. Ela monitora:

- trabalho ativo estagnado (`REASSESS` ou `reassess_without_progress >= threshold`) → sinal `stalled` (`warn`);
- etapa ativa `bloqueada` ou `plan_run` em `blocked` → `blocked_work` (`high`);
- tarefa aberta crítica/urgente fora do foco atual → `critical_task` (`high`);
- erros recentes de ferramenta acima de `peripheralErrorThreshold` em `peripheralWindowMinutes` → `tool_errors` (`warn`);
- snapshot suspenso cujo commit de origem mudou → `stale_snapshot` (`info`);
- `plan_run` bloqueado sem estado ativo → `plan_blocked` (`high`).

Sinais ficam em `attention_signals` com deduplicação por `(projeto, sessão, agente, kind, work)`, atualização de mensagem/severidade e resolução automática (`resolvido`) quando a condição desaparece. `ack` marca como `reconhecido`. Os sinais pendentes entram na injeção compacta (`Atenção e foco`) e no Project Snapshot (`focus.signals`), acionando o Software Engineer no próximo turno sem polling caro no modelo.

## Integração com Project Snapshot e metacognição
- O Project Snapshot ganhou a seção versionada `focus` (`attention_states`, Task Snapshots suspensos, sinais pendentes e contagem de decisões), renderizada no Markdown (`## Foco e atenção`) e no snapshot compacto (`Foco:` / `Sinais:`). As rotas de foco atualizam o snapshot imediatamente após mutações.
- A metacognição (`GET /v1/metacognition`, `memory_metacognition`) agora expõe `signals.attention` (estados, decisões por ação, trocas, suspensões, retomadas stale, progresso médio, sinais pendentes) e recomendações determinísticas: `revisar_sinais_atencao`, `troca_de_foco_excessiva`, `revisar_snapshot_stale` e `tarefas_suspensas_abertas`.

## Calibração determinística a partir do histórico
`getAttentionCalibration` (`GET /v1/focus/calibration`, ação `calibration` do `memory_focus`) analisa `attention_decisions` em ordem por sessão/agente e avalia se cada `switch`/`resume` foi seguido de progresso verificado (`progress_delta >= 0.05` em um `reassess` subsequente) antes da próxima mudança de foco. Retorna:

- métricas: amostras de foco, sucessos/falhas, taxa de sucesso de trocas e retomadas, retomadas stale, custo médio de troca, eventos de progresso e contagem de exploração;
- sugestões limitadas e explicáveis (`hysteresis`, `weights.switchCost`, `maxSuspendedPerAgent`, `explorationBudget`) quando há amostra mínima (`minSamples`, padrão 2) e baixa taxa de progresso;
- `advice` para revalidar snapshots stale e `suggestedPatch` com os valores propostos;
- sempre `applied: false`: a calibração é **consultiva** e nunca altera a configuração automaticamente.

A metacognição inclui `signals.attention.calibration` (métricas, sugestões e `applied`) e recomenda `calibrar_atencao` quando há ajustes sugeridos.

## Aprendizagem com projetos sintéticos
`bench/attention-sim.ts` gera projetos sintéticos com DAG de tarefas e os mesmos fatores observáveis do AFM, simula desfechos por um modelo “verdadeiro” distinto dos pesos default e produz **rótulos contrafactuais para todos os candidatos viáveis em cada estado** (não apenas para a ação escolhida). Em seguida treina offline uma regressão logística leve (sem dependências externas) e compara a política aprendida com o score determinístico em holdout de projetos sintéticos com seeds disjuntas.

Resultados de referência (80 projetos de treino, 60 de holdout, 400 épocas):
- 11.708 exemplos contrafactuais em 4.364 estados (2,68 braços/estado);
- acurácia de treino 0,725;
- pesos aprendidos recuperam a direção do simulador (`unblock` +2,52, `switchCost` −1,78, `urgency` +2,25);
- conclusão: determinístico **50,6%** vs aprendido **54,7%** (+4,1 p.p.); utilidade média −4,915 vs −4,682; produtividade 53,3% vs 56,1%; oráculo 54,4% (política aprendida se aproxima/supera o oráculo por ruído de amostragem);
- **PASSOU** em 10/10 portões.

Observação importante: é um experimento **sintético** para validar o pipeline de dados contrafactuais, treino leve e avaliação em holdout. O simulador é uma aproximação do AFM; os ganhos não substituem validação em sessões reais do OpenCode. A opção `--out=trajectories.jsonl` exporta as trajetórias geradas para inspeção/treino externo.

## Fator neural de atenção
Documento dedicado (arquitetura do modelo, fórmula, RL por projeto, pipeline do prompt dinâmico, governança P2-06, configuração e auditoria): [`ATENCAO-NEURAL.md`](./ATENCAO-NEURAL.md).

O fator neural é um **fator adicional com peso na decisão do AFM**, não um substituto da política determinística:

```text
score = (Σ w_i * fator_i + w_neural * neuralAttention(fatores)) * 100
```

- `neuralAttention(fatores)` é produzido por uma MLP pequena (`memd/src/core/attention-neural.ts`) a partir dos 10 fatores observáveis do AFM, com saída em [0,1].
- `attention.weights.neural` define o peso do fator na decisão; `attention.neural.enabled` e `attention.neural.modelPath` habilitam/carregam o modelo.
- `attention.neural.shadow` (padrão `true`) computa e expõe `factors.neural` para auditoria/observação **sem alterar o score**; para o fator influenciar a decisão é preciso `shadow: false` e peso `> 0`.
- O padrão continua **desativado** (`enabled: false`, peso `0`) com fallback silencioso (`neuralAttention = 0`) se o modelo faltar ou for inválido.
- Histerese, custo de troca, checkpoint, limites de tentativas, `doneWhen`, permissões e orçamento de exploração continuam determinísticos e fora do controle da rede.

### RL online por projeto
Além do modelo global treinado offline, cada projeto pode manter um **adaptador neural residual online** (`attention_rl_state`, `memd/src/core/attention-rl.ts`):
- inicializa em zero e não altera o modelo global;
- a cada desfecho verificado em `reassess` (progresso `progressDelta >= 0.05` ou reconsideração por estagnação), atualiza pesos lineares over the 10 fatores com `advantage = reward - baseline EMA` (política residual bounded, L2 decay e clamps `maxAbsWeight`/`maxAdjustment`);
- o fator neural efetivo é `clamp(neuralGlobal + prediçãoRL, 0, 1)`;
- configuração `attention.neural.rl { enabled, learningRate, maxAbsWeight, maxAdjustment }`; padrão desativado no código, podendo ser ativado por projeto no config do `memd`;
- o adaptador é isolado por `project_id` e auditável via `attention_rl_state`.
Isso implementa uma forma conservadora de aprendizado por reforço/bandit contextual por projeto, sem tocar no modelo global nem em permissões.

**Estado live atual:** o modelo combinado está implantado em `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`) e ativo com `enabled:true`, `shadow:false`, `weights.neural:7`; o RL por projeto também está ativo (`enabled:true`, `learningRate:0.05`, `maxAbsWeight:0.5`, `maxAdjustment:0.25`). O código mantém o padrão desligado/shadow para instalações novas.

### Geração de dados sintéticos e treino
- `bench/attention-data-gen.ts` gera projetos via API DeepSeek com **teto rígido de custo** (`--budget-usd`), reserva de pior caso por chamada, contabilização peak/off-peak e cache hit, checkpoint/resume (`state.json`, `projects.jsonl`, `calls.jsonl`) e auditoria (`audit.json`).
- Amostragem estratificada local controla viés: domínio, stack, cenário, topologia, contexto e tipos obrigatórios de tarefa; topologias de dependência são reparadas para a topologia sorteada (evita cadeia única concentrada); criticidade é limitada a 1 tarefa por projeto; domínio/stack/tipo não entram como features nem como causa do desfecho.
- `bench/attention-nn.ts` lê os projetos, separa treino/validação/holdout por projeto, simula rótulos contrafactuais com modelo não linear, treina a MLP (padronização + Adam + L2), calibra o peso do fator neural na validação e mede no holdout; também audita cobertura e shares de domínio/stack/tipo, duplicatas e criticidade.
- Comandos: `bun bench/attention-data-gen.ts --budget-usd=... --dir=...`, `bun bench/attention-nn.ts --dir=...`.
- Piloto (2 × ~US$ 0,05, 28 projetos aceitos no piloto final): 18 portões de viés/cobertura passando no desenho; AFM determinístico 53,3% → AFM + fator neural (peso 1) 56,7% de conclusão no holdout sintético, utilidade 2,932 → 3,132.
- Execução principal (6.748 projetos; US$ 9,8915 + pilotos ~US$ 0,094; 1.697 chamadas; 10 lotes rejeitados).
- Execução adicional de US$ 1,70: 1.220 projetos aceitos, 306 chamadas, 1 lote rejeitado, US$ 1,6949, 428 s (`bench/results/attention-synth-rl/`). Dataset combinado: **7.968 projetos**, split 5.608 treino / 1.166 validação / **1.194 holdout**, 90.000 exemplos, MLP 10→24→1; AFM determinístico 48,2% → AFM + fator neural (peso 7) **49,1%** de conclusão, utilidade 2,618 → 2,672, produtividade 72,1% → 72,7%, capturando **75,2%** do ganho do oráculo (49,4%); Brier holdout ~1,5e-5; 19/19 portões; 12 domínios (8,4%), 10 stacks (10,1%), 12 tipos (13,2%), criticidade 15,7%, duplicatas 10,1%, faltantes 0,24%.
- Modelo combinado implantado em `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`), **ativo na configuração live** (`enabled:true`, `shadow:false`, `weights.neural:7`) e verificado em `/v1/focus/candidates` (`neural` 0,306/0,273/0,273; scores 372,68/336,69/336,10). O código default continua desativado/shadow; a validação real ainda é insuficiente e o rollback é por configuração (`enabled:false` ou `shadow:true`).

## Verificação
- Testes determinísticos em `memd/test/attention.test.ts` (7 testes): candidatos/histerese/checkpoint/Task Snapshot/stale/exploração, progresso por `doneWhen` + injeção, atenção periférica (dedup, ack, resolução automática, snapshot e metacognição), calibração consultiva sem alterar config, fator neural com peso/shadow/fallback e RL por projeto (aprendizado, isolamento, limites e desligamento). Suíte total: **54 pass, 0 fail, 727 asserções**; plugin **10 pass, 0 fail, 44 asserções**.
- Benchmark `bench/attention.ts` (3 cenários: áudio, sincronização, busca):
  - sem AFM: **0/6** tarefas concluídas e 12 tentativas desperdiçadas;
  - com AFM: **6/6** concluídas, 0 tentativas desperdiçadas, 3 checkpoints, 3 retomadas, detecção de stale e resolução de contexto, 3 sinais periféricos, orçamento de exploração respeitado;
  - **PASSOU** em 10/10 portões.
- Benchmark `bench/attention-calibration.ts`:
  - projeto “thrashing” (4 trocas, 1 produtiva, 2 explorações): sugestões `hysteresis 12→15`, `weights.switchCost -0.7→-0.84`, `explorationBudget 3→2`;
  - projeto “saudável” (3 trocas, 3 produtivas): nenhuma sugestão de histerese;
  - **PASSOU** em 11/11 portões, com config inalterada (`applied: false`).

## Limitações e próximos passos
- A atenção periférica é consultiva: gera sinais e injeção, não interrompe automaticamente a execução do Builder (interrupção continua decisão do Software Engineer via `memory_focus`).
- A calibração produz sugestões consultivas limitadas a partir de `attention_decisions`; a aplicação automática/online dos ajustes e a validação em sessões reais ainda ficam para experimentos futuros.
- O modelo neural está ativo na configuração live local, mas a evidência de ganho em projetos reais ainda é insuficiente. O Brier quase perfeito (~1,5e-5) reflete que o treino aprendeu o simulador sintético; o peso 7 foi escolhido no limite da grade de validação e pode dominar diferenças pequenas. Monitorar `attention_decisions`, `attention_rl_state` e usar rollback (`enabled:false` ou `shadow:true`) se houver decisões ruins; o RL online também pode sofrer drift e deve ser acompanhado.
- O benchmark do AFM é uma simulação determinística de decisões (não mede ainda sessões reais do OpenCode com/sem AFM).
- Por ser opt-in (`attention.enabled`), o AFM não contamina os experimentos A/B/C/D existentes.
