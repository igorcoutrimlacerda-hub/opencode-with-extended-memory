# AFM — Especificação Formal da Máquina de Estados

> **Idioma:** [Português](ATENCAO-FSM.md) | [English](en/ATENCAO-FSM.md)

Especificação de referência da máquina de estados do Attention & Focus Manager
(`memd/src/core/attention.ts`). Descreve o comportamento **atual** do código:
transições, guardas, efeitos e erros, além da política de decisão que ocorre
fora da FSM.

## 1. Escopo e invariantes

- A FSM controla apenas **atenção/foco**; não altera permissões, identidade,
  `agent_roles`, capacidades nem configuração (`config`).
- Existe **uma máquina por `(project_id, session_id, agent)`** em
  `attention_states` (chave primária composta), criada sob demanda no estado
  inicial `OBSERVE`.
- Há no máximo **um foco ativo** (`active_work_id`) por chave; `suspend` o
  limpa (`NULL`) e `select`/`resume` o definem.
- O estado do foco é **separado** do estado da tarefa/etapa (`tasks`,
  `plan_steps`, `task_snapshots`). Trocas e suspensões não alteram
  `plan_step_attempts`, `plan_runs` nem contadores de tentativas.
- Toda transição efetivada é auditável em `attention_decisions`
  (`from_state`, `to_state`, `action`, `reason`, `score`, `switch_cost`,
  `progress_delta`, `meta_json`).
- Progresso só é verificado por evidência (`doneWhen` via
  `verifyStepAcceptance`); nunca por auto-declaração.
- Troca de foco e suspensão exigem **checkpoint** não vazio
  (`checkpoint_obrigatorio`) e geram **Task Snapshot** (`task_snapshots`) do
  trabalho anterior com status `suspenso`.

Estados declarados: `OBSERVE | SELECT | FOCUS | REASSESS | SUSPEND | RESUME |
EXPLORE`. `OBSERVE` é o inicial. No código atual, `SELECT` e `RESUME` não são
persistidos como estado corrente: são ações/etapas conceituais; `select`
persiste `FOCUS` e `resume` persiste `FOCUS`.

## 2. Tabela de transições

Legenda: "qualquer" = o código não restringe o estado corrente para essa ação.
Toda ação que efetiva transição atualiza `updated_at` e `last_decision_at` e
grava uma linha em `attention_decisions`.

