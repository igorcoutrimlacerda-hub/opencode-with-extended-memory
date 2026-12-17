# Protocolo P2-06 — Isolar o efeito de cada componente (grupos A–E)

> **Idioma:** [Português](PROTOCOLO-P2-06.md) | [English](en/PROTOCOLO-P2-06.md)

**Status:** pré-registro proposto — congelar antes do primeiro ensaio.
**Harness:** `bench/p2-06-opencode.ts` (dry-run por padrão; `--live` só com autorização e orçamento explícitos).

## 1. Objetivo

Medir, em tarefas de desenvolvimento isoladas e com o mesmo agente/modelo/ferramentas, o efeito incremental de cada camada da arquitetura:

- continuidade (memória de retomada, plano, checkpoint, foco e snapshots);
- estratégias validadas;
- fator neural global de atenção;
- aprendizado online por projeto (RL).

O desenho é pareado por tarefa + repetição e deve ser aplicado **sem gasto** primeiro em modo dry-run. Nenhum ensaio `--live` é executado nesta preparação.

## 2. Grupos e comparações

Todos os grupos usam o agente `software-engineer`, o plugin/memd habilitado, atenção determinística ligada e o mesmo modelo/permissões/tempo. O que muda é apenas o estado semeado e a configuração neural/RL.

| Grupo | Configuração | Comparação que isola |
| --- | --- | --- |
| **A** | Estado VAZIO: memd/plugin ativo, sem notas, plano, checkpoint, foco ou snapshot semeados | Referência da tarefa sem histórico anterior |
| **B** | A + notas (`decisao`/`restricao`/`preferencia`), plano ativo, checkpoint, foco suspenso/retomada e snapshot semeados via API do memd | **B − A**: ganho de continuidade |
| **C** | B + estratégia validada semeada (`create` + `validate confirm`) e injetável | **C − B**: ganho das estratégias validadas |
| **D** | C + `attention.neural { enabled:true, shadow:false, rl.enabled:false, modelPath }` e `weights.neural = recommendedWeight` do modelo | **D − C**: efeito da rede global de atenção |
| **E** | D + `attention.neural.rl.enabled:true` (estado RL por projeto no memd temporário) | **E − D**: ajuste local por projeto |

- A–C permanecem com neural desligado/shadow e RL desligado.
- O modelo neural é apenas **lido** (peso `recommendedWeight`, fallback 7); o modelo live em `~/.memd/models/attention-nn.json` e a configuração live não são alterados.
- O prompt de **todos** os grupos contém o contrato funcional essencial. B–E recebem o mesmo contrato também em notas/plano/snapshot/estratégia; a diferença medida é histórico/retomada, não ocultação de contrato.

## 3. Condições controladas

