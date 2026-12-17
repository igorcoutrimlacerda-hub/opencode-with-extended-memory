# OPENCODE WITH EXTENDED MEMORY — v0.3

**Idioma:** [Português](README.pt-BR.md) | [English](README.md)

**Go beyond the context window.** *Vá além da janela de contexto.*

*Memória Estendida para Agentes de Vibe Coding*

**O mesmo OpenCode, com memória estendida.** Este repositório não é um fork nem um cliente diferente do OpenCode: é o OpenCode que você já usa, acrescido do plugin `plugin/` e do serviço local `memd/` (SQLite + FTS5), que adicionam memória persistente entre sessões sem substituir o OpenCode. O plugin se registra em `~/.config/opencode` e o `memd` roda localmente em `127.0.0.1:7099`.

Implementação da arquitetura **Memória Estendida v0.3** para o OpenCode: um plugin fino (`plugin/`) e um serviço local de memória (`memd/`) em SQLite + FTS5, com injeção determinística, proveniência verificável, consolidação em segundo plano e benchmark com portões.

O sistema é **local, monousuário e sem dependência obrigatória de LLM**: o extrator determinístico mantém preferências, decisões, restrições e comandos vivos mesmo quando o modelo auxiliar está indisponível. Quando disponível, o modelo auxiliar configurado (serviço local do OpenCode ou API DeepSeek — a instalação local atual usa `deepseek-flash`) propõe notas, tarefas e lições, mas toda proposta passa pelo verificador determinístico (a evidência precisa existir literalmente no turno registrado).

> **Documentação completa:** [docs/SISTEMA.md](docs/SISTEMA.md) descreve em detalhe arquitetura, modelo de dados, ciclo do turno, extração, verificação, busca, injeção, consolidação, HTTP API, configuração e limitações. A arquitetura Multi-RAG (canais semantic/planning/procedural/episodic/temporal/code/document/graph, indexação incremental e orçamento) está em [docs/MULTIRAG.md](docs/MULTIRAG.md). Os agentes **Software Engineer**, **Planner** e **Builder** estão descritos em [docs/AGENTES.md](docs/AGENTES.md) e definidos em `agents/`; a arquitetura em camadas **canônica/adaptativa/dinâmica (CAAA)** está em [docs/CAAA.md](docs/CAAA.md); os controles de fronteira de escrita, sync validado e confidencialidade estão em [docs/SEGURANCA.md](docs/SEGURANCA.md); a máquina de estados/lease/verificação está em [docs/ORQUESTRACAO.md](docs/ORQUESTRACAO.md); o Project Snapshot Engine está em [docs/SNAPSHOT.md](docs/SNAPSHOT.md); a metacognição determinística está em [docs/METACOGNICAO.md](docs/METACOGNICAO.md); estratégias validadas por experiência estão em [docs/ESTRATEGIAS.md](docs/ESTRATEGIAS.md); o Attention & Focus Manager (AFM) está em [docs/ATENCAO.md](docs/ATENCAO.md); o experimento de continuidade multi-sessão está em [docs/CONTINUIDADE.md](docs/CONTINUIDADE.md). O formato do plano versionado (`plan.md` + `steps.json`) está em [docs/PLANO.md](docs/PLANO.md). Operação diária em [docs/OPERATIONS.md](docs/OPERATIONS.md) e decisões em [docs/ADR.md](docs/ADR.md).

- **Ledger git por projeto**: eventos significativos (notas, tarefas, episódios, planos, checkpoints) são agrupados e versionados em um repositório git local separado por projeto em `~/.memd/repos/<projectID>/`.
- **Planos versionados**: plano ativo com objetivo, critérios de aceite, etapas com dependências/ponteiros, checkpoint e riscos; fonte no SQLite, espelhado em `plans/<id>/plan.md` + `steps.json` e resumido no adendo dinâmico (`injection.planTokens`). Use `memory_plan`, `/memoria plano` ou `/memoria git`.
- **Mapa automático do projeto**: mapa geral + submapa por módulo (arquivos, símbolos, imports internos/externos, dependentes, testes, comandos), escaneado deterministicamente sem LLM e atualizado por padrão no uso, no `sleep` ou via `/memoria mapa atualizar`; espelhado em `maps/` no repo git do projeto e injetado como resumo curto (`map.injectTokens`). Use `memory_map` ou `/memoria mapa [módulo]`.

