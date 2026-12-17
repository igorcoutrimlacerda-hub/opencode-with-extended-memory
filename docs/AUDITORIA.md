# Auditoria técnica — opencode-with-extended-memory (v0.3)

## 1. Escopo, método e limitações

- **Repositório:** `igorcoutrimlacerda-hub/opencode-with-extended-memory`
- **Revisão auditada:** `8750b24` (working tree limpo; branch `main`)
- **Data da auditoria:** 16/12/2026
- **Escopo:** código-fonte de `memd/src` (core, rag, indexing, plugin, scripts), `plugin/src`, `bench/`, `docs/`, testes e configuração; verificação de segurança (7 vetores), arquitetura cognitiva (8 subsistemas), validade científica dos benchmarks, dívida técnica e prontidão para produção.
- **Método:** leitura estática de código + execução de typecheck e suíte de testes + execução de benchmarks determinísticos + reproduções isoladas em `/tmp` + **1 execução live autorizada** (`continuity-opencode.ts --live`) + conferência de relatório externo confrontada com o código e artefatos locais.
- **Ambiente:** macOS (Apple Silicon); Bun 1.4.5 via `npx --yes bun` (bun não está no PATH); Node v26.15.0 e `tsc` via `node_modules`; TypeScript 5.9.3.
- **Limitações:** ver Seção 9 (apêndice). Não é certificação exaustiva de segurança. Artefatos em `bench/results/` são locais, não versionados (`bench/results/` ignorado em `.gitignore:5`; 72 arquivos locais, 0 rastreados).

## 2. Sumário executivo

| Indicador | Valor |
|---|---|
| Baseline typecheck | exit 0 |
| Baseline testes | 90 pass / 0 fail / 1237 `expect()` / 31 arquivos |
| Testes de segurança | 9 pass/0 fail (122 expect, 3 arq.) + 7 pass/0 fail (43 expect, 2 arq.) |
| Benchmarks determinísticos (Etapa 3) | 128/128 portões (`run` 25, `long-task` 24, `caaa` 15, `snapshot` 17, `strategies` 15, `experience` 11, `attention` 10, `attention-sim` 10, `continuity` 11, `continuity-suite` 10) |
| Benches reexecutados (Etapa 4) | `continuity` 11/11; `continuity-suite` 10/10 |
| Execução live autorizada | n=1, `deepseek/deepseek-flash`, US$ 0,014959, ~58s, **9/11 portões** (`passed=false`) |
| Inventário `memd/src` | 59 arquivos / 19 058 LOC |
| Inventário por pasta | core 24/8262; rag 14/856; indexing 2/404; plugin/src 8/2657; scripts 3/448; bench (sem resultados) 20 arq.; docs 36/7656; tests memd 29/6167 + plugin 2/422 |
| Hot-spots | 0 TODO/FIXME/XXX/@ts-ignore reais; 6 `as any` só em testes; 8 `catch {}` em produção/scripts (115 `catch {}` em `memd/src` segundo varredura ampla da Etapa 4/5) |
| Env vars | `MEMD_CONFIG`, `OPENCODE_SERVICE_FILE`, `MEMD_HOME`, `MEMORIA_CONFIG`, `MEMORIA_ENABLED`, `MEMORIA_URL`, `MEMORIA_MEMD_ENTRY` |
| Achados | 5 P0, 14 P1, 16 P2 (+ itens P3 e 10 ARCH) |

**Veredito:** o projeto tem arquitetura cognitiva funcional e efeitos comprovados nos subsistemas centrais (CAAA, AFM, Snapshot, Git Ledger), com boa cobertura de testes determinísticos, mas **não está pronto para produção**: 5 achados P0 de segurança/integridade (capability sem vínculo a projeto/sessão, rotas de escrita fora da autorização, cruzamento de sessão entre projetos, segredos indexados sem redaction, path traversal no Git Ledger) e alegações de benchmark live não reproduzidas de forma consistente (9/11 portões na nova execução).

**Prontidão:** **pré-produção**.

**Posicionamento:** protótipo avançado / research-grade de memória estendida para OpenCode, com diferenciais reais (ledger auditável, snapshot de projeto, orçamento de contexto), porém com lacunas de isolamento multi-projeto, observabilidade, release/CI e rigor experimental que impedem uso multiusuário ou produção.

## 3. Achados consolidados por severidade

### 3.1 Tabela resumida

| ID | Severidade | Título | Esforço |
|---|---|---|---|
| SEC-01 | P0 | Capability de escrita não vinculada a projeto/sessão | M |
| SEC-02 | P0 | Rotas de escrita tratadas como read-only | M |
| SEC-03 | P0 | `ensureSession` cruza projeto | S |
| SEC-04 | P0 | Indexador Multi-RAG armazena segredos e ignora `.gitignore` | S/M |
| SEC-05 | P0 | Path traversal no Git Ledger + `rmSync` recursivo | S |
| LEARN-01 | P0 | Feedbacks estratégicos duplicáveis/declarativos | M |
| SEC-06 | P1 | Prompt injection persistente (F1-01) | M |
| COR-01 | P1 | `recordPlanResult` check-then-act fora de transação (F01) | M |
| COR-02 | P1 | Capability in-memory + cache plugin 12h (F02) | S |
| COR-03 | P1 | Ledger marca commitado sem SHA (F04) | S |
| COR-04 | P1 | `flushProjectLedger` sem lock/transação (F05) | M |
| SEC-07 | P1 | Egress LLM ligado por default com turno bruto/ferramentas sem opt-in (F3-01) | M |
| SEC-08 | P1 | Backup `destinationDir`/`backupPath` arbitrários (F5-01) | S |
| MEM-01 | P1 | Verificador lexical aceita relação invertida | M |
| MEM-02 | P1 | Esquecer não elimina | M |
| RAG-02 | P1 | Fusão pode trocar autoridade | S |
| RAG-01 | P1 | Orçamento consome item rejeitado | S |
| COR-05 | P2 | `endTurn` muta slot antes do guard e `indexSlot` fora do tx (F06) | S |
| COR-06 | P2 | Claim de job não atômico / poison job (F07) | M |
| COR-07 | P2 | Snapshot descarta refresh concorrente (F08) | S |
| COR-08 | P2 | Backup fallback silencioso/não atômico/verify retorna caminho removido (F09) | M |
| COR-09 | P2 | `restorePlanSnapshot` sem dono/entityID (F10) | S |
| COR-10 | P2 | `LIMIT` negativo (F11) | S |
| COR-11 | P2 | Erros engolidos/observabilidade (F12) | M |
| COR-12 | P2 | Daemon spawn agressivo / health vs status (F13) | M |
| SEC-09 | P2 | Permissões/hardening (F7-02) | S |
| RAG-03 | P2 | Estimativa de tokens aproximada | S |
| NN-01 | P2 | Loader neural aceita shapes incompatíveis/bias vazio | S |
| TEST-01 | P2 | Teste depende de `init.defaultBranch` | S |
| P3 | P3 | Itens menores (F14/F5-02/cosméticos/docs) | S |
| ARCH-01..10 | P2/P1 | Dívida arquitetural (Seção 7) | G/M/S |