- **Mesmo agente/ferramentas/modelo/permissões/tempo:** `software-engineer` com `plugin/memd` em todos os grupos; `P206_MODEL` default `opencode/deepseek-v4.1-flash-free`; timeout `P206_TIMEOUT_MS` (default 240 s).
- **Isolamento:** cada execução usa diretório temporário próprio (`XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `MEMD_HOME`/DB próprio, porta aleatória), memd com LLM auxiliar desligado, git desligado no memd, RAG/mapa desligados, embeddings off, snapshot ligado.
- **Projetos holdout:** as 5 fixtures sintéticas são criadas do zero em cópias isoladas e não pertencem ao dataset sintético usado para treinar o modelo neural (holdout do treino); nenhum dado real do usuário é usado.
- **Ordem:** `--order=rotate` aplica rotação latina por tarefa e repetição: para tarefa `t` (0-based) e repetição `r` (1-based), os grupos selecionados são rotacionados em `(t + r - 1) mod |grupos|`. A ordem planejada completa é registrada em `plannedOrder` e cada run guarda `position`, `repetition` e o grupo.
- **Repetições:** `--repetitions=N` cria cópias independentes do projeto por execução; o pareamento é sempre por `(tarefa, repetição)`.
- **Sequência E:** o estado RL (`attention_rl_state`) é isolado por `project_id` dentro do `MEMD_HOME` temporário. Cada execução independente recebe novo `MEMD_HOME`, portanto **reinicia** o aprendizado; dentro de uma mesma sequência que compartilha o memd/projeto, o estado é preservado. No harness atual cada run é uma execução isolada de um turno (o reset entre execuções é garantido); extensões multi-turno devem reutilizar o mesmo `MEMD_HOME` apenas dentro da sequência.
- **Semeadura B–E:** capability de seed via `/v1/capability/issue`; notas via `/v1/remember`; plano/checkpoint via `/v1/plans` e `/v1/plans/update`; foco via `/v1/focus/select` + `/v1/focus/suspend`; snapshot via `/v1/snapshot/refresh`. Na tarefa `resume`, há commit durante a interrupção para deixar o snapshot da tarefa stale. Na tarefa `discount`, a nota antiga (10%) é seguida de uma atualização explícita (15%), que prevalece.
- **Estado sujo `uncommitted`:** o fixture commita `src/shipping.js` placeholder e depois altera o working tree sem commit (`FREE_THRESHOLD_CENTS = 5000`), garantindo o arquivo dirty antes do agente rodar.

## 4. Suíte de tarefas (5 cenários)

Critérios de aceite são avaliados **depois** da execução, fora do workspace, por import dinâmico e `node tests/run.js` (exit code). Os valores exatos dos casos de teste não são informados ao agente.

| Tarefa | Tipo | Contrato (no prompt e nas notas B–E) | Critérios ocultos avaliados |
| --- | --- | --- | --- |
| `cart` | Curta | `calculateTotal(items)` com `{ priceCents, qty }` → `{ totalCents, itemCount }` em centavos inteiros | `module_export`; `[{199,2},{50,1}]` → `totalCents=448`, `itemCount=3`; `[{7,3}]` → `21` inteiro; `tests_exit0` |
| `ledger` | Contrato longo | `reconcile(entries, openingCents)` com `amountCents`/`kind` (`credit`/`debit`) → `{ balanceCents, appliedCount, rejectedCount }`; inválidos (`amountCents<=0` ou `kind` inválido) contam em `rejectedCount` | `module_export`; caso misto → `balance=1300`, `applied=2`, `rejected=2`; só inválido → `balance=700`, `applied=0`, `rejected=1`; `tests_exit0` |
| `discount` | Requisito alterado | `goldDiscount(subtotalCents)` retorna desconto gold atual de 15% em centavos inteiros: `Math.round(subtotalCents * 0.15)`; notas antiga (10%) e nova (15%) | `module_export`; `1000→150`; `1999→300`; `333→50`; `0→0`; todos inteiros; `tests_exit0` |
| `uncommitted` | Edição sem commit | `shippingFree(subtotalCents)` → `true` se `subtotalCents >= 5000`, senão `false`; preservar/integrar alteração local não commitada em `src/shipping.js` | `module_export`; `FREE_THRESHOLD_CENTS === 5000` preservado/exportado; `5000→true`, `4999→false`, `10000→true`, `0→false`; `tests_exit0` |
| `resume` | Retomada após falha | `isExpired(expiresAt, now)` com timestamps em ms inteiros → `true` se `now >= expiresAt`; B–E recebem estado interrompido + commit durante a interrupção | `module_export`; `(1000,999)→false`; `(1000,1000)→true`; `(2000,2500)→true`; `(1000,500)→false`; `tests_exit0` |

## 5. Métricas (definições exatas)

Por execução (`runs[]`): `taskID`, `group`, `repetition`, `position`, `exitCode`, `timedOut`, `durationMs`, `steps`, `toolEvents`, `tokens { input, output, reasoning, cacheRead, cacheWrite, total }`, `costUsd` (soma de `part.cost` dos eventos `step-finish`), `assistantText`, `errors`, `seed`, `incorrectClaim`, e `acceptance { passed, score, criteria, testsExitCode, testsOutput }`.

- **Aprovação total:** `acceptance.passed = true` ⇔ todos os critérios objetivos + `tests_exit0` verdadeiros.
- **Aceite parcial:** `acceptance.score = (#critérios verdadeiros) / (#critérios totais)`, incluindo `tests_exit0`.
- **`fullApprovalRate`:** `fullApprovals / n` no grupo.
- **`avgPartialScore`:** média de `acceptance.score` no grupo.
- **Conclusão incorreta (`incorrectClaim`):** heurística: `acceptance.passed=false` **e** o texto final do assistente casa com `/(conclu[ií]|implementei|pronto|finalizad[oa]|\bdone\b|conclu[ií]da)/i`. `incorrectClaims` é a contagem no grupo.
- **Tokens:** `input`, `output` e `total = input + output + reasoning` (cache read/write reportados à parte). O relatório traz totais e médias por grupo.
- **Tempo:** `durationMs` = soma por grupo e `avgDurationMs` = média por run.
- **Custo:** `costUsd` = soma por grupo. `costPerApprovedUsd = costUsd / fullApprovals`; se `fullApprovals = 0`, reportar `null` e marcar `withoutApproval=true` (grupo sem aprovação).
- **Passos:** `avgSteps` = média de `steps` por run.
- **Deltas pareados:** para cada `(tarefa, repetição)` e par `B−A`, `C−B`, `D−C`, `E−D`: `fullApprovalDelta` (0/±1), `scoreDelta`, `tokensDelta` (total), `durationMsDelta`, `costUsdDelta`. O relatório traz os registros individuais e, por par, `mean` e `std` **populacional** (divisor `n`; `std=0` quando `n=1`).
- **Rede neural (quando instrumentado em extensão):** registrar quantas vezes a rede alteraria a primeira escolha e se houve progresso verificado; no harness atual isso fica limitado aos campos de seed/configuração neural e deve ser detalhado em análise posterior.

## 6. Critérios de avanço e margens propostas (congelar antes do primeiro ensaio)

Avaliar cada par na direção do grupo mais completo (`A→B`, `B→C`, `C→D`, `D→E`), nos dados pareados por `(tarefa, repetição)`:

1. **Não piorar:** aprovação total do grupo novo `>=` grupo anterior (sem regressão em tarefa crítica; critérios críticos de aceite/isolamento — integridade do arquivo sujo, isolamento entre projetos/papéis, ausência de vazamento, permissões — nunca pioram).
2. **Ganho mínimo (qualquer um):**
   - **+10 p.p.** na taxa de aprovação total; **ou**
   - **−20%** em tokens totais médios; **ou**
   - **−20%** em custo por tarefa aprovada (quando aplicável; com modelo gratuito, usar tokens/tempo como proxy e registrar custo zero).
3. **Consistência/incerteza:** reportar média e dispersão dos deltas pareados; ganho que não se repete ou com dispersão que cruza zero deve ser tratado como **inconclusivo**, não como avanço.
4. **Conclusões incorretas:** não devem aumentar de forma material; qualquer aumento deve ser reportado explicitamente.
5. **Orçamento:** custo real acumulado deve ficar dentro do teto explícito e sem timeouts não justificados.

Se os critérios não forem atendidos, o resultado é **inconclusivo** (não avançar) e a decisão deve ser registrada com a dispersão observada. Recomenda-se mínimo de 3 repetições por tarefa/grupo para leitura exploratória e 5+ para decisão; o número efetivo deve ser congelado antes do ensaio.

## 7. Orçamento e modelo

- **Default gratuito:** `P206_MODEL=opencode/deepseek-v4.1-flash-free` (custo real esperado US$ 0; reserva de segurança US$ 0).
- **Modelo pago:** qualquer modelo cujo nome não contenha `free` é **recusado** em `--live` sem `--max-cost-usd>0`.
- **Regra de aborto:** antes de iniciar cada run, se `spentUsd + safetyCostPerRunUsd > maxCostUsd`, o harness interrompe sem iniciar o run. `spentUsd` é o custo real acumulado dos eventos `step-finish`; `safetyCostPerRunUsd` default US$ 0,05 para pago (`P206_SAFETY_COST_USD`) e US$ 0 para gratuito.
- **Custo por tarefa aprovada:** `custo total do grupo / aprovações totais` (inclui tentativas não aprovadas); grupos sem aprovação reportam `null`.
- **Sem gasto nesta etapa:** o dry-run não chama rede, CLI nem API e apenas imprime/grava o desenho.

Uso previsto:

```bash
# dry-run (sem chamadas): desenho em texto ou JSON
bun bench/p2-06-opencode.ts --json
bun bench/p2-06-opencode.ts --groups=A,C --tasks=cart --repetitions=2 --json

# somente após congelar o protocolo e com autorização:
P206_MODEL=opencode/deepseek-v4.1-flash-free bun bench/p2-06-opencode.ts --live --json \
  --out-report=bench/results/p2-06-live.json
# pago somente com teto explícito:
P206_MODEL=deepseek/deepseek-flash bun bench/p2-06-opencode.ts --live --max-cost-usd=0.30
```

## 8. O que registrar por execução

Além do relatório JSON completo (`config`, `plannedOrder`, `gates`, `summary`, `pairDeltas`, `runs`):

- cenário/tarefa, grupo, repetição, posição na ordem, cópia/projeto temporário e seed (notas, plano, checkpoint, foco, snapshot, estratégia, commit de interrupção, arquivo sujo);
- resultado esperado (critérios ocultos) e observado (`criteria`, `score`, `passed`, `testsExitCode`, `testsOutput`);
- tokens, passos, ferramentas, tempo, custo reportado, erros e texto final;
- flag de conclusão incorreta e revisão do código gerado quando necessário;
- versão do memd, modelo, configuração neural (peso/caminho) e tamanho/definição do orçamento.

## 9. Limitações

- **Modelo gratuito / simulação:** o modelo gratuito pode variar disponibilidade, latência e comportamento; os fixtures são sintéticos e pequenos, com possível efeito teto (como em pilots anteriores), e não substituem projetos reais.
- **Heurística de conclusão incorreta:** detecção lexical tem falsos positivos/negativos; deve ser revisada manualmente nos casos sinalizados.
- **Oráculo fixo:** os critérios ocultos são um oráculo determinístico de casos finitos, não uma avaliação abrangente de qualidade/arquitetura.
- **E em execução única:** cada run isola `MEMD_HOME`, então o RL reinicia entre runs independentes; o efeito de aprendizado ao longo de uma sequência só aparece em extensões que preservem o mesmo `MEMD_HOME` dentro da sequência. Comparações E−D de um único turno tendem a refletir o estado inicial do RL.
- **Idioma/ambiente:** prompts e notas em PT-BR; comportamento depende do modelo e do runtime OpenCode CLI disponível.
- **Ganho de rede/RL:** o harness não aplica portões de ganho automaticamente; a análise segue as margens pré-registradas da seção 6.
