# Rede neural de atenção e foco (fator neural do AFM)

> **Idioma:** [Português](ATENCAO-NEURAL.md) | [English](en/ATENCAO-NEURAL.md)

Documento de referência sobre o **fator neural** do Attention & Focus Manager (AFM) do `memd`: contrato do modelo, fórmula de decisão, RL residual por projeto, como o fator chega (ou não) aos prompts dinâmicos, governança de promoção e limites. Este documento descreve o **código atual** e separa explicitamente o que está implementado do que é proposta/futuro.

## 1. Resumo e status atual

O AFM determinístico (`memd/src/core/attention.ts`) decide **o que merece atenção agora** a partir de candidatos derivados do plano ativo e de tarefas abertas, com score explicável por 10 fatores observáveis. O fator neural é apenas **um fator adicional com peso configurável** nesse score — não substitui a política determinística, a FSM, a histerese, o checkpoint, as permissões nem a identidade canônica.

```text
score = (Σ w_i * fator_i + w_neural * neuralAttention(fatores)) * 100
```

Duas formas de operação são importantes:

| Modo | O que faz | Efeito no score/ranking |
| --- | --- | --- |
| **Shadow** (`attention.neural.shadow: true`, padrão do código) | Carrega o modelo, calcula `neuralAttention` e expõe `factors.neural` para auditoria/observação | **Nenhum**: `effectiveNeuralWeight = 0`; o score e a ordem dos candidatos não mudam |
| **Ativo** (`shadow: false` e `weights.neural != 0`) | O fator neural multiplicado por `weights.neural` entra na fórmula do score | Pode alterar score, ranking, top 3 injetado e resultado das comparações de `select`/`reassess` (as guardas determinísticas continuam valendo) |

**Estado live informado para esta documentação** (não lido/alterado por este documento):

- `attention.neural.enabled = true`;
- `attention.neural.shadow = true`;
- `attention.neural.rl.enabled = false`;
- `attention.weights.neural = 7`;
- modelo em `~/.memd/models/attention-nn.json` (backup `~/.memd/models/attention-nn-v1.json`).

Consequência prática: **hoje o fator neural é calculado e auditado em shadow, mas não influencia o score, o ranking nem o prompt dinâmico**. O RL por projeto está desligado e não soma correção. O modelo treinado **não deve ser tratado como prova de ganho real** sem passar pelos portões do protocolo P2-06 (`docs/PROTOCOLO-P2-06.md`), pois a evidência atual é majoritariamente sintética.

> Nota de divergência documental: seções históricas de `docs/ATENCAO.md` e `docs/ADR.md` descrevem uma implantação anterior com `shadow: false` e RL ativo. O estado live considerado aqui é o acima (`shadow: true`, `rl.enabled: false`); o código mantém o padrão desligado/shadow para instalações novas.

## 2. Arquitetura e contrato do modelo

Arquivo: `memd/src/core/attention-neural.ts`.

### 2.1 Arquivo JSON versão 1

O modelo é um JSON pequeno com contrato validado em tempo de carregamento (`validateModel`):

```json
{
  "version": 1,
  "features": ["importance", "urgency", "impact", "unblock", "effort", "progress", "confidence", "wait", "switchCost", "learning"],
  "mean": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "std": [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  "hiddenActivation": "relu",
  "outputActivation": "sigmoid",
  "layers": [
    { "weights": [[/* 10 entradas x 24 neurônios */]], "bias": [/* 24 */] },
    { "weights": [[/* 24 entradas x 1 saída */]], "bias": [/* 1 */] }
  ],
  "metadata": {},
  "recommendedWeight": 7
}
```

Regras de validação implementadas:

| Campo | Regra |
| --- | --- |
| `version` | obrigatoriamente `1` |
| `features` | lista não vazia de strings; define a ordem das entradas |
| `mean` / `std` | arrays de números finitos com o mesmo tamanho de `features`; `std = 0` é trocado por `1` |
| `layers` | pelo menos 1 camada; cada linha de `weights` e cada `bias` precisam ser números finitos |
| `hiddenActivation` | `"relu"` se declarado; qualquer outro valor cai em `"tanh"` |
| `outputActivation` | sempre `"sigmoid"` na execução |
| `metadata` | opcional, objeto |
| `recommendedWeight` | opcional, número finito |