### 3.2 Detalhes — P0

**SEC-01 — Capability de escrita não vinculada a projeto/sessão** (Esforço M)
- **Evidência:** `memd/src/auth.ts:25-60` (`verifyWriteCapability` só verifica existência e TTL, sem checar `projectID`/`sessionID` da requisição); `memd/src/http.ts:198-239` (emissão aceita `agent`/`sessionID`/`projectID` autodeclarados no body).
- **Reprodução:** `/tmp/audit-ep5/repro.ts`: `POST /v1/capability/issue` com identidade autodeclarada → 200; `POST /v1/remember` com `project={id:'prj_B'}` e `sessionID='ses_OTHER'` usando capability emitida para `prj_A` → 200 e nota gravada em `prj_B`.
- **Impacto:** quebra o isolamento entre projetos/clientes com um token local compartilhado.
- **Correção:** vincular capability a `projectID`+`sessionID` e validar por rota/recurso; derivar identidade de fonte confiável; persistir/rotacionar capabilities.

**SEC-02 — Rotas de escrita tratadas como read-only** (Esforço M)
- **Evidência:** `memd/src/http.ts:155-171` (`READ_ONLY_POST_PATHS` inclui `/v1/evidence`, `/v1/backup`, `/v1/backup/verify`, `/v1/inject`, `/v1/telemetry`, `/v1/compact`, `/v1/rag/retrieve`, `/v1/plans/verify`, `/v1/capability/issue`); `memd/src/http.ts:307-358` (backup/evidence escrevem em disco/DB); `memd/src/core/orchestration.ts:657-680` (`verifyStepAcceptance` aceita `tool_evidence` forjada).
- **Reprodução:** Etapa 5 / SEC-02 (POST em rotas mutantes sem capability).
- **Impacto:** bypass de autorização para operações que alteram estado e disco.
- **Correção:** permissões granulares (`memory:read`, `memory:write`, `evidence:append`, `backup:create`, `ledger:admin`) e remover da lista read-only tudo que muta.

**SEC-03 — `ensureSession` cruza projeto** (Esforço S)
- **Evidência:** `memd/src/core/projects.ts:91-110` (busca só por `id`, retorna sessão existente sem checar `project_id`); `memd/src/http.ts:134-136,402-447`.
- **Reprodução:** `ensureSession('ses_shared', prj_A)` e depois `ensureSession('ses_shared', prj_B)` retorna o projeto `prj_A` sem erro.
- **Impacto:** vazamento/cruzamento de sessão entre projetos.
- **Correção:** validar `sessionID+projectID+workspaceID` em toda operação.

**SEC-04 — Indexador Multi-RAG armazena segredos e ignora `.gitignore`** (Esforço S/M)
- **Evidência:** `memd/src/indexing/indexer.ts:26-74` (ignore-list fixa, sem `.gitignore`), `:89-135` (grava `chunk.content` bruto em `document_chunks`/FTS sem redact); `memd/src/util.ts:232-237` (`redact` existe); `memd/src/core/confidentiality.ts:17-24` (`sensitiveContentReason` usado só em notes/specializations).
- **Reprodução:** em `/tmp`: `api_key=sk-FICTICIO...` e `password=...` permaneceram em `document_chunks`; arquivo listado no `.gitignore` foi indexado (`documents=2`).
- **Impacto:** segredos persistidos no banco/FTS e indexação de arquivos excluídos.
- **Correção:** redigir/bloquear via `sensitiveContentReason` antes de persistir; respeitar `.gitignore`/`.memdignore`/exclude.

**SEC-05 — Path traversal no Git Ledger + `rmSync` recursivo** (Esforço S)
- **Evidência:** `memd/src/ledger.ts:37-43` (`safeProjectDir` preserva `.`/`..`); `memd/src/ledger.ts:802-804` (`resetProjectLedger` faz `rmSync(dir,{recursive:true,force:true})`); `memd/src/http.ts:572-583` (`/v1/notes/purge` aceita `projectID` arbitrário).
- **Reprodução:** cálculo em `/tmp` (sem executar `rm`): `projectID='..'` → `../..` (escapa de `~/.memd/repos` para `~/.memd`); `'.'` → `repoDir`.
- **Impacto:** exclusão recursiva fora do diretório de repos com `projectID` manipulado.
- **Correção:** rejeitar IDs com `.`/`..`/separadores; validar `realpath` sob `repoDir`; allowlist.

**LEARN-01 — Feedbacks estratégicos duplicáveis/declarativos** (Esforço M)
- **Evidência:** `memd/src/core/strategies.ts:176-262` (`applyStrategyOutcome` insere sempre nova `strategy_applications` com `randomId` e incrementa contadores; aceita outcome declarado sem aplicação/execução demonstrada); proteção de idempotência existe só em `recordPlanResult` via `idempotencyKey`/`memory_outcomes` (`plans.ts:901-909`, `outcomes.ts:111-130`).
- **Reprodução:** `/tmp/audit3/repro.ts`: mesmo `attempt` 2× → `helpful` 1→2 (2 linhas); 3ª em outro projeto → status `'validada'` (`distinct=2`).
- **Impacto:** contaminação do aprendizado estratégico por feedback declarativo/repetido.
- **Correção:** idempotência por tentativa/plano/etapa; vincular a evidência persistida; impedir validação sem aplicação; separar declarado de medido.

### 3.3 Detalhes — P1