## Instalação

```bash
./scripts/install.sh
```

O instalador:

1. cria o symlink `~/.config/opencode/plugins/memoria -> <repo>/plugin`;
2. registra o plugin em `~/.config/opencode/opencode.json` (preserva o restante e faz backup `.bak`);
3. cria `~/.config/opencode/memoria.json` (configuração do plugin) e `~/.memd/config.json`;
4. gera o token local em `~/.memd/token` (modo `600`);
5. inicia o daemon `memd` em `127.0.0.1:7099`.

Reinicie o OpenCode depois de instalar. **Não há backfill** de sessões antigas: a memória começa a partir dos turnos novos.

Requisitos: OpenCode 2.5.x (o Bun embutido no app é usado pelo instalador; se necessário, defina `MEMORIA_BUN=/caminho/do/bun`).

## Como funciona

```
usuário ─▶ OpenCode ─▶ plugin memoria-estendida ──HTTP+Bearer──▶ memd (127.0.0.1:7099)
                         │  context hook                         │  SQLite WAL + FTS5
                         │  experimental.idle                    │  jobs/worker
                         │  telemetria session.step.ended       │  extrator determinístico + auxiliar
                         └  /memoria, tools memory_*            └  ~/.memd/memoria.db
```

- **Início do turno** (`context` hook): o plugin registra o turno em `/v1/turn/start` (extrai pedidos explícitos de lembrar/esquecer e notas de reflexo) e pede a injeção em `/v1/inject`.
- **Bloco estável**: montado uma única vez por sessão e congelado em `sessions.stable_text`; é injetado como uma parte de sistema (`## Memória do projeto (estável)`), preservando o prefixo de cache do prompt.
- **Adendo dinâmico**: montado a cada chamada e anexado ao **final da última mensagem** (ou numa nova mensagem de usuário se a última for `tool`), contendo apenas notas relevantes que não estejam no bloco estável, alertas, checklist ativo e quadro de trabalho. Como é um sufixo, não invalida o cache do prefixo.
- **Fim do turno** (`experimental.idle`): lê a conversa armazenada via `ctx.session.context`, captura texto do assistente e ferramentas, e envia `/v1/turn/end`. O `memd` enfileira `extract_turn` e processa imediatamente (worker com `poke`).
- **Extração**: passa determinística de alta precisão (sempre/nunca/prefiro/decidimos/comando) e, se o modelo auxiliar estiver disponível, uma chamada ao `deepseek-v4.1-flash-free` via serviço local do OpenCode. Toda nota precisa de evidência literal no turno (usuário, teste, ferramenta ou assistente; as duas últimas viram hipótese quando aplicável).
- **Consolidação (sono)**: após inatividade (`sleep.idleMinutes`) ou via `/memoria sono`, turnos viram episódios, notas duplicadas são mescladas, notas ligadas a arquivos são revalidadas contra o git e o checklist aprendido é candidatado/ativado/aposentado.
- **Telemetria**: `session.step.ended` registra tokens/custo/cache do modelo principal em `model_calls` (deduplicado por id). Chamadas do modelo auxiliar são registradas pelo próprio `memd` (`kind='aux'`).

## Uso no dia a dia

### Comandos

