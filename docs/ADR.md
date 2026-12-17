# ADR — Decisões de arquitetura da Memória Estendida v0.3

> **Idioma:** [Português](ADR.md) | [English](en/ADR.md)

Status: aceito e implementado. Contexto: arquitetura v0.3 ("Memória Estendida para Agentes de Vibe Coding"), monousuário, local, OpenCode 2.5.x.

## ADR-01 — Daemon separado `memd` em vez de memória no processo do plugin

**Decisão.** A memória vive em um serviço local próprio (`memd/`), falando HTTP em `127.0.0.1:7099` com Bearer token, e não dentro do processo do plugin.

**Motivos.** O worker de extração/consolidação precisa continuar após o fim de uma sessão e sobreviver a recargas do plugin; isolamento de falhas e testes independentes; possibilidade de rodar `memdctl sleep` offline; SQLite em WAL acessado por um único escritor.

**Consequências.** O plugin precisa descobrir o serviço (`~/.memd/service.json`), supervisioná-lo quando ausente e degradar silenciosamente quando indisponível. `scripts/memdctl` e o instalador gerenciam o ciclo de vida.

## ADR-02 — SQLite + FTS5 como índice primário

**Decisão.** `~/.memd/memoria.db` em WAL, com FTS5 (`notes_fts`, `slots_fts`) como índice primário de busca. Embeddings locais por hashing (512 dims) fornecem busca híbrida por RRF apenas quando `embeddings.mode = "hash"` e o cliente pede `hybrid`.

**Motivos.** Zero dependências externas, transacional, portátil, rápido para corpus local. FTS5 cobre termos exatos e código; hashing cobre variações de forma sem custo de rede.

**Consequências.** Sem embeddings semânticos externos; tokens desconhecidos dependem de FTS/reflexo. A decisão é reversível mantendo a coluna de embeddings já presente no schema.

## ADR-03 — Verificador determinístico como única fonte de confiança

**Decisão.** Nenhum campo de confiança produzido por LLM é aceito. `saveVerifiedNote` exige que a evidência exista literalmente (normalizada por espaços e caixa) no turno registrado (`locateEvidence`), classifica o tipo de evidência (usuário > teste > ferramenta > assistente) e deriva o status por regra (`classifyStatus`): lições viram hipótese; evidência de usuário/teste/ferramenta confirma; evidência apenas do assistente vira hipótese. Confirmação independente requer turno diferente e tipo de evidência diferente ou episódio diferente.

**Motivos.** Propostas de LLM são ruidosas; proveniência verificável é requisito da v0.3 e permite medir precisão no benchmark (suíte C).

**Consequências.** O modelo auxiliar só acrescenta valor quando cita trechos reais; propostas sem suporte são rejeitadas e registradas em `discard_log` (redigidas). O sistema permanece útil com `llm.enabled=false`.

## ADR-04 — Extrator determinístico sempre ativo + auxiliar em fila com backoff

**Decisão.** `extractTurn` sempre aplica `deterministicProposals` (padrões de alta precisão: sempre/nunca/prefiro/decidimos/comando, frases de 12–300 caracteres). Em seguida tenta o modelo auxiliar se habilitado e não bloqueado. Jobs usam fila `jobs`, backoff exponencial (30 s × 2^(n−1), teto 1 h, 6 tentativas), estado `llm_state` em `meta`, e `poke` ao fim do turno para processar sem esperar o próximo ciclo.

**Motivos.** O modelo gratuito sofre `429`; sem o determinístico a memória pararia. O backoff evita tempestade de chamadas e preserva cota.

**Consequências.** Notas determinísticas podem ser mais literais que paráfrases do modelo; a mesclagem/deduplicação (`jaccard ≥ 0.82` ou igualdade normalizada) consolida sobreposições quando o modelo volta.

## ADR-05 — Modelo auxiliar via serviço local do OpenCode

**Decisão.** `memd` chama `POST /api/experimental/generate/text` do serviço local do OpenCode com Basic auth `opencode:<password>`, lendo `~/.local/state/opencode/service.json` (fallback `~/.config/opencode/service.json`), usando `deepseek-v4.1-flash-free` (provider `opencode`). O formato de modelo é `{providerID, id}`.
**Nota:** o default de código permanece `opencode`, mas a instalação local atual usa `llm.provider = "deepseek"` / `deepseek-flash` (ADR-05 mantida como decisão histórica; ver §21.2 do SISTEMA).