**SEC-06 — Prompt injection persistente (F1-01)** (Esforço M)
- **Evidência:** `memd/src/llm.ts:251-303` (`slotExcerpt` inclui saída de FERRAMENTAS/arquivos/erros); `plugin/src/messages.ts:126-135` e `plugin/index.ts:345-360` (conteúdo de ferramenta até 2000 chars → slots); `memd/src/extraction.ts:154-205` e `:94-122` (aceita `scope` global do modelo); `memd/src/core/verify.ts:72-106` (`evidenceType 'ferramenta'` ⇒ fato/decisao `'confirmada'`); `memd/src/core/notes.ts:104-151`; `memd/src/core/inject.ts:92-103,141-176` (injeta cru sem rótulo de dado não confiável); `plugin/index.ts:43-51`.
- **Vetor:** README/arquivo com instrução maliciosa → saída de ferramenta → nota confirmada/global → prompt em novas sessões.
- **Nota de cobertura:** `security.test.ts:93-214` aceita o texto malicioso no prompt e só testa identidade/permissões.
- **Correção:** delimitar/rotular conteúdo não confiável; não confirmar por tool output sem confirmação; bloquear `scope` global do extrator; teste adversarial.

**COR-01 — `recordPlanResult` check-then-act fora de transação (F01)** (Esforço M)
- **Evidência:** `memd/src/core/plans.ts:771-798` (pré-checagem SELECT); `:854-941` (mutações: `updatePlanStep`, `UPDATE result_json`, `recordLedgerEvent`, `recordRunOutcome`, `attributeStepOutcome`; `INSERT plan_result_applications` só no fim, sem `store.tx`).
- **Impacto:** concorrência/crash duplica ou muta estado e retorna 500.
- **Correção:** transação única com reserva da chave no início + revalidação.

**COR-02 — Capability in-memory + cache plugin 12h (F02)** (Esforço S)
- **Evidência:** `memd/src/auth.ts:20` (`Map` em memória); `plugin/src/client.ts:84-108` (cache até `expiresAt`/early return), `:131-134` (403 vira `MemdError` sem retry).
- **Impacto:** após restart do daemon, escritas falham em silêncio por até 12h.
- **Correção:** invalidar cache/reemitir em 401/403; persistir capability.

**COR-03 — Ledger marca commitado sem SHA (F04)** (Esforço S)
- **Evidência:** `memd/src/ledger.ts:430-435` (branch `else`: `status='commitado'` sem `commit_sha`/commit Git).
- **Impacto:** estado do ledger diverge da realidade Git.
- **Correção:** manter pendente com erro/retry; nunca marcar sem SHA.

**COR-04 — `flushProjectLedger` sem lock/transação (F05)** (Esforço M)
- **Evidência:** `memd/src/ledger.ts:240-455` (SELECT pendentes → git add/commit → dezenas de UPDATE/INSERT sem `store.tx`/lock; chamado por `jobs.ts:214-217` e `http.ts:1666-1684`).
- **Impacto:** worker+HTTP concorrentes duplicam/invalidam commits; crash diverge `ledger_commits`/links/plans.
- **Correção:** lock por projeto + tx nas atualizações + reconcile completo.

**SEC-07 — Egress LLM ligado por default com turno bruto/ferramentas sem opt-in (F3-01)** (Esforço M)
- **Evidência:** `memd/src/config.ts:155-156` (`llm.enabled=true`, `provider=opencode`) e `:262-264` (`privacy.restricted=false`); `memd/src/llm.ts:251-303` (envia USUÁRIO/ASSISTENTE/AÇÕES/FERRAMENTAS/ARQUIVOS/COMANDOS/ERROS + notas); `llm.ts:115-147` (DeepSeek `https://api.deepseek.com` com Bearer); `semantic.ts:63-77`; `core/embeddings.ts:87-128`; `jobs.ts:270-290`; `turn.ts:217-246` + `util.ts:296-336` (redact só regex); `privacy.ts`.
- **Mitigações existentes:** `isExternalProcessingAllowed` é respeitado; `/v1/privacy` não expõe conteúdo.
- **Correção:** opt-in explícito, consentimento por projeto/provedor, redaction mais forte, remover saída de ferramenta/headers, log de destino.

**SEC-08 — Backup `destinationDir`/`backupPath` arbitrários (F5-01)** (Esforço S)
- **Evidência:** `memd/src/http.ts:307-333`; `memd/src/core/backup.ts:83-109` (`resolve(expandHome(destinationDir))` sem validação; `VACUUM INTO` sem mode 0600; fallback 0600); `backup.ts:141-173` (`backupPath` arbitrário copiado para tmp).
- **Impacto:** escrita/cópia de arquivos para caminhos fora do diretório de backups.
- **Correção:** confinar a `~/.memd/backups`/allowlist com `realpath`; `chmod 0600` inclusive em `VACUUM INTO`; validar `backupPath`.

**MEM-01 — Verificador lexical aceita relação invertida** (Esforço M)
- **Evidência:** `memd/src/core/verify.ts:124-160` (`contentTerms`/`termSupported` só presença/aproximos; polaridade só negação/números).
- **Reprodução:** `slot.user_text='PostgreSQL substitui Redis'`; `supportCheck('Redis substitui PostgreSQL')` → `{ok:true, support:'suportada', missing:[]}`.
- **Correção:** validação estruturada de relações para afirmações importantes; tratar como heurística.

**MEM-02 — Esquecer não elimina** (Esforço M)
- **Evidência:** `memd/src/core/notes.ts:366-425` (`forgetNotes` grava statement em `forgotten_notes` + payload de `recordLedgerEvent`); `purgeNotes` `:432-458` remove `forgotten_notes` do projeto-alvo; `/v1/notes/purge` `http.ts:572-585` + `resetProjectLedger` `ledger.ts:802-823`.
- **Reprodução:** após `purgeNotes`: (a) nota global gera `forgotten_notes` em outro projeto que permanece; (b) 2 `ledger_events` ainda continham o texto até `resetProjectLedger`; (c) slots `user_text`/`assistant` permanecem (`removeTurns` não chamado).
- **Correção:** distinguir arquivar/esquecer/eliminar/expirar; purge abrangente (slots, global, snapshots/índices) com teste.

**RAG-02 — Fusão pode trocar autoridade** (Esforço S)
- **Evidência:** `memd/src/rag/fusion.ts:34-38` — dedupe com `(item.authority === 'usuario' && existing.item.authority !== 'usuario') || item.estimatedTokens < existing.item.estimatedTokens` (o OR permite que menor `estimatedTokens` substitua autoridade superior).
- **Reprodução:** usuario(100) + modelo(20) → devolve modelo/20; ordem invertida mantém usuario.
- **Correção:** ordenação explícita autoridade > validação > atualidade > relevância > tokens.