| Estado atual | Ação | Estado destino | Guarda / condição | Efeitos | Erros |
|---|---|---|---|---|---|
| qualquer (inclusive `OBSERVE`) | `observe` | `OBSERVE` | nenhuma | grava `state=OBSERVE`; decision `action=observe` (`from_state` → `OBSERVE`); **não** limpa `active_work_id` nem contadores | — |
| qualquer | `select` | `FOCUS` | existem candidatos; `workID` (opcional) presente na janela; se há foco ativo e `chosen != active`, só troca se `force=true` **ou** `chosen.critical` **ou** `chosen.score >= active.score + hysteresis`; troca exige `checkpoint` não vazio | se troca: Task Snapshot do antigo `status=suspenso`, `pauseReason="troca de foco"`, atualiza `plans.checkpoint`; grava `state=FOCUS`, `active_work_id=chosen`, `active_progress=chosen.factors.progress`, `exploration_count=0`, `reassess_without_progress=0`, `quick_tasks_streak`; decision `select` (sem troca) ou `switch` (com troca); sinaliza `needsReassess` se `quick_tasks_streak >= quickTasksBeforeReassess` | `nenhum_candidato`; `trabalho_inexistente_ou_fora_da_janela`; `checkpoint_obrigatorio` |
| qualquer (inclui `SUSPEND`) | `reassess` | `FOCUS` ou `REASSESS` | somente em `FOCUS`; `active_work_id` não nulo | compara `active` e melhor alternativa entre candidatos; `progressDelta = active.factors.progress - active_progress`; incrementa `reassess_without_progress` se `progressDelta < 0.05` (zera em `>= 0.05`); `reconsider`+`REASSESS` se contador `>= reassessWithoutProgress` **ou** se alternativa supera o foco por `>= hysteresis` (`scoreGap >= hysteresis`) ou é crítica (`bestAlternative.critical`); caso contrário `continue`+`FOCUS`; atualiza `state`, `active_progress`, contador, `last_progress_at`; decision `continue` ou `reconsider` | `estado_invalido_para_reavaliar` (fora de `FOCUS`); `nenhum_trabalho_ativo` |
| qualquer | `suspend` | `SUSPEND` | `workID` informado ou `active_work_id` existente; `checkpoint` não vazio; snapshots `suspenso` de **outros** `workID` `< maxSuspendedPerAgent` | atualiza `plans.checkpoint` (se `plan_step`); upsert Task Snapshot `status=suspenso`; `state=SUSPEND`, `active_work_id=NULL`; decision `suspend` (`from_work_id`=work suspenso) | `nenhum_trabalho_ativo`; `checkpoint_obrigatorio`; `limite_tarefas_suspensas` |
| qualquer | `resume` | `FOCUS` | existe snapshot com `status=suspenso` (filtrado por `workID` se informado); não exige estado `SUSPEND` | marca snapshot como `retomado`; `state=FOCUS`, `active_work_id=snapshot.workID`, `active_progress` derivado de `progress.progressScore ?? 0`, `reassess_without_progress=0`; decision `resume`; `stale=true` se `snapshot.sourceCommit` e commit atual existem e diferem; senão `stale=false` | `nenhuma_tarefa_suspensa` |
| qualquer | `explore` | `EXPLORE` | `exploration_count < max(1, explorationBudget)` | `state=EXPLORE`, `exploration_count++`; decision `explore` (`meta` com contagem e budget); não altera `active_work_id` | `orcamento_exploracao_excedido` |

### Transições proibidas / erros

- `reassess` fora de `FOCUS` é proibido (`estado_invalido_para_reavaliar`).
- `select` com troca de foco sem checkpoint é proibido (`checkpoint_obrigatorio`).
- `suspend` sem checkpoint (`checkpoint_obrigatorio`) ou sem trabalho ativo
  (`nenhum_trabalho_ativo`) ou acima do limite de suspensas
  (`limite_tarefas_suspensas`) é rejeitado.
- `explore` acima do orçamento é rejeitado (`orcamento_exploracao_excedido`).
- `resume` sem snapshot suspenso é rejeitado (`nenhuma_tarefa_suspensa`).
- Em erros de guarda, `attention_states` não muda e nenhuma decision é gravada.
  Exceção de implementação: em `suspend`, o `plans.checkpoint` é atualizado
  antes da checagem de `maxSuspendedPerAgent`.

## 3. Política de decisão fora da FSM

### Elegibilidade e janela (`listAttentionCandidates`)
- Plano ativo mais recente (`plans.status = 'ativo'`, ordenado por
  `updated_at DESC`, limite 1) e suas etapas `plan_steps` com
  `status != 'concluida'` e `status != 'suspensa'`.
- Tarefas abertas (`tasks.state = 'aberta'`, até 50) quando
  `includeTasks !== false`.
- Ordenação por `score` decrescente; desempate determinístico por
  `workID.localeCompare` (ordem lexicográfica).
- Janela: `candidateWindow` limitado a `[1, 20]`, padrão 6.

### Score determinístico
Fatores normalizados em `[0,1]`: `importance`, `urgency`, `impact`, `unblock`,
`effort`, `progress`, `confidence`, `wait`, `switchCost`, `learning`.
`score = round((Σ w_i * fator_i) * 100, 2)` com pesos `attention.weights`
(padrões: importance 1.0, urgency 0.8, impact 0.7, unblock 0.8, effort −0.4,
progress 0.6, confidence 0.6, wait 0.5, switchCost −0.7, learning 0.4,
neural 0.0).
- `progress` de etapa: `doneWhen > 0` → critérios aprovados por
  `verifyStepAcceptance` / total; sem `doneWhen` → 0.2 se `status=fazendo`,
  senão 0; tarefas comuns → 0.