Caminhos:

- default do código: `join(home, "models/attention-nn.json")` (expande `~`);
- live informado: `~/.memd/models/attention-nn.json`;
- backup: `~/.memd/models/attention-nn-v1.json`.

O carregamento usa cache por `(path, mtimeMs, size)` e retorna `undefined` silenciosamente em qualquer falha (arquivo ausente, JSON inválido, contrato inválido ou erro de leitura).

### 2.2 Features e normalização

As 10 features são exatamente os fatores observáveis do AFM (normalizados em `[0,1]` pelo código de atenção):

| Feature | Peso default (`attention.weights`) | Origem resumida no AFM |
| --- | --- | --- |
| `importance` | `1.0` | criticidade textual/status (`fazendo`) |
| `urgency` | `0.8` | criticidade textual e status `bloqueada` |
| `impact` | `0.7` | desbloqueio e existência de arquivos |
| `unblock` | `0.8` | dependentes no plano / 3 |
| `effort` | `-0.4` | arquivos e tipo do trabalho |
| `progress` | `0.6` | critérios `doneWhen` verificados (`verifyStepAcceptance`) ou `fazendo` |
| `confidence` | `0.6` | estratégia recomendada |
| `wait` | `0.5` | tempo de espera em horas / 24 |
| `switchCost` | `-0.7` | custo de troca quando há foco ativo diferente |
| `learning` | `0.4` | complemento de confiança e presença de `doneWhen` |

Cada entrada é padronizada com `(raw - mean[i]) / std[i]`; valor ausente ou não finito em `factors` vira `0` antes da padronização.

### 2.3 MLP 10→24→1 e saída

- O modelo implantado usa uma MLP leve **10 → 24 → 1** (camada oculta com ativação `relu` ou `tanh`, camada de saída `sigmoid`). O código é genérico para `layers[]`, mas o formato/treino atuais usam essa topologia.
- Na saída, o somatório é limitado a `[-40, 40]` antes da sigmoide para estabilidade; o resultado é limitado a `[0,1]` e arredondado em 6 casas.
- `neuralAttention(fatores)` retorna um número em `[0,1]`.
- Se o modelo estiver ausente/inválido ou houver exceção, o fallback é silencioso: `factors.neural = 0`. Se `enabled: false`, o cálculo nem é executado.
- O fator neural só é calculado quando `attention.neural.enabled` é verdadeiro **e** (`weights.neural != 0` **ou** `shadow != false`). Em shadow, mesmo com peso `0`, ele pode ser calculado para auditoria.

## 3. Fórmula de decisão e fronteiras do determinístico

Cálculo em `candidateScore` (`memd/src/core/attention.ts`):

```text
score = round((
  importance*w_importance + urgency*w_urgency + impact*w_impact +
  unblock*w_unblock + effort*w_effort + progress*w_progress +
  confidence*w_confidence + wait*w_wait + switchCost*w_switchCost +
  learning*w_learning + neural * effectiveNeuralWeight
) * 100, 2)
```

| Situação | `effectiveNeuralWeight` | Efeito |
| --- | --- | --- |
| `shadow: true` (padrão/live) | `0` | `factors.neural` é auditado, mas o score não muda |
| `shadow: false` | `attention.weights.neural` | Fator neural entra no score (ex.: peso `7` → até 700 pontos de contribuição máxima) |
| `enabled: false` ou modelo inválido | `weights.neural` (mas `neural = 0`) | Sem contribuição; fallback silencioso |

O fator neural é **um** entre os 11 termos (10 fatores AFM + neural). O que permanece **fora** do controle da rede:

| Elemento determinístico | Papel |
| --- | --- |
| Histerese (`attention.hysteresis`, padrão 12) | impede troca de foco sem vantagem suficiente; a rede pode alterar o score de entrada das comparações, mas não a regra/margem |
| Custo de troca (`switchCost` e peso) | penaliza alternância |
| Checkpoint obrigatório | `select` com troca e `suspend` sem checkpoint retornam `checkpoint_obrigatorio` |
| Limites de tentativas (`plan_step_attempts`/`plan_runs`) | não são alterados por foco/atenção |
| `doneWhen` / progresso verificado | progresso só existe por evidência (`verifyStepAcceptance`), nunca por auto-declaração |
| Permissões e identidade canônica | AFM só prioriza; nunca autoriza |
| Orçamento de exploração (`attention.explorationBudget`) | contador determinístico limitado |
| FSM e guardas (`docs/ATENCAO-FSM.md`) | estados/erros/transições não dependem da rede |

O fator neural **nunca** decide estado, transição, checkpoint, permissão ou configuração. Na ativação, ele só desloca scores; a FSM aplica as mesmas guardas sobre esses scores.

## 4. RL por projeto (adaptador residual linear online)

Arquivo: `memd/src/core/attention-rl.ts`; estado em `attention_rl_state` (chave primária `project_id`).

- **Política residual linear**, inicializada em zero: `prediçãoRL = clamp(bias + Σ w_i * fator_i, -maxAdjustment, maxAdjustment)`.
- **Isolamento por projeto**: cada `project_id` tem seu próprio registro (`weights_json`, `bias`, `baseline`, `updates`, `updated_at`); nunca altera o modelo global nem outro projeto.
- **Fator neural efetivo**: `neural = clamp(neuralGlobal + prediçãoRL, 0, 1)` em `candidateScore` quando `attention.neural.rl.enabled` é verdadeiro (mesmo em shadow, o valor composto aparece em `factors.neural`, mas o score só muda se `shadow: false`).
- **Atualização** (`updateAttentionRL`) somente em `reassessAttention`, quando `rl.enabled` e há foco ativo:
  - `progressDelta >= 0.05` (progresso verificado por evidência) → `reward = min(1, progressDelta)`;
  - decisão `reconsider` (sem progresso suficiente ou alternativa acima da histerese/crítica) → `reward = -0.05`;
  - caso contrário, `reward = 0` e **não há update**.
- **Recompensa limitada** a `[-1, 1]`; **advantage** = `reward - baseline`; **baseline EMA** com taxa `0.1`.
- **Gradiente**: para cada feature, `feature = fator - 0.5`; `w_i = clamp(w_i * 0.999 + learningRate * advantage * feature, ±maxAbsWeight)`. O viés segue `bias = clamp(bias + learningRate * advantage * 0.1, ±maxAdjustment)`.
- **Defaults do código**: `enabled: false`, `learningRate: 0.05`, `maxAbsWeight: 0.5`, `maxAdjustment: 0.25`.
- **Estado live**: `rl.enabled = false`; portanto não há predição nem atualização.

Riscos e por que está congelado:

- recompensa esparsa/ruidosa e parcialmente derivada da própria política (viés de seleção);
- poucas amostras por projeto podem gerar **drift** de pesos/baseline;
- recompensa de `reconsider` é um sinal fraco e heurístico (`-0.05`);
- modelo global também congelado por projeto — não há sincronização entre projetos;
- a evidência real de ganho é insuficiente e o protocolo P2-06 trata o RL como grupo **E**, apenas depois do grupo **D** (rede global) e com estado isolado por execução; por isso está desligado por padrão e no live. Rollback é imediato por config (`rl.enabled: false`).

## 5. Como isso guia o prompt dinâmico (pipeline exato)

Fluxo:

```text
inject()
  ├─ bloco estável (memória estável à parte; hash congelado)
  └─ buildDynamicBlock()
        ├─ orçamento: min(injection.dynamicTokens, rag.maxContextTokens) quando RAG ligado
        ├─ reserva o bloco essencial do plano ativo (P1-05 / renderPlanInjection)
        ├─ seções opcionais, incluindo "Atenção e foco"
        │     ├─ attention_states (project_id, session_id, agent)
        │     ├─ attention_signals pendentes (até 5 lidas; até 3 injetadas)
        │     └─ listAttentionCandidates(...) top 3: [score] título (motivo)
        ├─ bloco essencial do plano ativo é anexado inteiro
        └─ mapa, resultados RAG, checklists, episódica, temporal, código, doc, grafo, etc.
```