| Comando | Efeito |
| --- | --- |
| `/memoria` | status, contagens e ajuda |
| `/memoria buscar <termo>` | busca notas e turnos (FTS5 + expansão lexical + híbrida local por padrão) |
| `/memoria notas [termo]` | lista notas do projeto |
| `/memoria lembrar <texto>` | grava uma nota explícita |
| `/memoria esquecer <termo>` | mostra candidatos (nada é removido) |
| `/memoria esquecer-confirmar <ids...>` | remove as notas indicadas |
| `/memoria tarefas` | tarefas abertas |
| `/memoria tarefas-concluir <id>` | conclui uma tarefa |
| `/memoria checklist` | checklist aprendido |
| `/memoria episodios` | episódios consolidados |
| `/memoria sono` | roda a consolidação agora |
| `/memoria guia` | regenera o guia do projeto |
| `/memoria exportar` | exporta a memória em Markdown |
| `/memoria stats` | métricas de memória, tokens, cache e custo |
| `/memoria revalidar` | enfileira revalidação de notas por git |
| `/memoria reindexar` | gera aliases semânticos de notas elegíveis |
| `/memoria plano [ver <id>]` | lista planos ou exibe um plano |
| `/memoria mapa [módulo]` / `/memoria mapa atualizar` | consulta ou regenera o mapa do projeto |
| `/memoria snapshot [atualizar]` | lê o Project Snapshot executivo ou força atualização |
| `/memoria metacognicao [dias]` | relatório de processo baseado em evidências |
| `/memoria git` | histórico do ledger Git local do projeto |
| `/memoria restaurar <sha> <note\|plan> <id>` | restaura snapshot do ledger |
| `/memoria sincronizar` | importa edições manuais validadas do ledger (`syncFromGit`) |

A saída dos comandos é entregue como mensagem sintética na sessão (não dispara o modelo).

### Ferramentas expostas ao agente

- `memory_search` — busca notas verificadas, hipóteses e turnos anteriores.
- `memory_remember` — grava nota durável explícita (`type`, `roles`, `scope` opcionais); escrita restrita ao Software Engineer.
- `memory_forget` — lista candidatos; só remove com `confirm=true` e IDs.
- `memory_task` — lista, cria ou atualiza tarefas do projeto.
- `memory_board` — lê, grava ou limpa o quadro de trabalho durável.
- `memory_status` — estado e métricas (opcionalmente `verbose`).
- `memory_plan` — plano versionado + máquina de estados (`next`, `start_step`, `release_lease`, `record_result`, `checkpoint`, ...).
- `memory_map` — mapa geral/módulo do projeto (`refresh` requer Software Engineer).
- `memory_specialization` — especializações cross-project (`list`, `candidates`, `promote`, `demote`).
- `memory_snapshot` — Project Snapshot executivo/módulo (`get`, `module`, `refresh`).
- `memory_metacognition` — relatório determinístico de processo e recomendações baseadas em evidências.
- `memory_focus` — Attention & Focus Manager determinístico: janela de candidatos, seleção com histerese, reavaliação por progresso verificado, suspensão com checkpoint/Task Snapshot, retomada com detecção de stale e orçamento de exploração.
- `memory_strategy` — estratégias validadas por experiência (`list`, `recommend`, `create`, `apply`, `validate`, `retire`).

## Configuração

`~/.config/opencode/memoria.json` (plugin):

```json
{
  "enabled": true,
  "autostart": true,
  "url": "http://127.0.0.1:7099",
  "port": 7099,
  "tokenFile": "~/.memd/token",
  "memdEntry": "/caminho/do/repo/memd/src/main.ts",
  "inject": true,
  "commands": true,
  "tools": true,
  "telemetry": true,
  "debug": true
}
```

`~/.memd/config.json` (serviço): `llm`, `sleep`, `injection` (orçamentos de tokens), `embeddings` (`hash`/`off`/`semantic-local` opcional com fallback), `rag` (Multi-RAG), `git` (ledger local + sync validado), `map` (mapa automático), `agents` (orçamentos CAAA), `snapshot` (PSE, `includeInInject: true` por padrão), `reflection.enabled` (padrão `false`), `guide.mode` (`off`/`file`/`instructions`), `triggers`, `exclude`.

O provedor auxiliar pode ser o serviço local do OpenCode (`llm.provider: "opencode"`) ou a API DeepSeek (`llm.provider: "deepseek"`). Para usar a API DeepSeek, rode `BUN_BE_BUN=1 "$CLI" scripts/deepseek-key-ui.ts`, abra `http://127.0.0.1:7199` e salve a chave (ela fica em `~/.memd/deepseek.key`, modo `600`, fora do repositório). Exemplo de configuração:

```json
{
  "llm": {
    "enabled": true,
    "provider": "deepseek",
    "modelID": "deepseek-flash",
    "apiBase": "https://api.deepseek.com",
    "apiKeyFile": "~/.memd/deepseek.key",
    "semanticAliases": true
  }
}
```