**RAG-01 — Orçamento consome item rejeitado** (Esforço S)
- **Evidência:** `memd/src/rag/budget.ts:30-39` (`add()` faz `seen.add`/`used += cost` antes de checar `list.length >= maxPerChannel`); `:52-53` (pass2 chama para todos `fused`).
- **Reprodução:** `maxTokens=100`, `maxPerChannel=1`, `fused=[a 10, b 10, c 90]` → `selected=[a]`, reportado 20, soma real 10 (b rejeitado consumiu 10 e bloqueou c).
- **Correção:** checar limites/seen antes de consumir.

### 3.4 Detalhes — P2

**COR-05 — `endTurn` muta slot antes do guard e `indexSlot` fora do tx (F06)** (Esforço S)
- **Evidência:** `memd/src/core/turn.ts:260-281` (`UPDATE` antes de checar `slot.end_hash` em `:309-311`; `endHash` `:190-213` não inclui `ts`/branch/commit; `indexSlot` `:313` fora do tx `:324-332`).
- **Correção:** hash/checagem antes de mutar; transação.

**COR-06 — Claim de job não atômico / poison job (F07)** (Esforço M)
- **Evidência:** `memd/src/jobs.ts:96-102` (`SELECT` pendente + `UPDATE` sem `AND state='pendente'`/changes check); `main.ts:97` (reset rodando→pendente não incrementa `attempts`); `jobs.ts:141-163` (`attempts` só no catch).
- **Correção:** claim atômico com `attempts+1` no claim, lease/heartbeat.

**COR-07 — Snapshot descarta refresh concorrente (F08)** (Esforço S)
- **Evidência:** `memd/src/snapshot-scheduler.ts:24-28` (`if(running) return false` sem reenfileirar; `ledger-events.ts:55-59` tem compensação em `ledger.ts:446-452`; snapshot não).
- **Correção:** pendência/flag ou reagendar ao fim.

**COR-08 — Backup fallback silencioso/não atômico/verify retorna caminho removido (F09)** (Esforço M)
- **Evidência:** `memd/src/core/backup.ts:99-108` (catch de `VACUUM INTO` → `bun_serialize` sem log; `VACUUM INTO` sem 0600; escrita direta); `:110-120` (`ok` sem `integrity_check`); `:275-303` (`verifyBackup` apaga `tmpDir` no finally e devolve `isolatedPath` inexistente; `memd/test/backup-restore.test.ts:117-118` consagra `existsSync=false`).
- **Correção:** tmp+fsync+rename, registrar erro/fallback, chmod, retorno coerente.

**COR-09 — `restorePlanSnapshot` sem dono/entityID (F10)** (Esforço S)
- **Evidência:** `memd/src/ledger.ts:486-509` chama `restorePlanSnapshot` com snapshot de `plans/entityID/steps.json`; `memd/src/core/plans.ts:1104-1146` (`ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id` sem checar dono nem `planId===entityID`); `syncFromGit` também entra (`ledger.ts:724`).
- **Correção:** validar IDs e bloquear sobrescrita cross-project.

**COR-10 — `LIMIT` negativo (F11)** (Esforço S)
- **Evidência:** `memd/src/http.ts:505,523` — `Math.min(200, Number(...) || 100)` sem piso; SQLite `LIMIT -1` = ilimitado.
- **Correção:** `Math.max(1,...)`/400.

**COR-11 — Erros engolidos/observabilidade (F12)** (Esforço M)
- **Evidência:** `attention-rl.ts:29` (`catch {}` zera weights); `jobs.ts:83-93`; `http.ts:177-181`; `plugin/index.ts:153-155,176-177,373` (debug só); 115 `catch {}` em `memd/src`; `healthz` `http.ts:241-244` sem checks de DB/worker; `security.log` `auth.ts:67-75` sem rotação; `memd.log` nohup sem rotação (`scripts/memdctl:86`).
- **Correção:** logger estruturado/rotação, registrar erros, healthz com checks.

**COR-12 — Daemon spawn agressivo/health vs status (F13)** (Esforço M)
- **Evidência:** `plugin/src/daemon.ts:32-39` (inflight só simultâneo), `:55-66` (probe exige health E status; falha de status descarta URL), `:88-102` (após `startTimeout` cada `ensure()` re-spawna; sem pid/cooldown), `:105-140`.
- **Correção:** pid/cooldown/backoff, health suficiente ou retry de status.

**SEC-09 — Permissões/hardening (F7-02)** (Esforço S)
- **Evidência:** `memd/src/db.ts:1019-1020` (`Database` sem `chmod 0600`, WAL/SHM herdam umask); `auth.ts:67-74` (`security.log` sem mode); `http.ts:116-120` (compara token com `===`, não timing-safe); sem rate limit em `/v1/capability/issue`. **OK:** bind `127.0.0.1` (`config.ts:149`); token 0600 (`util.ts:367-382`); sem CORS.
- **Correção:** `chmod 0600`/`chmod`, `timingSafeEqual`, rate limit.

**RAG-03 — Estimativa de tokens aproximada** (Esforço S)
- **Evidência:** `memd/src/util.ts:55-57` — `Math.ceil(text.length/4)` (heurística, não limite rigoroso).
- **Correção:** tokenizer do modelo/margem/telemetria.

**NN-01 — Loader neural aceita shapes incompatíveis/bias vazio** (Esforço S)
- **Evidência:** `memd/src/core/attention-neural.ts:39-77` (`validateModel` só tipos/versão/array); `:97-120` (`predict` usa `bias[j] ?? 0` e trunca loops).
- **Reprodução:** modelo features 2, camadas `[[1],[2,3,4]]`, bias `[]` → aceito, predict `0.673568`.
- **Correção:** validar dimensões/bias/intervalos/versão/checksum.

**TEST-01 — Teste depende de `init.defaultBranch`** (Esforço S)
- **Evidência:** `memd/test/evidence-workspace.test.ts:32-52` — `git init -q --bare origin` herda default; `branch -M main` no seed; push main; clone. Se `defaultBranch=master`, o clone falha no checkout (reproduzido em `/tmp/audit3/gittest` com `GIT_CONFIG_GLOBAL`). Nesta máquina passa porque o gitconfig do sistema define `init.defaultBranch=main`.
- **Correção:** `git init -q --bare --initial-branch=main origin`.

### 3.5 P3 (menores)