**Motivos.** Não exige chave de API adicional; reutiliza a assinatura/credencial já configurada pelo usuário; é o caminho suportado pelo app.

**Consequências.** O daemon depende do serviço local estar de pé para o auxiliar; quando o app fecha, o determinístico continua e os jobs ficam para depois/backoff. A chamada tem timeout de 60 s configurável.

## ADR-06 — Bloco estável congelado por sessão + adendo dinâmico no fim

**Decisão.** No primeiro `/v1/inject` de uma sessão, o bloco estável (`## Memória do projeto (estável)`) é montado com orçamentos por seção e persistido em `sessions.stable_text`/`stable_hash`/`stable_tokens`. O plugin o injeta como parte de sistema marcada (`metadata["memoria-estavel"] = true`), uma única vez no array `system`. O adendo dinâmico (`## Memória (adendo desta chamada)`) é recalculado a cada chamada, exclui notas cujo enunciado já apareça no estável, e é anexado ao fim da última mensagem do usuário (ou a uma nova mensagem `user` se a última for `tool`).

**Motivos.** Preservar o cache de prompt do provedor (prefixo estável idêntico byte a byte durante a sessão) enquanto informações oportunas (notas relevantes ao pedido, alertas de gatilho, checklist, quadro) chegam no sufixo. A injeção no contexto, e não em tabela de cache, mantém o contrato determinístico e testável.

**Consequências.** Notas novas criadas durante a sessão não entram no estável daquela sessão (aparecem pelo dinâmico/reflexo); a próxima sessão as incorpora. O benchmark D verifica `stableHashes = 1` e orçamentos.

## ADR-07 — Captura do turno em `context` e `experimental.idle`

**Decisão.** `startTurn` roda no hook `context` (primeira mensagem do usuário daquele turno; o estado pendente por sessão evita duplicar enquanto o texto não muda). `endTurn` roda em `experimental.idle`, ignorando sessões com `background.length > 0` e subagentes (`parentID`). A captura lê `ctx.session.context` e extrai texto do usuário, textos do assistente e ferramentas, marcando `failed` quando alguma ferramenta tem erro. Erros de ferramenta (`tool.execute.after` com `status: "error"`) geram evento de atenção com debounce de 15 s.

**Motivos.** Os payloads de idle não carregam todo o histórico; `ctx.session.context` é a fonte consistente. Evitar trabalho duplicado em subagentes e chamadas auxiliares.

**Consequências.** Em sessões muito longas, a leitura do histórico no idle custa memória/tempo; a captura limita textos (20k usuário/assistente, 60 ferramentas, 2k por conteúdo). `pending` é em memória do plugin: uma recarga no meio do turno pode criar um segundo slot no próximo `context`; o idle usa o slot pendente (ou cria um se ausente).

## ADR-08 — Telemetria de tokens por `session.step.ended`

**Decisão.** O plugin registra tokens/custo/cache do modelo principal via `session.step.ended` em `/v1/telemetry`, com `INSERT OR REPLACE` por id de evento/mensagem. Chamadas auxiliares são gravadas pelo próprio `memd` na tabela `model_calls` (`kind='aux'`, `source='extract_turn'`). O evento `session.usage.recorded` não faz parte do union público de eventos do OpenCode 2.5.1 (`OpenCodeEvent`), então não é assinado.

**Motivos.** Medir o impacto no cache (suíte D/estatísticas) sem duplicar contagem; manter o contrato de eventos tipado.

**Consequências.** `session.usage.updated` (agregado por sessão, efêmero) não é usado para não contar em dobro. O custo auxiliar é estimado pelo `memd` (tokens aproximados por caracteres/4).

## ADR-09 — Checklist aprendido com portão e aposentadoria

**Decisão.** Lições de episódio podem candidatar itens de checklist (`checklist`, status `candidata`). Um item só é ativado após duas confirmações adicionais (três menções no total) e no máximo 7 itens ativos por projeto; itens aplicados ao menos 5 vezes com taxa de falha ≥ 60% são aposentados (`recordOutcome`). A injeção do checklist só ocorre para itens `ativa`. `reflection.enabled` e `guide.mode` nascem desligados como portões de ativação.

**Motivos.** Regras aprendidas podem ser ruidosas; exigir confirmação e remover regras ineficazes limita dano. A suíte E mede o portão.