Detalhes fiéis ao código (`memd/src/core/inject.ts`, `memd/src/core/attention.ts`, `memd/src/core/plans.ts`):

1. **Orçamento sem corte cego**: `capTokens = min(injection.dynamicTokens, rag.maxContextTokens || injection.dynamicTokens)` quando `rag.enabled !== false`; caso contrário usa `injection.dynamicTokens`. `maxChars = capTokens * 4`.
2. **Plano ativo preservado sob orçamento (P1-05)**: `renderActivePlanSection` usa `renderPlanInjection` com `desiredPlanChars = max(200, (injection.planTokens ?? 180) * 4)` e reserva esse custo antes das seções opcionais (`ceiling = maxChars - planCost`). O plano preserva título/status, objetivo, etapa atual, aceite, critérios/`doneWhen`, checkpoint e próxima etapa; ponteiros e mapa do plano são opcionais e cortados primeiro. Se nem os essenciais couberem, os valores mais longos são encurtados com `…`.
3. **Seção `Atenção e foco`**: só é montada se `config.attention.enabled !== false` e existir estado de atenção relevante (`active_work_id` preenchido ou `state != "OBSERVE"`) **ou** houver sinais pendentes para a sessão/agente.
   - linha de estado: `estado=... · foco=step:plan:step|task:id|(nenhum) · progresso=NN% · exploração=N · sem-progresso=N`;
   - top 3 candidatos: `- [score] título (motivo)`;
   - até 3 sinais pendentes: `- sinal [severidade] kind: mensagem`;
   - cada linha só entra se couber no orçamento restante; se a primeira linha não couber, a seção inteira é omitida (sem corte cego no meio da frase).
4. **`listAttentionCandidates`** (base determinística):
   - pega o plano ativo mais recente (`plans.status = 'ativo'`, `ORDER BY updated_at DESC LIMIT 1`);
   - inclui `plan_steps` com status diferente de `concluida` e `suspensa` (ordem `position, created_at`);
   - inclui tarefas abertas (`tasks.state = 'aberta'`, até 50) por padrão;
   - calcula fatores e score determinísticos; em seguida aplica o fator neural (se habilitado) e o RL (se habilitado);
   - ordena por `score` desc com desempate por `workID.localeCompare`; devolve janela `candidateWindow` (default 6, limitada a `[1, 20]`).
5. **O que o agente consome**: a seção injetada no prompt e/ou `memory_focus` (`state`, `candidates`, `snapshots`, `signals`, `calibration`) e as rotas `GET /v1/focus/candidates` etc. A **FSM** (`docs/ATENCAO-FSM.md`) decide transições (`OBSERVE/SELECT/FOCUS/REASSESS/SUSPEND/RESUME/EXPLORE`) com guardas; a rede nunca decide estado/permissão. Quando ativa, a rede só muda o ranking/score proposto — o agente/FSM ainda aplica histerese, checkpoint, orçamento etc.
6. **Exposição e telemetria**: o bloco dinâmico registra `noteIDs`/`checklistIDs`/`strategyIDs` apenas para itens efetivamente incluídos (`onInclude`), e `retrieval_usage` registra exposição separada do uso declarado (P1-05). A seção de atenção não adiciona IDs de notas; linhas cortadas por orçamento não são expostas nem auditadas como injetadas. `factors.neural` aparece no JSON de `/v1/focus/candidates` e em `attention_decisions.meta_json` das decisões de `select`/`switch`; as linhas compactas injetadas mostram apenas estado, títulos, scores e motivos.
7. **Ordem prática no prompt**: memória estável fica em bloco separado; o adendo dinâmico carrega a seção `Atenção e foco` (quando há estado/sinal) antes do bloco essencial do plano ativo; o foco ativo orienta o próximo passo e o Software Engineer pode registrar decisões/transições via `memory_focus` (ex.: `select`, `reassess`, `suspend`).