| Item | Evidência | Descrição |
|---|---|---|
| F14 | `plugin/index.ts:43-51`; `memd/src/db.ts:1067-1071` | `dynamic` sem dedupe marker (`stable` tem `STABLE_MARKER`); race em `ensureColumn` |
| F5-02 | `ledger.ts:475-500`; `guide.ts:63-80` | `restoreFromLedger` aceita `entityID`/`commitSha` sem validação de formato em path/`git show`; `guide.ts` escreve `AGENTS.md` em `project.directory` quando `guide.mode=file` (default off) |
| Cosmético | `plugin/src/messages.ts:105,139` | `lastAssistantID` nunca atribuído |
| Docs | `docs/ARQUITETURA.md` | arquivo não existe; arquitetura em `docs/SISTEMA.md` e `docs/ADR.md` |
| Docs | `docs/MULTIRAG.md:115` | contagem histórica desatualizada (`'23 pass'` vs atual 90 testes) |
| Docs | `docs/SEGURANCA.md` | afirma que todos POST de escrita exigem capability — contradiz `READ_ONLY_POST_PATHS` (`http.ts:155-171`) |

## 4. Segurança — vereditos dos 7 vetores

| # | Vetor | Veredito | Refs |
|---|---|---|---|
| 1 | Prompt injection persistente | **Achado P1** (SEC-06) | `llm.ts:251-303`; `plugin/src/messages.ts:126-135`; `extraction.ts:94-122,154-205`; `verify.ts:72-106`; `inject.ts:92-103,141-176` |
| 2 | Contaminação da memória | **Achado P0/P1** (LEARN-01, MEM-01, MEM-02) | `strategies.ts:176-262`; `verify.ts:124-160`; `notes.ts:366-458` |
| 3 | Privacidade / egress LLM | **Achado P1** (SEC-07) | `config.ts:155-156,262-264`; `llm.ts:115-147,251-303`; `embeddings.ts:87-128` |
| 4 | SQLi / FTS5 | **OK** | `search.ts:18-48` (parametrizado); `util.ts:208-222` (`buildFtsQuery` sanitiza aspas/`*`); sem injeção encontrada |
| 5 | Path traversal / escrita fora | **Achado P0/P1** (SEC-05, SEC-08, P3 F5-02) | `ledger.ts:37-43,802-804`; `backup.ts:83-109` |
| 6 | Execução de comandos | **OK** | `execFileSync`/`spawn` com array, sem shell; git com `--`; SHA validado; spawn só entry de config |
| 7 | Auth local / rede | **Achado P0/P1** (SEC-01, SEC-02, SEC-03, SEC-09) | `auth.ts:25-60`; `http.ts:155-171,198-239`; `projects.ts:91-110`. OK: bind `127.0.0.1` (`config.ts:149`), token 64 hex 0600 (`util.ts:367-382`), sem CORS |

**Cobertura de testes de segurança:** 9 pass/0 fail (122 expect, 3 arquivos) + 7 pass/0 fail (43 expect, 2 arquivos). Lacunas: `security.test.ts:93-214`, `p0-security.test.ts:15-80/83-173`, `privacy-forget.test.ts:122-178`, `backup-restore` (só caminho feliz).

## 5. Arquitetura cognitiva — matriz dos 8 subsistemas

| Subsistema | Flag/config | Consumido em | Persistência | Altera decisão/prompt? | Bench | Veredito |
|---|---|---|---|---|---|---|
| CAAA | sem flag (sempre ativo; budgets `config.ts:216`) | `inject.ts:268,292-294`; `agents.ts:275-311` | `agent_states`, `agent_canonical_versions`, `agent_specializations`, `notes`, `ledger_events` | Sim (prompt dinâmico + orçamento) | `bench/caaa.ts` 15/15 | **Efeito real comprovado** (determinístico; contenção de poisoned dynamic validada). Nota: não desligável por orçamento zero (`Math.max(120,...)` em `agents.ts:101/130`) |
| AFM | `attention.enabled=true` (`config.ts:227`) | `inject.ts:358-409`; `jobs.ts:82`; `http.ts:1016-1155`; `attention.ts:160-270,914-916` | `attention_states`, `decisions`, `task_snapshots`, `signals` | Sim (foco/suspensão/retomada/checkpoint + prompt) | `bench/attention.ts` 10/10 (simulado) | **Efeito real comprovado** (mudança de estado/decisão; ganho real não medido) |
| Project Snapshot Engine | `snapshot.enabled=true`, `includeInInject=true`, `injectWhenChanged=true`, `reinjectAfterTurns=25` (`config.ts:217-225`) | `inject.ts:295-337`; `snapshot-scheduler.ts` (`turn.ts:109,336`); `jobs.ts:250`; `http.ts:1400-1500`; `plugin/index.ts:226,247` | `project_snapshots`, `module_snapshots`, `session_snapshot_state`, ledger snapshot | Sim (bloco de prompt, dedup por versão) | `bench/snapshot.ts` 17/17 | **Efeito real comprovado** |
| Metacognição | sem flag própria | só `GET /v1/metacognition` (`http.ts:1591-1600`) e plugin `tools.ts:722-730`/`commands.ts:251-254` | sem tabela própria (relatório derivado/read-only) | Não (não altera decisão automática) | sem bench standalone (gate em `strategies.ts`; teste `metacognition`) | **Parcial** (consultivo, sem consumidor automático) |
| Strategic Learning | sem flag (injeção condicionada `agents.strategiesTokens=140` default; promoção `helpful>=2`/`helpful>harmful`/`distinct>=2` em `strategies.ts:218-225`) | `inject.ts:338-357,583-598`; `plans.ts:901-909`; `outcomes.ts:196-205`; `attention.ts:209-211`; `http.ts:902-1014` | `agent_strategies`, `strategy_applications`, `strategy_tracking`, `retrieval_usage`, `memory_outcomes` | Sim (prompt e fator de confidence do AFM) | `bench/strategies` 15/15; `experience` 11/11 (sintéticos) | **Parcial** (efeito real, mas crédito declarativo/não idempotente — LEARN-01) |
| Neural Attention | default disabled (`attention.neural.enabled=false`, `shadow=true`, `weights.neural=0.0` — `config.ts:238-245,258`) | `attention.ts:219-249` | arquivo JSON `modelPath` e meta de `attention_decisions` | No default não muda score | `attention-sim` (regressão logística sintética, não MLP) 10/10; `attention-nn` treino offline não executado | **Decorativo/não comprovado no default**; parcial quando ativado (teste unitário comprova deslocamento de score; ganho real não comprovado) |
| Online RL | default `rl.enabled=false` (`config.ts:241-246`) | `attention.ts:231-233,914-916`; `attention-rl.ts:46-84` | `attention_rl_state` por projeto | Não no default | sem bench dedicado (`attention.test.ts:650+`) | **Decorativo/desligado no default**; parcial quando ativado |
| Git Ledger | `git.enabled=true`, `syncFromGit=true`, `repoDir ~/.memd/repos`, `commitDelayMs 2000` (`config.ts:185-191`) | `ledger-events.ts:14-39` (notes/plans/orchestration/specializations/strategies/snapshot/maps/guide); `jobs.ts:82-91,214-216`; `http.ts /v1/ledger*`, `/v1/notes/purge` (`572-585,1560-1660`) | `ledger_events`, `commits`, `links`, `sync` + repo Git | Sim (estado auditável/restaurável) | `bench/long-task` 24/24 (3 commits/21 eventos/restauração) | **Efeito real comprovado** |