**Consequências.** O checklist demora pelo menos três episódios para ajudar; usuários podem aprovar manualmente via `/v1/checklist/approve` (e aposentar via `/retire`).

## ADR-10 — Comandos e ferramentas no plugin, saída sintética

**Decisão.** `/memoria` e `/mem` são registrados via `ctx.command.transform`; a resposta é enviada com `ctx.session.synthetic({sessionID, text, description:"memória"})`, nunca dentro do idle. Ferramentas `memory_*` são registradas via `ctx.tool.transform` com JSON Schema e executam HTTP no `memd`. `memory_forget` exige `confirm=true` para remover.

**Motivos.** Comandos não devem gastar uma volta do modelo; ferramentas dão ao agente acesso explícito e auditável; separação de privilégio na remoção.

**Consequências.** A saída é truncada em 12k caracteres. O usuário precisa da confirmação de IDs para remover notas.

## ADR-11 — Instalação por symlink e configuração global

**Decisão.** `scripts/install.sh` cria symlink em `~/.config/opencode/plugins/memoria`, registra `{ "package": "<caminho absoluto do symlink>", "options": {} }` em `plugins[]` do `opencode.json` via `scripts/merge-opencode.ts` (backup `.bak`), materializa `memoria.json` e `~/.memd/config.json` e inicia o daemon.

**Motivos.** Facilita atualização (basta `git pull`/checkout); caminho absoluto evita ambiguidade de resolução relativa; merge programático preserva configurações alheias.

**Consequências.** O `opencode.json` deve ser JSON estrito; JSONC com comentários aborta o instalador sem sobrescrever. O symlink é local à máquina.

## ADR-12 — Sem backfill

**Decisão.** Sessões e mensagens existentes antes da instalação não são importadas. A memória começa vazia e aprende com os turnos novos.

**Motivos.** Decisão explícita do usuário; evita ingestão em massa de dados antigos com custo de tokens e ruído de baixa proveniência.

**Consequências.** O valor cresce com o uso; o `stable_text` inicial é mínimo. Não há comando de importação histórica.


## ADR-13 — Recuperação especializada Multi-RAG
Oito canais especializados (semantic, episodic, procedural, temporal, code, document, planning, graph) com roteamento determinístico, fusão RRF, rerank determinístico, orçamento global (`rag.maxContextTokens`) e redistribuição entre canais.

## ADR-14 — Orquestração Software Engineer
Agentes V2: `software-engineer` (primary, orquestrador e único escritor de memória), `planner` (subagent read-only) e `builder` (subagent de implementação/testes). Envelopes explícitos, validação de etapas com evidência e permissões por ferramenta.

## ADR-15 — Identidade canônica adaptativa CAAA
Quatro camadas: canônica (`agents/*.md` + versão hash auditada), especialização (`agent_specializations`), projeto (notas do projeto filtradas por `agent_roles`) e foco dinâmico (`agent_states.dynamic_json` derivado de plano/etapa/checkpoint).

## ADR-16 — Aprendizado entre projetos
Promoção explícita de notas validadas para especialização por papel/global (`promoteSpecialization`), com candidatos determinísticos, proteção contra conteúdo sensível, rebaixamento sem apagar a nota e auditoria no ledger; nunca autopromove.

## ADR-17 — Controle de escrita por agente
Somente o agente primário exato `software-engineer` recebe capability de escrita (`POST /v1/capability/issue`, TTL em memória). Rotas POST de escrita exigem `x-memd-capability`; plugin nega ferramentas de escrita a Planner/Builder/desconhecidos; subagentes recebem apenas contexto read-only; negações auditadas em `~/.memd/security.log`.

## ADR-18 — Máquina de estados de execução
`plan_runs`, `plan_step_attempts` e `tool_evidence` controlam estados (`planning`, `executing`, `blocked`, `completed`), dependências, 3 tentativas/etapa, 5 ciclos sem progresso, lease exclusivo por sessão e verificação independente de conclusão (ferramenta/commit/slots).

## ADR-19 — Sincronização bidirecional SQLite/Git validada
`syncFromGit` importa edições manuais apenas como `scope=projeto`, com tipo/evidência válidos, sem reviver esquecidas/arquivadas, sem remover notas por arquivo e com validação estrutural de planos; rejeições vão para `discard_log` (`sync_rejected`).