Exemplo **ilustrativo** de trecho injetado (valores fictícios, formato do código):

```markdown
## Atenção e foco
estado=FOCUS · foco=step:plan_abc:step_123 · progresso=50% · exploração=0 · sem-progresso=0
- [372.68] Implementar validação (desbloqueia 2 item(ns); crítico/urgente)
- [336.69] Cobrir testes (progresso verificado 50%)
- [336.1] Atualizar documentação (prioridade padrão)
- sinal [high] blocked_work: etapa ativa bloqueada
```

Em shadow, esses scores são os do AFM determinístico (o `neural` é apenas auditável no JSON). Com `shadow: false` e `weights.neural: 7`, o mesmo cálculo pode reordenar os três candidatos conforme o fator neural.

## 6. Fluxo de aprendizado e promoção (governança)

```text
dados sintéticos/verificados
        │  (geração explícita, com teto de custo; nunca automática)
        ▼
treino offline de candidato (não sobrescreve o modelo live)
        │
        ▼
avaliação no mesmo holdout (protocolo P2-06 A–E)
        │
        ▼
shadow (enabled:true, shadow:true) — observa/audita sem influenciar score
        │
        ▼
promoção somente se o ganho se repetir sem piorar critérios críticos
        │
        ▼
rollback por config: shadow:true ou enabled:false (e rl.enabled:false)
```

Regras implementadas/operacionais:

- **Geração de dados** (`bench/attention-data-gen.ts`) exige invocação explícita com `--budget-usd` e teto rígido; não há gasto automático de saldo/orçamento.
- **Treino offline** (`bench/attention-nn.ts`) gera candidato com padronização + Adam + L2 e calibra `recommendedWeight` na validação; não altera o modelo live.
- **Avaliação** segue `docs/PROTOCOLO-P2-06.md`: grupos A (vazio), B (continuidade), C (estratégias), D (rede global, `shadow:false`, `rl.enabled:false`), E (D + RL). O harness é dry-run por padrão; `--live` só com autorização e orçamento explícitos.
- **Critérios de avanço propostos (congelar antes do ensaio)**: não piorar aprovação total nem critérios críticos; ganho mínimo de +10 p.p. na aprovação, ou −20% em tokens totais médios, ou −20% em custo por tarefa aprovada; consistência dos deltas pareados (dispersão que cruza zero = inconclusivo); sem aumento material de conclusões incorretas; dentro do orçamento.
- **Promoção**: só após resultado consistente no P2-06 (validação real), nunca apenas por ganho sintético. Shadow é a etapa de observação antes de `shadow:false`.
- **Rollback** sempre por configuração: `shadow: true` volta a apenas auditar; `enabled: false` desliga o cálculo; `weights.neural: 0` zera a contribuição; `rl.enabled: false` desliga o adaptador local.

Limitações dos resultados já obtidos (devem ser registradas, não prometidas como ganho real) — discussão ampliada em [`docs/PAPER-DADOS-SINTETICOS-AGI.md`](PAPER-DADOS-SINTETICOS-AGI.md):

| Evidência | Resultado | Limitação |
| --- | --- | --- |
| Piloto sintético (28 projetos aceitos) | 53,3% → 56,7% de conclusão no holdout sintético, peso 1 | Simulador, poucas amostras |
| Dataset combinado (7.968 projetos; 90.000 exemplos; split 5.608/1.166/1.194) | AFM determinístico **48,2%** → AFM + fator neural (peso 7) **49,1%** de conclusão; utilidade 2,618 → 2,672; produtividade 72,1% → 72,7%; 75,2% do ganho do oráculo; 19/19 portões | Holdout **sintético**; Brier ~1,5e-5 indica que o modelo aprendeu o simulador, não necessariamente projetos reais |
| Tentativa de dados complexos (494 projetos, 14.808 tarefas, ~US$ 1,688) | Treinos `new-only` e `old+new` **não superaram** o modelo neural original no holdout de validação | Sem promoção; evidência de que mais dados sintéticos complexos não garantem melhora |
| Testes live exploratórios de continuidade | `cart`: sem ganho de qualidade (efeito teto); `ledger`: +0,67 de aceite com mais tokens/tempo | Amostra única, mistura continuidade + fator neural; portões de eficiência falharam; não prova causalidade da rede |