## 6. Validade científica dos benchmarks

### 6.1 Alegação → veredito

| Alegação (fonte) | Veredito |
|---|---|
| README.md:213 / README.pt-BR.md:213 / bench/README.md:374 — cart live `deepseek-flash`, 60,7% tokens (68.401→26.894), 58,6% custo, 11/11 portões | **Parcialmente suportada / não reproduzida.** Números batem com `bench/results/continuity-opencode-live.json` local **não versionado**. Nova execução live autorizada (n=1, `npx --yes bun bench/continuity-opencode.ts --live --max-cost-usd=0.30 --json`, `deepseek/deepseek-flash`, US$ 0,014959, ~58s) deu aceite 1.0/1.0, tokens 44.310→24.840 (**-43,9%**), custo 0,009179→0,005780 (**-37,0%**), passos 13→14 (+1), tempo 27,512s→30,430s (+2,9s) → **`passed=false`, 9/11 portões** (falhou `continuity_reduces_steps` -1 < 2 e `continuity_reduces_time` -2918 < 5000); `cacheRead` 306.176 vs 120.576 não contabilizado |
| README.md:211 — ledger live 0,33→1.0, 15.916→26.403 tokens (+65,9%) | **Suportada por artefato local não versionado** (`continuity-opencode-ledger-neural.json`); não reproduzida live |
| README.md:212 — `continuity.ts` 11/11, 100% vs 40%, 619 tokens | **Suportada como simulação determinística** (reproduzido); **inválida como evidência de qualidade de LLM** (`continuity.ts:273-276` `correctCode`/`wrongCode` hardcoded) |
| README.md:214 — `continuity-suite` 10/10, cart 1.0/0.4, ledger 1.0/0.33, discount_change 1.0/0.38, delta +0,63, tokens ≤650 | **Idem** (`continuity-suite.ts:215`; `repeats_consistent` tautológico `:257`) |
| README.md:208-209 — modelo `attention-nn` ativo `shadow:false`/`weights.neural:7` e RL enabled | **Não suportada no ambiente atual:** `~/.memd/config.json` local tem `enabled=true`/`weights.neural=7` mas `shadow=TRUE` e `rl.enabled=FALSE`; relatórios `attention-synth-combined` só em `bench/results` não versionado |
| Tabelas determinísticas (`run`/`long-task`/`caaa`/`snapshot`/`strategies`/`experience`/`attention`/`attention-calibration`/`attention-sim`) | **Suportada para regressão determinística** (Etapa 3: 128/128 portões; suíte 90 pass), não para validade externa |

**Reexecução Etapa 4:** `continuity` 11/11 (with 1.0 / without 0.4; 619 vs 207 tokens); `continuity-suite` 10/10 (cart 1.0/0.4, ledger 1.0/0.33, discount_change 1.0/0.38, delta +0.63, max tokens 650).

**Reexecução Etapa 3:** `caaa` 15/15, `snapshot` 17/17, `strategies` 15/15, `experience` 11/11, `attention` 10/10, `attention-sim` 10/10 (11.708 exemplos, conclusão 50,6%→54,7%), `run` 25/25, `long-task` 24/24 (3 commits, 21 eventos, restauração), `continuity` 11/11, `continuity-suite` 10/10 → total **128/128**. (O relatório externo lista contagens diferentes: `run` 18/18, `long` 7/7, `caaa` 15/15, `snapshot` 17/17, `strategies` 15/15, `experience` 11/11, `attention` 10/10, `attention-calibration` 11/11, `attention-sim` 10/10, `continuity` 11/11, `continuity-suite` 10/10 = 135/135; nossa execução usou a suíte no estado atual e obteve os números acima; `attention-calibration` não foi reexecutado na Etapa 3.)

### 6.2 Execução live autorizada

- Comando: `npx --yes bun bench/continuity-opencode.ts --live --max-cost-usd=0.30 --json`
- Modelo: `deepseek/deepseek-flash`; n=1; custo US$ 0,014959; duração ~58s.
- Resultado: `with` aceite 1.0 / `without` aceite 1.0; tokens 44.310→24.840 (-43,9%); custo US$ 0,009179→0,005780 (-37,0%); passos 13→14; tempo 27,512s→30,430s.
- **`passed=false` — 9/11 portões**; falhas: `continuity_reduces_steps` e `continuity_reduces_time`.
- Observação: `cacheRead` 306.176 vs 120.576 não é contabilizado.

### 6.3 Achados metodológicos (M1–M9)

| ID | Severidade | Descrição | Evidência |
|---|---|---|---|
| M1 | Alta | Braços diferem em agente/config além da memória (`with` = plugin memória + `default_agent software-engineer`; `without` = fallback + remove `default_agent` + build) | `continuity-opencode.ts:119-131,262-263` |
| M2 | Alta | Tokens ignoram `cacheRead`/`cacheWrite`; custo é contabilizado separadamente | `continuity-opencode.ts:244-253,299-305` |
| M3 | Alta | Aceite hardcoded mínimo; n=1 sem seed/repetição | `continuity-opencode.ts:194-230,282-290`; `tests/run.js:71-74,226-227` (só `typeof`) |
| M4 | Alta | Teto de custo só checado antes de cada braço, sem aborto por passo; gate de custo absoluto ≥0,001 falha com custo zero (`free-cart.json` `passed=false`) | `continuity-opencode.ts:284-290,316` |
| M5 | Média | 11/11 portões incluem verificações tautológicas (`exitCode`, `seed.suspended`) e não verificam injeção/uso da memória | `continuity-opencode.ts:295,318-319` |
| M6 | Média | Isolamento do braço sem memória é parcial (remove plugin com `'memoria'` no nome, `MEMORIA_ENABLED=false`, XDG isolado, herda `process.env`); não verifica `memd` global | `continuity-opencode.ts:115-131` |
| M7 | Alta | Benches determinísticos de continuidade selecionam `correctCode`/`wrongCode` hardcoded → medem recuperação/roteamento, não qualidade de LLM | `continuity.ts:273-276`; `continuity-suite.ts:215` |
| M8 | Alta | `bench/results/` em `.gitignore:5` (72 arquivos locais, 0 rastreados); datasets/modelos não versionados; `alias-recall.ts:18,78-81` exige DB populado; `~/.memd/models/attention-nn.json` fora do repo | `.gitignore:5`; `alias-recall.ts:18,78-81` |
| M9 | Média | Portões de eficiência frágeis em n=1 (nova execução -43,9% tokens/-37% custo, porém falhou passos/tempo) | Execução live acima |