## ADR-20 — Feedback adaptativo da recuperação
`rag_feedback` ajusta boosts por canal de forma limitada (0.9–1.1) e a telemetria `rag_channel_stats` mede uso/tokens; a metacognição expõe canais com baixa utilidade.

## ADR-21 — Project Snapshot Engine
Snapshot determinístico em três níveis (executivo, módulos, Multi-RAG sob demanda), derivado do SQLite, com seções versionadas por hash, reutilização incremental, saúde amarrada ao commit/evidência, espelho em `snapshot/` no ledger Git, refresh automático e injeção compacta por papel com deduplicação por sessão.

## ADR-22 — Metacognição determinística
Relatório de processo derivado de planos/tentativas/ferramentas/modelos/RAG/memória/tarefas/erros (`GET /v1/metacognition`, tool `memory_metacognition`) com recomendações baseadas em evidências e sem auto-mutação de identidade, permissões ou especializações.

## ADR-23 — Attention & Focus Manager (AFM)
Camada determinística dentro do `memd` para administrar atenção/foco: janela de até 6 candidatos derivada de `plan_steps`/`tasks`, score explicável por fatores configuráveis, máquina de 7 estados (`OBSERVE/SELECT/FOCUS/REASSESS/SUSPEND/RESUME/EXPLORE`), histerese e custo de troca, checkpoint obrigatório e Task Snapshot (`task_snapshots`) antes de suspender/trocar, retomada com detecção de stale por commit, orçamento de exploração e trilha `attention_decisions`. Progresso deriva apenas de critérios `doneWhen`/evidências; suspender/retomar preserva tentativas e limites de orquestração. Rotas `GET/POST /v1/focus/*` (escrita só com capability) e tool `memory_focus`; injeção compacta opt-in.

## ADR-24 — Atenção periférica, snapshot e metacognição do AFM
Monitor determinístico sem LLM (`scanAttentionSignals` no tick do worker e via `POST /v1/focus/scan`) mantém `attention_signals` deduplicados (estagnação, bloqueios, tarefas críticas, erros de ferramenta, snapshot stale, run bloqueado) com resolução automática e reconhecimento explícito. Sinais entram na injeção compacta e na seção versionada `focus` do Project Snapshot, com refresh imediato nas mutações de foco. A metacognição agrega `signals.attention` e recomenda revisão de sinais, trocas excessivas, snapshots stale e tarefas suspensas; benchmark determinístico `bench/attention.ts` valida a política (10/10 portões).

## ADR-25 — Calibração consultiva do AFM
`getAttentionCalibration` (`GET /v1/focus/calibration`, ação `calibration` do `memory_focus`) avalia `attention_decisions` em ordem por sessão/agente, mede se trocas/retomadas foram seguidas de progresso verificado antes da próxima mudança de foco e sugere ajustes limitados de `hysteresis`, `weights.switchCost`, `maxSuspendedPerAgent` e `explorationBudget` (com `minSamples`, defaults e `applied: false`). A metacognição expõe `signals.attention.calibration` e recomenda `calibrar_atencao`; nenhuma configuração é alterada automaticamente. Benchmark `bench/attention-calibration.ts` valida contra históricos thrashing/saudável (11/11 portões).

## ADR-26 — Aprendizagem de atenção com dados sintéticos contrafactuais
`bench/attention-sim.ts` gera projetos sintéticos com DAG e fatores observáveis, amostra desfechos contrafactuais para todos os candidatos via simulador com pesos verdadeiros distintos do default, treina offline regressão logística leve com padronização/L2 e avalia em holdout de seeds disjuntas contra política determinística e oráculo. Resultado de referência: 11.708 exemplos, conclusão 50,6% → 54,7% (+4,1 p.p.), utilidade −4,915 → −4,682, 10/10 portões. O modelo é experimental e não é usado em produção; dados sintéticos validam o pipeline, não substituem shadow mode e holdout real.

