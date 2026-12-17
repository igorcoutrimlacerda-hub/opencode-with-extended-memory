# Segurança e fronteiras de confiança (P0)

> **Idioma:** [Português](SEGURANCA.md) | [English](en/SEGURANCA.md)

Controles implementados para impedir que memória, arquivos sincronizados ou agentes não autorizados ampliem privilégios.

## 1. Fronteira de escrita por ator

- **Agente escritor canônico:** apenas o agente primário com nome exato `software-engineer` pode escrever memória/planos. Nomes desconhecidos/aliases não recebem autoridade por normalização de contexto.
- **Capability de sessão:** o plugin solicita `POST /v1/capability/issue` com `{ sessionID, agent, projectID }` apenas para sessão primária do Software Engineer. O daemon recusa emissão para subagentes (`parentID`), para `builder`/`planner` ou qualquer agente diferente de `software-engineer`.
- **Matriz de rotas POST (default-deny):** `memd/src/http.ts` mantém `POST_ROUTE_POLICY` explícita. Todo `POST` fora da matriz recebe `403 rota_post_nao_permitida` (com auditoria), sem executar handler.
  - `public-auth`: `POST /v1/capability/issue` exige bearer + `projectID`/`sessionID` válidos (ver seção de emissão) e não exige capability prévia.
  - `read` (bearer, sem capability; contexto/leitura): apenas `POST /v1/inject` e `POST /v1/search`.
  - `scoped` (bearer + `x-memd-capability` vinculada a projeto/sessão, TTL 12h, com permissão da rota): `/v1/evidence` exige `evidence:append` e escopo `project-session` (corpo com `projectID`/`sessionID` iguais à capability, sessão existente no projeto e `tool`/`status` válidos); `/v1/backup` e `/v1/backup/verify` exigem `backup:create`; `/v1/notes/purge` exige `notes:purge` **e** `ledger:admin`; `/v1/ledger/commit`, `/v1/ledger/pull` e `/v1/ledger/restore` exigem `ledger:admin`; `/v1/plans/*` (inclui `/v1/plans/verify`), `/v1/remember`, `/v1/turn/*`, `/v1/attention`, `/v1/telemetry`, `/v1/compact`, `/v1/rag/*`, `/v1/notes/*` (restore/archive/forget), `/v1/tasks`, `/v1/episodes/*`, `/v1/checklist/*`, `/v1/whiteboard`, `/v1/sleep/run`, `/v1/aliases/backfill`, `/v1/guide/refresh`, `/v1/revalidate`, `/v1/graph/rebuild`, `/v1/embeddings/refresh`, `/v1/map/refresh`, `/v1/snapshot/refresh`, `/v1/strategies/*`, `/v1/agent/specializations/*` e `/v1/focus/*` exigem `memory:write` com escopo coerente (`project-session` quando projeto+sessão são obrigatórios; `project` quando só o projeto é informado).
  - Capability sem a permissão exigida → `403 capability_permissao_negada`; projeto/sessão divergentes ou escopo ausente → `403 capability_escopo_invalido`; ausência de capability → `403 escrita_nao_autorizada`.
  - `GET` continua exigindo apenas o bearer token; `/healthz` é a única exceção sem bearer.
- **Plugin e CLI:** o plugin emite capability vinculada à sessão primária `software-engineer` (`projectID` + `sessionID`) e envia `x-memd-capability`; telemetria, evidência de ferramentas e atenção só são enviadas para sessões escritoras com capability válida. O `scripts/memdctl` emite capability com `sessionID` e `projectID` extraído do corpo.
- **Plugin:** ferramentas de escrita (`memory_remember`, `memory_forget`, `memory_task` escrita, `memory_board` escrita, `memory_plan` escrita, `memory_map refresh`, `memory_specialization promote/demote`) verificam o agente da sessão e recusam Builder/Planner/agentes desconhecidos antes de chamar o daemon. Subagentes e agentes não canônicos recebem apenas injeção de contexto read-only e não registram turnos.
- **Auditoria:** emissões/negações de capability e escritas negadas são gravadas em `~/.memd/security.log` (JSONL).

> Limitação honesta: plugin e comandos shell rodam sob o mesmo usuário do sistema; isolamento forte contra shell malicioso exige sandbox de processo/SO. Os controles acima fecham o caminho normal de ferramentas/rotas HTTP e impedem escalada por agente desconhecido/subagente; a defesa em profundidade contra execução arbitrária de shell depende de restringir `shell` no OpenCode ou sandbox externo.

## 2. Sincronização bidirecional SQLite/Git validada

`syncFromGit` não importa mais snapshots diretamente. Antes de gravar:

- exige `scope = "projeto"` (arquivo manual não pode promover a `global` nem pular a camada de especialização aprovada);
- exige `type` válido e `evidence` não vazia;
- rejeita `valid = 0` (remoção/arquivamento só por API auditada);
- rejeita afirmação presente em `forgotten_notes` (não revive nota esquecida);
- preserva notas arquivadas (`archived = 1`) e impede reaproveitar ID de outro projeto;
- rebaixa `status = "confirmada"` para hipótese se `evidence_type` não for `usuario` ou `teste`;
- marca a origem como `source = "sync"`;
- planos importados exigem `planId` coerente com a pasta e `steps` em formato válido;
- rejeições geram `discard_log` com `reason = sync_rejected` e não ficam em loop de retry.

## 3. Confidencialidade na promoção entre projetos

- `sensitiveContentReason` detecta padrões determinísticos de segredos/credenciais (chave privada, `sk-...`, tokens GitHub/AWS/Slack/Google, `Bearer`, atribuições de senha/token/api_key, credenciais em URL).
- `promoteSpecialization` recusa `conteudo_sensivel_na_especializacao`, registra `note.specialization.blocked` no ledger e não expõe o conteúdo no evento.
- `specializationCandidates` exclui notas sensíveis.
- `saveVerifiedNote` recusa `scope = "global"` com conteúdo sensível (`conteudo_sensivel_global`).

## Verificação

- `memd/test/p0-security.test.ts`: capability/rotas HTTP + `security.log`, `syncFromGit` adversarial (global forjado, esquecida, arquivada, tipo inválido, edição válida), bloqueio de segredos na promoção/global.
- `memd/test/v040-security.test.ts`: SEC-01 (capability vinculada a projeto/sessão e permissões) e SEC-02 (matriz de rotas POST, default-deny, permissões por rota, evidência/backup/telemetria/compact/rag/plans/notes/ledger sem capability → 403, cross-project → 403, rotas `read` com bearer → 200).
- `memd/test/security.test.ts`: permissões canônicas, injeção de memória como dado, isolamento entre projetos/papéis.
- `plugin/test/plugin.test.ts`: ferramentas de escrita funcionam para Software Engineer e negam subagente.


## Limites de dados e destinos de processamento

- `GET /v1/privacy` descreve os destinos externos configurados (serviço OpenCode, API DeepSeek ou embeddings compatíveis) e os tipos de dados enviados, sem expor chaves nem conteúdo de notas/turnos. O modelo principal é controlado pelo OpenCode e não é chamado diretamente pelo `memd`.
- `privacy.restricted = true` bloqueia globalmente chamadas externas do `memd`; `privacy.restrictedProjects` restringe por projeto. O modo restrito também ignora jobs pendentes de extração, aliases e embeddings semânticos; a extração determinística e o hash local continuam disponíveis.
- Esquecimento ambíguo nunca remove automaticamente: exige IDs confirmados. Notas globais esquecidas são marcadas em todos os projetos para impedir reimportação automática; a restauração explícita por `/v1/notes/restore` é distinta do `syncFromGit`.
