# ADR — Decisões de arquitetura da Memória Estendida v0.3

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