Com `semanticAliases: true`, o `memd` usa o modelo de chat para gerar aliases de busca (sinônimos/paráfrases PT–EN) para notas elegíveis (confirmadas ou com importância ≥ `aliasMinImportance`) em lotes (`aliasBatchSize`), durante a consolidação ou via `/memoria reindexar` — não a cada turno. A extração auxiliar também tem tetos econômicos por padrão (`maxInputChars: 12000`, `maxOutputTokens: 800`, `maxAuxTokensPerDay: 200000`, `maxAuxCallsPerDay: 400`, `skipTrivialTurns: true`) e a injeção tem teto total (`stableTokens: 800`, `dynamicTokens: 1400`, `maxHypotheses: 2`). A API DeepSeek não possui endpoint de embeddings.

Variáveis de ambiente úteis: `MEMD_HOME` (padrão `~/.memd`), `MEMD_CONFIG`, `MEMORIA_CONFIG`, `MEMORIA_ENABLED`, `MEMORIA_URL`, `MEMORIA_MEMD_ENTRY`, `MEMORIA_BUN`.

## Operação

O controle diário é feito por `scripts/memdctl`:

```bash
./scripts/memdctl status     # saúde + /v1/status
./scripts/memdctl doctor     # diagnóstico da instalação
./scripts/memdctl logs 100   # últimas linhas de ~/.memd/memd.log
./scripts/memdctl restart
./scripts/memdctl sleep      # consolidação manual
./scripts/memdctl forget <projectID> <termo>
./scripts/memdctl forget <projectID> --confirm note_... 
```

O plugin também mantém um log leve em `~/.memd/plugin.log` (rotação em 1 MB) quando `debug: true`.

Detalhes em [docs/OPERATIONS.md](docs/OPERATIONS.md). Decisões de arquitetura em [docs/ADR.md](docs/ADR.md).

## Desenvolvimento e verificação