## ADR-27 — Fator neural de atenção com peso no AFM
A rede neural não substitui a política determinística: `attention-neural.ts` produz um fator `neuralAttention(fatores) ∈ [0,1]` a partir dos 10 fatores observáveis do AFM e o score passa a ser `(Σ w_i fator_i + w_neural * neuralAttention) * 100`, com `attention.neural.enabled=false`, `attention.neural.shadow=true` (shadow mode não altera o score) e `weights.neural=0` por padrão, com fallback silencioso se o modelo faltar. O pipeline `bench/attention-data-gen.ts` + `bench/attention-nn.ts` gera projetos sintéticos via DeepSeek com teto rígido de custo, amostragem estratificada/anti-viés (domínio/stack/topologia/tipos de tarefa, topologia reparada, criticidade limitada), treina MLP leve em rótulos contrafactuais e calibra o peso em validação, medindo holdout e auditando distribuição. Piloto de ~US$ 0,10 gerou 28 projetos aceitos e 53,3% → 56,7% de conclusão no holdout. Execução completa inicial: 6.748 projetos / US$ 9,8915; execução adicional de US$ 1,70: 1.220 projetos / US$ 1,6949; dataset combinado com **7.968 projetos**, 90.000 exemplos, 5.608 treino / 1.166 validação / 1.194 holdout. Holdout: AFM determinístico 48,2% → fator neural (peso 7) 49,1% de conclusão, utilidade 2,618 → 2,672, produtividade 72,1% → 72,7%, capturando 75,2% do ganho do oráculo; 19/19 portões (teto de conclusão relativo ao oráculo). Modelo combinado implantado em `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`) e ativo na config live com `enabled:true`, `shadow:false`, `weights.neural:7`; código default continua desativado/shadow. A validação real de qualidade ainda é limitada.

## ADR-28 — Experimento de continuidade multi-sessão
`bench/continuity.ts` simula interrupção de sessão com decisão/plano/checkpoint/Task Snapshot e commit que torna o snapshot stale; compara sessão 2 sem memória vs com injeção estável + Project Snapshot + retomada. Resultado: 100% vs 40% de aceite, 619 tokens de contexto no braço com continuidade, 11/11 portões. É validação determinística do protocolo. O piloto live em duas sessões OpenCode (`bench/continuity-opencode.ts --live`) passou 11/11 portões: ambos os braços tiveram aceite 1,0, mas com continuidade houve redução de 60,7% em tokens, 6 passos, ~58,6% no custo (US$ 0,009121) e 8,2 s, dentro do teto de US$ 0,30 (gasto gravado US$ 0,021983). Efeito teto: o contrato foi resolvido também sem memória; o ganho live comprovado é de eficiência/retomada.

## ADR-29 — RL/bandit contextual por projeto para o fator neural
O fator neural global pode ser complementado por um adaptador residual linear online por projeto (`attention_rl_state`), inicializado em zero, atualizado com recompensas verificadas (`progressDelta`/reconsideração) via advantage contra baseline EMA, com learning rate, L2 decay e clamps. O modelo global é congelado; cada projeto aprende apenas seu próprio ajuste bounded em `clamp(neuralGlobal + RL, 0, 1)`. Config `attention.neural.rl` (default desligado no código; ativável no config). Implantação live atual: `attention.neural.rl.enabled=true` com `learningRate 0.05`, `maxAbsWeight 0.5`, `maxAdjustment 0.25`; testes de isolamento, limite e desligamento em `attention.test.ts` (7 testes; suíte total 54 pass / 727 asserções).

## ADR-30 — Modelo combinado, ativação live e comparação com modelo gratuito OpenCode
O dataset sintético adicional de US$ 1,70 (1.220 projetos, 306 chamadas, 1 lote rejeitado) foi combinado ao principal (7.968 projetos totais) e o modelo global foi retreinado: no holdout de 1.194 projetos, AFM determinístico 48,2% → fator neural (peso 7) 49,1% de conclusão, utilidade 2,618 → 2,672, capturando 75,2% do ganho do oráculo, 19/19 portões. O modelo foi implantado em `~/.memd/models/attention-nn.json` (backup `attention-nn-v1.json`) e ativado no config live (`shadow:false`, peso 7) com RL por projeto habilitado. Na continuidade live `cart`, o modelo gratuito `opencode/deepseek-v4.1-flash-free` com continuidade usou 53,2% menos tokens que sem continuidade (30.067 vs 64.212), 7 passos e 17,1 s menos, com custo zero (o portão de custo não se aplica); no `ledger`, com fator neural ativo, a continuidade teve 1,0 vs 0,33 de aceite, mas com mais tokens/tempo (portões de eficiência falharam por isso). Decisão: usar o modelo gratuito para iteração/medições sem custo de API, manter deepseek pago para tarefas finais de qualidade quando necessário, monitorar RL/fator neural em uso real com rollback por config (`enabled:false`/`shadow:true`) e não tratar ganho sintético como prova de produção.