- `critical` = texto crítico/urgente/bloqueia/perda de dados/arquivos em
  título/descrição **ou** `status === "bloqueada"`.

### Histerese, override e exploração
- Histerese (`attention.hysteresis`, padrão 12): com foco ativo, um candidato
  diferente só assume se `score >= active.score + hysteresis`, ou
  `force: true`, ou for crítico. `force` e crítico ignoram a histerese, mas a
  troca continua exigindo checkpoint.
- Exploração limitada por `attention.explorationBudget` (padrão 3, mínimo 1);
  `select` zera `exploration_count`.
- Limite de suspensas por agente: `attention.maxSuspendedPerAgent` (padrão 3).
- Reavaliação por estagnação: `attention.reassessWithoutProgress` (padrão 2).
- Tarefas rápidas consecutivas: `attention.quickTasksBeforeReassess` (padrão 2)
  apenas sinaliza `needsReassess`; não muda a transição.

### Fator neural (opcional)
- O fator neural (`factors.neural`) só entra no score quando
  `attention.neural.shadow === false` e `weights.neural != 0`
  (`effectiveNeuralWeight`). Em shadow mode (padrão) é calculado e auditado,
  mas o score/ordem não mudam.
- Modelo ausente/inválido → fallback silencioso `neural = 0`.
- RL residual por projeto (`attention.neural.rl.enabled`) soma predição
  limitada ao fator neural e atualiza em `reassess`.
- O fator neural **nunca** altera transições, guardas, checkpoints,
  permissões, identidade ou configuração.

## 4. Eventos e auditoria

Cada transição efetivada grava em `attention_decisions`:
`from_state`, `to_state`, `action`, `reason`, `from_work_id`, `to_work_id`,
`score`, `switch_cost`, `progress_delta`, `meta_json`, `created_at`.
Ações possíveis da FSM: `observe`, `select`, `switch`, `continue`,
`reconsider`, `suspend`, `resume`, `explore`.

Códigos de erro padronizados retornados com `{ ok: false, error }`:
`nenhum_candidato`, `trabalho_inexistente_ou_fora_da_janela`,
`checkpoint_obrigatorio`, `nenhum_trabalho_ativo`, `limite_tarefas_suspensas`,
`estado_invalido_para_reavaliar`, `nenhuma_tarefa_suspensa`,
`orcamento_exploracao_excedido`.

## 5. Limites e observações

- `observe` pode ser aplicado de qualquer estado e não limpa `active_work_id`.
- `select` é permitido a partir de `SUSPEND`; como `suspend` limpa
  `active_work_id`, não há troca/snapshot nesse caso. Selecionar um trabalho
  suspenso deve passar por `resume` (política, sem bloqueio no código).
- `reassess` exige estado `FOCUS`; em `REASSESS`/`SUSPEND`/`OBSERVE`/`EXPLORE`
  retorna `estado_invalido_para_reavaliar`.
- `resume` retorna `stale: true` quando o commit do projeto mudou desde a
  suspensão (comparação `snapshot.sourceCommit` vs commit atual).
- `explore` não exige foco ativo; apenas respeita o orçamento.
- `SELECT` e `RESUME` existem no tipo de estado, mas não são persistidos como
  estado corrente.
- `suspend` atualiza `plans.checkpoint` antes de checar o limite de suspensas;
  em falha por limite, o checkpoint do plano pode já ter sido gravado.

## 6. Testes

- Especificação de transições e invariantes coberta por
  `memd/test/attention-fsm.test.ts` (determinístico, sem LLM/rede): `observe`
  de qualquer estado, erros de `select`, troca/histerese/checkpoint/snapshot,
  `suspend` e limite, `reassess` (fora de FOCUS, estagnação, progresso
  verificado, alternativa acima da histerese), `resume` (`stale` e ausência de
  snapshot), orçamento de `explore` e invariantes de permissões/auditoria.
- Comportamento amplo do AFM (candidatos, injeção, sinais periféricos,
  calibração, fator neural e RL) em `memd/test/attention.test.ts`.