O repositório não assume `bun` no `PATH`; use o CLI embutido do OpenCode (ajuste o caminho conforme a versão):

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" test                 # testes (unidade + integração com daemon real)
BUN_BE_BUN=1 "$CLI" x tsc --noEmit -p tsconfig.json
BUN_BE_BUN=1 "$CLI" bench/run.ts         # benchmark com portões (A–G)
BUN_BE_BUN=1 "$CLI" bench/long-task.ts   # benchmark de tarefa longa (plano+mapa+ledger+custo)
BUN_BE_BUN=1 "$CLI" bench/caaa.ts        # CAAA: isolamento, papéis, segurança, tokens
BUN_BE_BUN=1 "$CLI" bench/snapshot.ts    # Project Snapshot: retomada, dedup, invalidação, ledger
BUN_BE_BUN=1 "$CLI" bench/llm-agent.ts --live     # opcional: medição A/B com LLM real (DeepSeek)
BUN_BE_BUN=1 "$CLI" bench/project-agent.ts --live # opcional: projeto multi-etapa + interrupção/retomada
BUN_BE_BUN=1 "$CLI" bench/ab-opencode.ts --live    # opcional: A/B real OpenCode convencional vs arquitetura
```

Estrutura:

```
memd/src/            serviço local (HTTP, SQLite/FTS5, core, extração, jobs)
  db.ts              schema e Store
  http.ts            contrato HTTP /v1/*
  main.ts            daemon, --sleep, --check
  core/              notes, verify, search, inject, turn, checklist, episodes, revalidate...
  extraction.ts      extrator determinístico + auxiliar e verificador
  jobs.ts            worker com backoff exponencial e autosono
plugin/              plugin OpenCode (V2)
  index.ts           hooks context/idle/telemetria/tool
  src/               cliente, supervisor do daemon, comandos, ferramentas, mensagens
bench/               benchmarks A–G, long-task, CAAA, snapshot, LLM/project-agent
scripts/             install.sh, memdctl, merge-opencode.ts
docs/                operação e ADR
```

## Resultados de avaliação

- `bench/ab-opencode.ts --live` (piloto real 4 braços, tarefa `cart`, deepseek-flash): baseline 1,0; memory-only 0,5; arquitetura sem estratégias 0,4; arquitetura + estratégia validada **1,0** (ganho +0,6 sobre a arquitetura sem estratégias; custo/tokens abaixo do baseline nesta amostra). Tarefa `auth` validada no braço com estratégia: 1,0. Em execuções anteriores o baseline ora acertou por inferência, ora falhou (variabilidade); ainda não é superioridade estatística.
- `bench/project-agent.ts --live`: 4/4 com contexto vs 1/4 sem contexto em retomada/regras/implementação (avaliação tolerante a paráfrase).
- `bench/strategies.ts`: 15/15; calibração sintética com precisão/recall 0,967 (60 estratégias × 8 trials); atribuição em 4 estados (recomendada→selecionada→aplicada→verificada) sem crédito a recomendação não aplicada.
- `bench/experience.ts`: 11/11 portões; holdout 8 tarefas/2 projetos — sem estratégias 3/8, candidatas 3/8, validadas 8/8 (complexas 5/5), sem crédito indevido (simulação determinística de decisão).
- `bench/attention.ts` (AFM): 10/10 portões; 3 cenários — sem AFM 0/6 tarefas concluídas e 12 tentativas desperdiçadas; com AFM 6/6 concluídas, 3 checkpoints, 3 retomadas preservando tentativas, detecção de stale, sinais periféricos e orçamento de exploração respeitado (simulação determinística de decisões).
- `bench/attention-calibration.ts`: 11/11 portões; histórico “thrashing” sugere `hysteresis 12→15`, `weights.switchCost -0.7→-0.84`, `explorationBudget 3→2`; histórico saudável não sugere ajuste; config nunca é alterada automaticamente.
- `bench/attention-sim.ts`: 10/10 portões; aprende atenção com 11.708 exemplos contrafactuais sintéticos (80 projetos de treino/60 holdout); regressão logística leve melhora conclusão de 50,6% → 54,7% (+4,1 p.p.) e utilidade −4,915 → −4,682 vs score determinístico; recupera `unblock` positivo e `switchCost` negativo (simulação sintética, validação real pendente).
- `bench/attention-nn.ts` (dataset sintético combinado: 6.748 projetos principais + 1.220 adicionais = **7.968 projetos**; custo total ~US$ 11,68 em dados sintéticos, sendo US$ 9,8915 + pilotos ~US$ 0,094 + US$ 1,6949 adicionais; 1.997 chamadas; 11 lotes rejeitados): 12 domínios (share máx. 8,4%), 10 stacks (10,1%), 12 tipos de tarefa (13,2%), criticidade 15,7%, duplicatas 10,1%, achados faltantes 0,24%; split 5.608 treino / 1.166 validação / **1.194 holdout**, 90.000 exemplos, MLP 10→24→1: AFM determinístico 48,2% → AFM + fator neural (peso 7) **49,1%** de conclusão, utilidade 2,618 → 2,672, produtividade 72,1% → 72,7%, capturando 75,2% do ganho do oráculo (49,4%); Brier ~1,5e-5; **19/19 portões**. Modelo implantado em `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`), com fator **ativo na configuração live** (`enabled:true`, `shadow:false`, `weights.neural:7`) e verificado em `/v1/focus/candidates` (`neural` ~0,27–0,31). Continua experimental: validação real de qualidade é limitada e o rollback é configurável.
- **RL online por projeto:** adaptador residual neural por projeto (`attention_rl_state`, `memd/src/core/attention-rl.ts`) inicializado em zero, atualizado com recompensas verificadas (`progressDelta`/reconsideração), com `learningRate 0.05`, `maxAbsWeight 0.5`, `maxAdjustment 0.25`, L2 e clamps; ativado na config live (`attention.neural.rl.enabled=true`), sem alterar o modelo global. Testes de isolamento/limite/desligamento; suíte total **54 pass, 0 fail, 727 asserções** + plugin **10 pass, 44 asserções**. Ainda sem evidência real de ganho consistente; monitorar drift.
- `bench/continuity-opencode.ts --live` com modelo gratuito `opencode/deepseek-v4.1-flash-free` (cart, fator neural ativo): sem continuidade 1,0 / 17 passos / 64.212 tokens / $0 / 97,6 s; com continuidade **1,0 / 10 passos / 30.067 tokens / $0 / 80,5 s** (−53,2% tokens, −7 passos, −17,1 s; portão de custo não se aplica pois ambos são $0). Comparado ao deepseek pago com continuidade (26.894 tokens, $0,006431, 33,9 s): gratuito é mais lento, custo zero e tokens próximos. Relatório: `bench/results/continuity-opencode-free-cart.json`.
- `bench/continuity-opencode.ts --live` com `CONT_TASK=ledger CONT_NEURAL=on` (deepseek-flash): sem continuidade 0,33 / 9 passos / 15.916 tokens / $0,004340 / 21,3 s; com continuidade **1,0 / 12 passos / 26.403 tokens / $0,006683 / 38,8 s** (ganho de qualidade +0,67, mas mais tokens/tempo; portões de eficiência falharam por isso). Relatório: `bench/results/continuity-opencode-ledger-neural.json`.
- `bench/continuity.ts` (continuidade multi-sessão): 11/11 portões; sessão 2 retomada com memória/plano/snapshot/Task Snapshot stale recupera contrato+checkpoint+próxima ação e atinge 100% de aceite vs 40% sem continuidade, com 619 tokens de contexto (simulação determinística).
- `bench/continuity-opencode.ts --live` (cart, deepseek-flash, piloto real): ambos aceite 1,0 (efeito teto); com continuidade usou **60,7% menos tokens** (26.894 vs 68.401), **−6 passos**, **−US$ 0,009121 (≈58,6% menos custo)** e **−8,2 s**; 11/11 portões de eficiência/retomada. Custo do piloto gravado US$ 0,021983 dentro do teto de US$ 0,30.
- `bench/continuity-suite.ts` (3 cenários × 2 repetições): **10/10 portões**; cart 1,0 vs 0,4; ledger 1,0 vs 0,33; mudança de requisito 1,0 vs 0,38; delta médio +0,63; contexto máx. 650 tokens. Teste live com fator neural ativo no memd temporário: aceite 1,0, 14 passos, 29.217 tokens, US$ 0,007323 (sem ganho de qualidade nesta tarefa simples; integração validada).
- Demais benchmarks determinísticos (`run`, `long-task`, `caaa`, `snapshot`) passam como regressão.

Limitação central: falta um benchmark multi-projeto/multi-tarefa demonstrando que o aprendizado estratégico melhora decisões futuras. Detalhes e proposta de acompanhamento de estados (recomendada→selecionada→aplicada→verificada) em [docs/ESTRATEGIAS.md](docs/ESTRATEGIAS.md).

## Limitações conhecidas

- Sem backfill: sessões anteriores à instalação não são importadas.
- O modelo auxiliar gratuito do OpenCode pode responder `429` (limite de uso). Nesse caso o `memd` marca `llm_state` com backoff exponencial (até 1 h), descarta a tentativa no `discard_log` e continua operando com o extrator determinístico. Alternativamente, use `llm.provider: "deepseek"` com a API DeepSeek (`deepseek-flash`/`deepseek-v4-pro`); trocar provedor/modelo limpa o bloqueio antigo automaticamente.
- Embeddings padrão são hashing local determinístico (`hash-v2`, 512 dims) com alinhamento por sinônimos PT/EN; a busca híbrida é ativa por padrão quando `embeddings.mode = "hash"`. Existe provider opcional `semantic-local` (Ollama/OpenAI-compatible) com fallback para hash, mas o padrão continua `hash`; sinônimos fora do léxico/aliases ainda têm cobertura limitada.
- `session.usage.recorded` não faz parte do union público de eventos do OpenCode 2.5.1; o plugin assina `session.step.ended` (modelo principal) e o `memd` registra suas próprias chamadas auxiliares.
- O `opencode.json` precisa ser JSON estrito (o instalador não interpreta JSONC com comentários; ele faz backup `.bak` antes de alterar).
- Sem verificação contra o servidor MCP/embeddings externos: o escopo é local e monousuário.