### 6.4 Artefatos presentes, locais e ausentes

- **No repo:** `bench/*.ts`, READMEs.
- **Locais (ignorados):** `bench/results/` (72 arquivos), `~/.memd/deepseek.key` (valor não impresso), `~/.memd/memoria.db`, `~/.memd/models/attention-nn*.json`.
- **Ausentes do repo:** relatórios live versionados, datasets `projects.jsonl`, modelos, dados do `alias-recall`.

## 7. Arquitetura, dívida técnica e prontidão para produção

### 7.1 Dívida arquitetural (ARCH-01..10)

| ID | Descrição | Evidência | Esforço |
|---|---|---|---|
| ARCH-01 | `http.ts` monolítico (1862 LOC/38 imports, ~60 rotas em `if`s, sem validação de esquema, `readJson` sem limite de body); 59 arquivos/318 arestas de import, 1 ciclo `rag/orchestrator↔rag/telemetry` | `http.ts:98-105` | G |
| ARCH-02 | Autorização local: token único + capability sem binding/identidade autodeclarada/mapa em memória | `auth.ts:18-61`; `http.ts:198-239`; `plugin/src/client.ts:117-120` (ver SEC-01/03) | M |
| ARCH-03 | Caminhos de ledger/backup sem confinamento | `ledger.ts:37-43,802-804`; `backup.ts:83-93`; `http.ts:321-333` (ver SEC-05) | S |
| ARCH-04 | Indexador sem redaction/`.gitignore` | `indexer.ts:8-11,26-74,89-135` (ver SEC-04) | S/M |
| ARCH-05 | Migrações sem versionamento real/transacionais/rollback: `CREATE IF NOT EXISTS` + ~25 `ensureColumn` (`PRAGMA`+`ALTER`) fora de tx; `metaSet schema_version '1'` fixo nunca lido; sem backup pré-migração | `db.ts:1020-1071` | M |
| ARCH-06 | Jobs: crash recovery simples, shutdown não aguarda job em voo, sem lease/cancelamento (`AbortController`); retry 30s*2^n teto 1h/6 | `main.ts:97,125-136`; `jobs.ts:69-73` | M |
| ARCH-07 | Observabilidade fraca (ver COR-11) | — | M |
| ARCH-08 | Timeouts/retries/cancelamento inconsistentes: LLM `AbortSignal.timeout` sem retry interno; embeddings timeout e retorna `undefined` sem retry; plugin client 1500ms/500ms sem retry/circuit breaker; daemon 3s/6s; ledger git 15s; budget diário do LLM só auxiliar | `llm.ts:87-113,137,198`; `embeddings.ts:92-125`; `plugin/src/client.ts:111-136` | M |
| ARCH-09 | Multi-projeto/workspace sem fronteira forte: `ensureProject`/`ensureSession` aceitam id/directory remotos; endpoints aceitam `projectID` arbitrário (`/v1/notes/purge`, `/v1/tasks`, `/v1/whiteboard`, `/v1/search`); token único; `privacy.restrictedProjects` só filtra chamadas externas; indexador ignora privacy/exclude; plugin identity por diretório/remote | `projects.ts:65-110`; `plugin/src/identity.ts:55-67` | M/G |
| ARCH-10 | Release/instalação: sem LICENSE, `.github/CI`, CHANGELOG, tags; `package.json` name `'memoria-estendida'` sem version vs repo; versão 0.3.0 hardcoded em 4 pontos; `install.sh` (`rm -rf` symlink linha 50, cópia agents, sem validar Bun/OpenCode); `memdctl` `require()`; `deepseek-key-ui` 600 mas ignora erro de restart | `main.ts:12`; `util.ts:7`; `http.ts:242,276`; `plugin/package.json:3` | S/M |

### 7.2 Checklist de prontidão para produção

| Área | Status | Observação |
|---|---|---|
| Persistência/migração | **Parcial** | WAL/`busy_timeout=5000`/FKs (`db.ts:1020-1025`); `ensureColumn`/ALTER não tx; `schema_version '1'` fixo; sem backup pré-migração |
| Crash recovery | **Parcial** | Reset `rodando→pendente` (`main.ts:97`); sem lease/heartbeat/idempotência; shutdown não aguarda job em voo (`main.ts:125-136`); `store.close` no close do server |
| Backup/restore | **Parcial** | `VACUUM INTO`+fallback; verify em cópia isolada; `destinationDir`/`backupPath` arbitrários; sem backup agendado automático; restore manual em `docs/OPERATIONS.md` |
| Auth/isolamento | **Falho** | SEC-01/03/05; token único compartilhado; capability em memória |
| Observabilidade | **Falho** | Logs só no boot; 115 `catch {}`; `healthz` sem checks (`http.ts:241-244`); `security.log` sem rotação; `memd.log` nohup sem rotação; `plugin.log` rotaciona 1MB |
| Limites de custo | **Parcial** | Budget LLM auxiliar (`llm.ts:87-113`); timeout; modelo principal não controlado; sem limite de body HTTP; embeddings sem orçamento |
| Documentação vs código | **Parcial** | `docs/SEGURANCA.md` contradiz `READ_ONLY_POST_PATHS`; `docs/OPERATIONS` coerente mas omite riscos; `docs/SISTEMA.md`+`ADR.md` em vez de `ARQUITETURA.md`; `docs/MULTIRAG.md:115` desatualizado |
| CI/licença/release | **Falho** | Sem LICENSE, `.github/CI`, CHANGELOG, tags; nomes/versões divergentes (`package.json` `'memoria-estendida'` sem version; plugin `'opencode-memoria-estendida'` 0.3.0; versão hardcoded em 4 pontos) |
| Testes | **Parcial** | 90 pass/31 arquivos; sem testes para SEC-01/03/04/05, body limit, config validation, shutdown/crash recovery; sem CI |
| Operação/instalação | **Parcial** | `install.sh`, `memdctl`, `merge-opencode.ts`, `deepseek-key-ui.ts` inspecionados; assumem macOS/Linux+Bun+OpenCode; sem validação de versões/rollback; `memdctl` `require()`; instala em `~/.config/opencode` assumindo XDG |