## 7. Configuração de referência e comandos úteis

Exemplo JSON de referência (campos reais do `memd/src/config.ts`):

```json
{
  "attention": {
    "enabled": true,
    "candidateWindow": 6,
    "hysteresis": 12,
    "explorationBudget": 3,
    "maxSuspendedPerAgent": 3,
    "reassessWithoutProgress": 2,
    "neural": {
      "enabled": true,
      "modelPath": "~/.memd/models/attention-nn.json",
      "shadow": true,
      "rl": {
        "enabled": false,
        "learningRate": 0.05,
        "maxAbsWeight": 0.5,
        "maxAdjustment": 0.25
      }
    },
    "weights": {
      "importance": 1.0,
      "urgency": 0.8,
      "impact": 0.7,
      "unblock": 0.8,
      "effort": -0.4,
      "progress": 0.6,
      "confidence": 0.6,
      "wait": 0.5,
      "switchCost": -0.7,
      "learning": 0.4,
      "neural": 7
    }
  }
}
```

| Campo | Default do código | Estado live informado | Significado |
| --- | --- | --- | --- |
| `attention.neural.enabled` | `false` | `true` | liga o carregamento/cálculo do modelo |
| `attention.neural.modelPath` | `~/.memd/models/attention-nn.json` | mesmo caminho | arquivo JSON do modelo (backup `attention-nn-v1.json`) |
| `attention.neural.shadow` | `true` | `true` | calcula/audita sem alterar score quando `true` |
| `attention.neural.rl.enabled` | `false` | `false` | ativa o adaptador residual por projeto |
| `attention.neural.rl.learningRate` | `0.05` | `0.05` | passo do gradiente RL |
| `attention.neural.rl.maxAbsWeight` | `0.5` | `0.5` | limite absoluto de cada peso linear |
| `attention.neural.rl.maxAdjustment` | `0.25` | `0.25` | limite da correção residual e do viés |
| `attention.weights.neural` | `0.0` | `7` | peso do fator neural no score (só age fora do shadow) |

Comandos de inspeção (nomes confirmados em `memd/src/http.ts`, `plugin/src/tools.ts` e `docs/ATENCAO.md`):

```bash
# leitura — ajuste base/porta e parâmetros conforme o ambiente
curl "$MEMD_URL/v1/focus/state?projectID=...&sessionID=...&agent=software-engineer"
curl "$MEMD_URL/v1/focus/candidates?projectID=...&sessionID=...&agent=software-engineer"
curl "$MEMD_URL/v1/focus/decisions?projectID=...&limit=50"
curl "$MEMD_URL/v1/focus/signals?projectID=...&status=pendente"
curl "$MEMD_URL/v1/focus/calibration?projectID=...&minSamples=2"
curl "$MEMD_URL/v1/focus/snapshots?projectID=...&status=suspenso"
```

Via tool `memory_focus`:

- leitura: `state`, `candidates`, `snapshots`, `signals`, `calibration`;
- escrita (Software Engineer; capability/role conforme o memd): `observe`, `select`, `reassess`, `suspend`, `resume`, `explore`, `scan`, `ack`;
- `scan` executa a varredura determinística de sinais periféricos (`POST /v1/focus/scan`); `ack` reconhece sinais (`POST /v1/focus/signals/ack`).

Rollback (edição manual de config do memd; não automatizado por endpoint):

```json
{
  "attention": {
    "neural": {
      "shadow": true,
      "rl": { "enabled": false }
    },
    "weights": { "neural": 0 }
  }
}
```

