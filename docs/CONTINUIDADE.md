# Continuidade multi-sessão

> **Idioma:** [Português](CONTINUIDADE.md) | [English](en/CONTINUIDADE.md)

Experimento determinístico em `bench/continuity.ts` para validar retomada após interrupção de sessão.

## Cenário
1. Sessão 1 registra a decisão/contrato de `calculateTotal` (`priceCents/qty → totalCents/itemCount`), cria plano/checkpoint, suspende o trabalho com Task Snapshot e é encerrada.
2. Um commit altera o projeto durante a interrupção, deixando o Task Snapshot stale.
3. Sessão 2 nova retoma o trabalho em dois braços:
   - **sem continuidade**: projeto sem memória/plano/snapshot;
   - **com continuidade**: injeção estável + Project Snapshot + retomada via Task Snapshot com detecção de stale.

## Métricas e resultado
- Com continuidade: contrato recuperado, checkpoint recuperado, próxima ação recuperada, snapshot injetado, retomada ok, stale detectado, aceite **100%** nos critérios ocultos, **619 tokens** de contexto.
- Sem continuidade: contrato/checkpoint/próxima ação ausentes, aceite **40%** (apenas critérios genéricos/visíveis), **207 tokens**.
- Delta de aceite: **+0,6**.
- **PASSOU** em 11/11 portões.

## Limitações
É uma simulação determinística do protocolo de retomada e da disponibilidade de contexto (o “agente” implementa a partir do contrato recuperado). O teste live em sessões reais do OpenCode está documentado nas seções seguintes; os resultados são promissores em eficiência e mistos em qualidade, com efeito teto em tarefas simples.


## Piloto live com OpenCode (`bench/continuity-opencode.ts --live`)

Duas execuções reais em sessões novas do OpenCode (`deepseek/deepseek-flash`), com teto de US$ 0,30:

- **sem continuidade** (`build`, sem memd): aceite **1,0**, 21 passos, 68.401 tokens, US$ 0,015552, 42,1 s;
- **com continuidade** (`software-engineer` + memd com nota de contrato, plano/checkpoint, Task Snapshot stale e snapshot): aceite **1,0**, 15 passos, 26.894 tokens, US$ 0,006431, 33,9 s;
- deltas: **−41.507 tokens (−60,7%)**, **−6 passos**, **−US$ 0,009121**, **−8,2 s**;
- **PASSOU 11/11 portões** (aceite não pior, redução de tokens/passos/custo/tempo, seed/snapshot prontos, custo dentro do teto).

Limitação importante: o aceite ficou saturado em 1,0 nos dois braços — o modelo convencional também resolveu o contrato desta tarefa específica. Portanto este piloto comprova **ganho de eficiência/retomada** no cenário modelado, não ganho de qualidade; são necessárias tarefas mais longas/ambíguas e múltiplas repetições para demonstrar diferença de aceite e aprendizado. Custo da execução gravada: US$ 0,021983 (total do piloto incluindo uma execução exploratória: ~US$ 0,042, dentro do teto de US$ 0,30).


## Suíte ampliada determinística (`bench/continuity-suite.ts`)

3 cenários × 2 repetições × 2 braços, com contratos ocultos mais longos, mudança de requisito durante a pausa e snapshot stale:

- `cart`: `priceCents/qty -> totalCents/itemCount` — com **1,0** / sem **0,4**;
- `ledger`: `reconcile(entries, openingCents) -> balanceCents/appliedCount/rejectedCount` com rejeição de entradas inválidas — com **1,0** / sem **0,33**;
- `discount_change`: requisito muda durante a interrupção (10% → 15% gold / 5% silver, arredondando para baixo) — com **1,0** / sem **0,38**;
- delta médio de aceite **+0,63**; contrato, snapshot e stale recuperados em todos; contexto máximo **650 tokens**; repetições consistentes; **PASSOU 10/10 portões**.

## Teste live com fator neural ativo no memd temporário

`CONT_NEURAL=on bench/continuity-opencode.ts --live --mode=with_continuity`:
- aceite 1,0, 14 passos, 29.217 tokens, US$ 0,007323, 34,6 s (execução única);
- referência anterior sem fator neural no mesmo braço: aceite 1,0, 15 passos, 26.894 tokens, US$ 0,006431, 33,9 s;
- integração/fallback do modelo validados no fluxo real; nesta tarefa simples não houve ganho de qualidade (efeito teto) e o custo/tokens ficaram levemente maiores nesta amostra. Custo dentro do teto; relatório em `bench/results/continuity-opencode-neural-on.json`.


## Comparação com modelo gratuito do OpenCode (sem Ollama)

`CONT_MODEL=opencode/deepseek-v4.1-flash-free CONT_NEURAL=on bench/continuity-opencode.ts --live` na tarefa `cart`:

- **sem continuidade:** aceite 1,0, 17 passos, 64.212 tokens, US$ 0, 97,6 s;
- **com continuidade:** aceite 1,0, 10 passos, 30.067 tokens, US$ 0, 80,5 s;
- deltas: **−34.145 tokens (−53,2%)**, **−7 passos**, **−17.113 ms**; custo zero nos dois braços (o portão de redução de custo não se aplica; 10/11 portões).
- Relatório: `bench/results/continuity-opencode-free-cart.json`.
- Comparado ao deepseek pago com continuidade (26.894 tokens, US$ 0,006431, 33,9 s), o gratuito tem tokens próximos e custo zero, mas é mais lento em tempo de parede; contra o pago sem continuidade (68.401 tokens), usa ~56% menos tokens. Efeito teto: ambos acertaram `cart`; ainda não há diferença de qualidade nesta tarefa.

## Live ledger com fator neural ativo

`CONT_TASK=ledger CONT_NEURAL=on bench/continuity-opencode.ts --live`:

- sem continuidade: aceite **0,33**, 9 passos, 15.916 tokens, US$ 0,004340, 21,3 s;
- com continuidade: aceite **1,0**, 12 passos, 26.403 tokens, US$ 0,006683, 38,8 s;
- ganho de qualidade **+0,67** no contrato mais longo, mas com mais tokens/tempo — os portões automáticos de redução de eficiência falharam porque foram desenhados para tarefas em que o baseline conclui; os portões de aceite/seed/snapshot passaram. Relatório: `bench/results/continuity-opencode-ledger-neural.json`.
- Observação: a suíte ampliada determinística (`bench/continuity-suite.ts`) cobre o mesmo cenário de forma controlada (10/10 portões) e é o teste de referência para qualidade; o live precisa de mais repetições e métricas de qualidade/eficiência separadas.