## ADR-31 — Evidência vinculada à cópia de trabalho (P0-01)
Introduz `project_workspaces` e `workspace_id` em `sessions`, `plan_step_attempts` e `tool_evidence`, com `worktree_fingerprint` do HEAD + arquivos relevantes (inclui dirty tree). A verificação de critérios e saúde do snapshot usa o diretório/workspace efetivo da tentativa; evidência de outra cópia ou de outro workspace não valida a etapa. `recordPlanResult` exige que a sessão seja dona da última tentativa, impedindo relatórios atrasados após expiração/takeover de lease. Evidências legadas com workspace vazio permanecem no histórico como não validadas até nova conferência. Cobertura: `memd/test/evidence-workspace.test.ts` (01A–01F).

## ADR-32 — Esquecimento uniforme e fronteira de dados (P0-02)
Pedidos ambíguos de esquecimento (linguagem natural, comando, tool ou API) apenas pré-visualizam candidatos; confirmação exige `noteIDs` explícitos e afeta apenas o alvo e suas referências, preservando o quadro. Notas globais esquecidas são marcadas em todos os projetos para evitar reimportação. Arquivar, restaurar intencionalmente, esquecer e expurgar têm efeitos distintos documentados em `OPERATIONS.md`/`SEGURANCA.md`. Novo diagnóstico `GET /v1/privacy` lista destinos e tipos de dado sem conteúdo/segredos, e o modo restrito (`privacy.restricted` / `privacy.restrictedProjects`) bloqueia chamadas externas do memd, inclusive jobs pendentes, mantendo extração determinística e hash local. Cobertura: `memd/test/privacy-forget.test.ts` (02A–F).

## ADR-33 — Deduplicação preserva mudança de requisito (P1-03)
Deduplicação de notas não funde mais registros quando valores numéricos/unidades ou polaridade/negação divergem (`semanticSignatureCompatible`). `saveVerifiedNote` compara candidatos apenas no mesmo `type`+`scope`, marca conflitos semânticos como `contestada` (sem somar confirmação), preserva fontes e exige `replaces` válido para substituição explícita rastreável (`note.replaced`). `supportCheck` trata valor/polaridade ausente ou invertida como conflito duro, mantendo a nota como `hipotese` quando a evidência literal não sustenta a afirmação. Cobertura: `memd/test/dedup-requirements.test.ts` (03A–03C).

## ADR-34 — Orçamento de contexto, exposição separada e crédito de estratégias em 4 estados (P1-05)
**Decisão.** (05A/05B) O bloco essencial do plano no adendo tem orçamento reservado e truncamento inteligente, preservando objetivo, etapa, critérios de aceite/`doneWhen`, checkpoint e próxima ação; a exposição (`retrieval_usage`) é registrada separada do uso declarado. (05C) Estratégias seguem o funil `recommended → selected → applied → verified` em `strategy_tracking`: recomendação/injeção não gera crédito; o Planner indica a estratégia no relatório e o Software Engineer persiste `select` (escrita restrita) e declara em `appliedStrategyIDs` no `record_result` apenas as estratégias efetivamente aplicadas; só essas recebem outcome após a etapa aceita; reenvio idempotente com a mesma `idempotencyKey` não duplica contadores, aplicações, `memory_outcomes` nem tracking. (05D) `ESTRATEGIAS.md`, `METACOGNICAO.md` e `AGENTES.md` foram unificados nessa regra, separando para notas/checklists **exposição** (`retrieval_usage`) de **uso demonstrado** (ex.: `checklist.applications`) e **resultado** (`memory_outcomes`/`memory_utility`), deixando explícito que correlação não prova causalidade e não promove/aposenta automaticamente.

**Motivos.** Evitar crédito indevido por mera recomendação, duplicação em replay e decisões de promoção/aposentadoria baseadas em exposição em vez de uso/resultado.

**Consequências.** Estratégias só são creditadas quando declaradas como aplicadas; o histórico auditável fica em `strategy_tracking` e `strategy_applications`. Evidências: `memd/test/context-budget-exposure.test.ts` (05A/05B), `memd/test/strategy-funnel.test.ts` (05C: A creditada, B apenas recomendada sem crédito, replay idempotente sem duplicação), `memd/test/strategies.test.ts` (inclui `recommended_only_no_credit` no bench), suíte completa `82 pass / 0 fail` (30 arquivos, 1046 expectativas) e `tsc --noEmit` limpo.