Para desligar totalmente, usar também `attention.neural.enabled: false`. O modelo em disco não é apagado por rollback de config; o backup `attention-nn-v1.json` permanece disponível para restauração manual autorizada.

Observação de auditoria: **não há rota HTTP dedicada** para ler `attention_rl_state`; a inspeção é pela tabela SQLite do memd ou por `getAttentionRLState` em código/testes. Não invente endpoints para isso.

## 8. Auditoria e observabilidade

| Fonte | Conteúdo | Uso |
| --- | --- | --- |
| `attention_decisions` | `from_state`, `to_state`, `from_work_id`, `to_work_id`, `action`, `reason`, `score`, `switch_cost`, `progress_delta`, `meta_json`, `created_at` | trilha da FSM; `meta_json` de `select`/`switch` guarda `factors` (inclui `neural`); `reassess` guarda `withoutProgress`, `scoreGap`, `switchSuggested` |
| `attention_rl_state` | `project_id`, `weights_json`, `bias`, `baseline`, `updates`, `updated_at` | auditoria do adaptador RL por projeto (sem rota dedicada) |
| Seção `Atenção e foco` | estado, foco ativo, progresso, exploração, sem-progresso, top 3 candidatos, até 3 sinais | prova do que foi exposto ao agente no turno; sujeita ao orçamento |
| `retrieval_usage` / `DynamicBlock` | `noteIDs`, `checklistIDs`, `strategyIDs` efetivamente incluídos (`onInclude`) | telemetria de exposição separada de uso demonstrado (P1-05); a seção de atenção em si não gera IDs de notas |
| `attention_signals` | `kind` (`stalled`, `blocked_work`, `critical_task`, `tool_errors`, `stale_snapshot`, `plan_blocked`), `severity`, `status`, `message` | sinais periféricos pendentes entram no prompt e no snapshot; dedup/resolução automática |
| `GET /v1/focus/candidates` | `score`, `reason`, `factors` (inclui `neural`) por candidato | conferir em shadow se `neural` está sendo calculado e se score permanece determinístico; fora do shadow comparar flips de ranking |
| `/v1/focus/calibration` / `memory_focus calibration` | métricas e sugestões | **consultiva**, sempre `applied: false`; nunca altera config automaticamente; sugere apenas `hysteresis`, `weights.switchCost`, `maxSuspendedPerAgent`, `explorationBudget` |
| metacognição | `signals.attention` (estados, decisões, sinais, `calibration`) | recomendações determinísticas (ex.: `revisar_sinais_atencao`, `troca_de_foco_excessiva`, `revisar_snapshot_stale`, `calibrar_atencao`) |

O que monitorar:

- **Qualidade/regressão de foco**: `attention_decisions` com muitas trocas/retomadas sem `progress_delta >= 0.05`, aumento de `switch_cost`, `reconsider` excessivo ou snapshots `stale`.
- **Peso excessivo do fator neural**: com `shadow:false` e peso 7, verificar se o `neural` domina diferenças pequenas de score; comparar top 3 antes/depois e acompanhar `progress_delta`.
- **Fallback involuntário**: `factors.neural = 0` em todos os candidatos com `enabled:true` indica modelo ausente/inválido — auditar caminho do arquivo e JSON, sem confundir com shadow.
- **Drift do RL** (quando ligado): `updates` alto com `baseline`/`weights_json` crescendo contra o sinal de progresso, ou correção saturando `maxAdjustment`; comparar projetos isolados.
- **Sinais periféricos**: `blocked_work`, `plan_blocked`, `critical_task`, `stalled`, `stale_snapshot` pendentes sem `ack`/resolução.
- **Calibração**: sugestões repetidas são pistas para revisão humana da config; `applied:false` confirma que nada foi alterado.

Quando fazer rollback: qualquer piora de aprovação/qualidade, thrashing de foco, conclusões incorretas, `stale` não revalidado, dominância suspeita do fator neural, drift do RL ou falha de carregamento inesperada. Ação mínima: `shadow: true` (volta a observar) ou `enabled: false` (desliga); para o adaptador, `rl.enabled: false`.