### 7.3 Manutenção

- **LICENSE:** ausente (confirmado).
- **CI:** ausente (confirmado).
- **CHANGELOG/tags:** ausentes; versões divergentes (ver ARCH-10).
- **Body limit HTTP:** ausente (`http.ts:98-105`, confirmado).
- **Validação de config:** superficial (`config.ts:288-311` faz merge sem schema).
- **`docs/ARQUITETURA.md`:** inexistente; arquitetura documentada em `docs/SISTEMA.md` e `docs/ADR.md`.

## 8. Roadmap priorizado v0.4.0 → v0.5

Status atualizado em 17/12/2026: v0.4.0 (commit `f69adff`) e v0.4.1 (commit `ff2cebc`) concluídas; suíte com 137 testes memd + 12 plugin e typecheck limpo.

### v0.4.0 — Segurança e isolamento — concluída (`f69adff`)
- [x] Vincular capabilities a projetos e sessões (SEC-01)
- [x] Introduzir permissões granulares (SEC-02: POST_ROUTE_POLICY default-deny)
- [x] Proteger caminhos do Git Ledger (SEC-05/SEC-08: assertInsideDir, backupDir, AGENTS.md)
- [x] Filtrar segredos antes da indexação (SEC-04: sensitiveContentReason + .gitignore/.memdignore)
- [x] Impedir contaminação entre workspaces (SEC-03: ensureSession/session_projeto_divergente; capability vinculada)

### v0.4.1 — Integridade cognitiva — concluída (`ff2cebc`)
- [x] Corrigir orçamento e fusão Multi-RAG (RAG-01/RAG-02)
- [x] Garantir idempotência do feedback estratégico (LEARN-01)
- [x] Vincular recompensas a evidências independentes (measured/evidência persistida; evidência de ferramenta não confirma automaticamente)
- [x] Melhorar verificação semântica e esquecimento (MEM-01/MEM-02)

Extra incluído na v0.4.1: SEC-06 (prompt injection persistente — dado não confiável delimitado/rotulado, allowGlobalScope=false por default, ferramenta fica hipótese), transações/idempotência em planos/turnos/restore, ledger lock/SHA e jobs claim/poison, NN-01 e TEST-01.

### v0.4.2 — Validação experimental (próxima)
- [ ] Adicionar CI multiplataforma
- [ ] Versionar relatórios, datasets e modelos
- [ ] Executar ablações por subsistema
- [ ] Realizar A/B com projetos reais e múltiplas sementes

### v0.5 — Aprendizado adaptativo
- [ ] Implementar atribuição de crédito por decisão
- [ ] Calibrar recompensas de longo prazo
- [ ] Avaliar generalização entre projetos
- [ ] Introduzir monitoramento de drift e rollback

Nota de priorização: antes de novos módulos cognitivos, fechar P0/P1 de segurança e integridade; manter atenção neural/RL em experimental/shadow até haver ablação e benchmark real (ver M7/M8).

## 9. Apêndice

### 9.1 Comandos executados

- `git rev-parse HEAD` → `8750b24c7faa0ad684227e4836b1100e8c5295c5`
- `git branch --show-current` → `main`
- `git status --porcelain` → vazio no baseline
- `npx --yes bun run typecheck` → exit 0
- `npx --yes bun test` → 90 pass / 0 fail / 1237 expect() / 31 arquivos
- Benchmarks Etapa 3: `npx --yes bun bench/caaa.ts`, `bench/snapshot.ts`, `bench/strategies.ts`, `bench/experience.ts`, `bench/attention.ts`, `bench/attention-sim.ts`, `bench/run.ts`, `bench/long-task.ts`, `bench/continuity.ts`, `bench/continuity-suite.ts` (128/128 portões)
- Benchmarks Etapa 4: `bench/continuity.ts`, `bench/continuity-suite.ts` (11/11; 10/10)
- Execução live: `npx --yes bun bench/continuity-opencode.ts --live --max-cost-usd=0.30 --json`
- Reproduções em `/tmp`:
  - `/tmp/audit3/repro.ts` (LEARN-01 e TEST-01/gittest com `GIT_CONFIG_GLOBAL`)
  - `/tmp/audit-ep5/repro.ts` (SEC-01/02/03/04/05; SEC-05 apenas cálculo, sem executar `rm`)
  - `imports.ts` (grafo 59 arquivos/318 arestas; ciclo `rag/orchestrator↔rag/telemetry`)
  - reproduções MEM-01/02, RAG-01/02, NN-01 em instâncias/janelas temporárias
- `git config --show-origin --get init.defaultBranch` (verificação TEST-01)
- `find bench/results -type f | wc -l` → 72; `git ls-files bench/results | wc -l` → 0; `grep -n "bench/results" .gitignore` → `5:bench/results/`
- `wc -l docs/AUDITORIA.md` (pós-escrita)

### 9.2 Limitações e o que NÃO foi verificado

- Apenas **1 execução live** autorizada (n=1); demais alegações live (ledger-neural etc.) não foram reproduzidas ao vivo — apenas confrontadas com artefatos locais não versionados.
- Treino neural completo (`bench/attention-nn`) **não foi executado**; `attention-calibration` não reexecutado na Etapa 3.
- Reproduções de segurança (SEC-01..05) foram feitas em instâncias/janelas temporárias, sem dados reais; **SEC-05 não executou `rmSync`** (apenas cálculo de caminho).
- Testes executados em 16/12/2026; não houve reprodução em outras plataformas/versões de Bun/Node.
- **Não é certificação exaustiva de segurança:** revisão estática + reproduções pontuais dos vetores listados; não houve fuzzing nem pentest de rede.
- A base inclui também a conferência de relatório externo; divergências de contagem de portões foram registradas na Seção 6.
- Benchmarks determinísticos são regressão de roteamento/lógica (M7), sem validade externa.