## 9. Limites e não-objetivos

- **Não é consciência nem intenção**: é um fator numérico em um score determinístico.
- **Não altera o modelo principal**: o MLP de atenção não modifica pesos do LLM nem a política de estratégias/notas.
- **Não substitui regra determinística**: histerese, custo de troca, checkpoint, `doneWhen`, tentativas, permissões, identidade canônica e orçamento de exploração continuam no AFM/FSM.
- **Não deve ser ativada por padrão**: defaults do código são `enabled:false`, `shadow:true`, `weights.neural:0`, RL desligado; o estado live é escolha de configuração e pode ser revertido.
- **Prompts dinâmicos são montados por orçamento**: a rede não decide o que cabe no prompt; a seção `Atenção e foco` é montada por `buildDynamicBlock` a partir do estado/sinais e truncada por orçamento, preservando o plano essencial.
- **Foco é priorização/continuidade, não permissão**: nenhuma saída neural concede capability, muda papel de agente ou autoriza ação.
- **Ganho não comprovado**: resultados sintéticos (inclusive os 19/19 portões e o Brier baixo) validam o pipeline, não a produção. Ativação plena exige validação real pelo P2-06 e monitoramento; o RL segue congelado até evidência própria.

## 10. Referências internas

Documentos:

- [`ATENCAO.md`](./ATENCAO.md) — visão geral do AFM, API, configuração, atenção periférica e calibração.
- [`ATENCAO-FSM.md`](./ATENCAO-FSM.md) — especificação formal da máquina de estados e política determinística.
- [`PROTOCOLO-P2-06.md`](./PROTOCOLO-P2-06.md) — grupos A–E, métricas, portões de avanço e orçamento.
- [`METACOGNICAO.md`](./METACOGNICAO.md) — sinais agregados e recomendações (inclui `signals.attention`).
- [`CONTINUIDADE.md`](./CONTINUIDADE.md) — testes live de continuidade (alguns com fator neural ativo em memd temporário).
- [`ADR.md`](./ADR.md) — ADRs 27 (fator neural), 29 (RL por projeto), 30+ (dados/tentativa complexa), P1-05 (orçamento/exposição).

Código:

- `memd/src/core/attention.ts` — `candidateScore`, `listAttentionCandidates`, FSM, sinais periféricos, calibração.
- `memd/src/core/attention-neural.ts` — contrato v1, validação, cache, `loadAttentionNeuralModel`, `predictNeuralAttention`.
- `memd/src/core/attention-rl.ts` — `predictAttentionRL`, `updateAttentionRL`, `getAttentionRLState`.
- `memd/src/core/inject.ts` — `buildDynamicBlock`, orçamento, seção `Atenção e foco`.
- `memd/src/core/plans.ts` — `renderPlanInjection` (essenciais do plano).
- `memd/src/config.ts` — defaults de `attention.neural` e `attention.weights`.
- `memd/src/http.ts` — rotas `GET/POST /v1/focus/*`.
- `plugin/src/tools.ts` — tool `memory_focus`.

Testes e benchmarks:

- `memd/test/attention.test.ts` — candidatos/histerese/checkpoint/snapshot/exploração, injeção, atenção periférica, calibração sem alterar config, fator neural (peso/shadow/fallback) e RL por projeto (aprendizado, isolamento, limites e desligamento).
- `memd/test/attention-fsm.test.ts` — transições, guardas e invariantes da FSM.
- `memd/test/context-budget-exposure.test.ts` — orçamento de contexto, essenciais do plano e IDs/telemetria de exposição efetiva (P1-05).
- `bench/attention-data-gen.ts`, `bench/attention-nn.ts` — geração sintética com teto de custo e treino/avaliação offline.
- `bench/p2-06-opencode.ts` — harness do protocolo P2-06 (dry-run por padrão).
- `bench/attention.ts`, `bench/attention-calibration.ts`, `bench/continuity-opencode.ts` — benchmarks e testes live de continuidade.
