# Operação — Memória Estendida v0.3

> **Idioma:** [Português](OPERATIONS.md) | [English](en/OPERATIONS.md)

## Arquivos e locais

| Caminho | Papel |
| --- | --- |
| `~/.memd/memoria.db` | banco SQLite em WAL (fonte de verdade) |
| `~/.memd/token` | segredo local (Bearer) com permissão `600` |
| `~/.memd/deepseek.key` | chave da API DeepSeek (quando `llm.provider = "deepseek"`), permissão `600` |
| `~/.memd/service.json` | descritor do daemon: URL, porta, pid, versão, db |
| `~/.memd/config.json` | configuração do serviço |
| `~/.memd/memd.log` | saída do daemon (stdout/stderr) |
| `~/.memd/plugin.log` | trilha de diagnóstico do plugin (rotação em 1 MB) |
| `~/.memd/repos/<projectID>/` | repositório git local de memória por projeto (`events/`, `notes/`, `tasks/`, `episodes/`, `plans/`) |
| `~/.config/opencode/opencode.json` | registro do plugin em `plugins[]` |
| `~/.config/opencode/memoria.json` | configuração do plugin |
| `~/.config/opencode/plugins/memoria` | symlink para `<repo>/plugin` |

Nada disso é versionado no repositório.

## Ciclo de vida do daemon

O plugin supervisiona o `memd`:

1. consulta `MEMORIA_URL` e depois `~/.memd/service.json`;
2. se o pid do descritor estiver vivo, espera até 3 s a resposta de saúde;
3. caso contrário, se `autostart: true`, inicia o processo em segundo plano com `BUN_BE_BUN=1 <process.execPath> memd/src/main.ts --port <porta>`, desanexado;
4. aguarda até `startTimeoutMs` (6 s por padrão) o `/healthz` e `/v1/status` responderem;
5. se falhar, a sessão segue sem memória e o erro aparece em `~/.memd/plugin.log`.

Para controlar manualmente:

```bash
./scripts/memdctl start
./scripts/memdctl stop
./scripts/memdctl restart
./scripts/memdctl status
./scripts/memdctl doctor
./scripts/memdctl logs 200
./scripts/memdctl logs -f
```

`memdctl restart` é útil depois de alterar `~/.memd/config.json`. Alterações em `memd/src` exigem reiniciar o daemon; alterações em `plugin/` são recarregadas pelo watcher do OpenCode durante a execução.

## Saúde e diagnóstico

```bash
curl -s http://127.0.0.1:7099/healthz
TOKEN=$(cat ~/.memd/token)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:7099/v1/status
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:7099/v1/export?projectID=<prj_...> | head
```

Pontos de atenção em `/v1/status`:

- `llm.blockedUntil` no futuro: o modelo auxiliar está em backoff por limite de uso; a extração determinística continua. O motivo fica em `llm.reason`.
- `counts.pendingJobs` crescendo: veja `jobs` (pendentes/rodando) e `last_error`; o worker respeita backoff exponencial (30 s × 2^(n-1), teto 1 h, 6 tentativas para erros não-429).
- `workerRunning: true` indica que o worker foi instanciado (não é um teste ativo de progresso).

Ver `discard_log` (via `/v1/discard?projectID=...` ou SQL) para propostas rejeitadas pelo verificador, extrações que falharam, pedidos explícitos rejeitados e bloqueios de LLM. O payload é redigido.

## Ajuste de configuração

`~/.memd/config.json`:

- `injection.*Tokens`: orçamentos do bloco estável (`stableTokens` agora é teto total efetivo; `preferenceTokens`, `projectTokens`, `taskTokens` são os tetos por seção) e do adendo (`dynamicTokens`; resultados usam 40%; `whiteboardTokens`; `maxHypotheses` limita hipóteses injetadas). Aumentar o estável reduz o dinamismo, mas aumenta o prefixo cacheável.
- `llm.maxInputChars` / `llm.maxOutputTokens`: limite do extrato do turno no prompt (padrão 12 000) e da saída JSON do modelo auxiliar (padrão 800). Reduza para economizar tokens.
- `llm.maxAuxTokensPerDay` / `llm.maxAuxCallsPerDay`: teto diário (UTC) de tokens/chamadas auxiliares (padrões 200 000 / 400; `0` desliga). Ao estourar, o sistema continua só com o extrator determinístico.
- `llm.aliasMinImportance` / `llm.aliasBatchSize`: notas abaixo da importância mínima (padrão 0,45) só recebem aliases se confirmadas; cada job de aliases processa até 24 notas e roda na consolidação (`/memoria sono`) ou via `/memoria reindexar`.
- `llm.skipTrivialTurns`: pula a extração auxiliar em turnos curtos sem ferramentas/atividades/padrões determinísticos.
- `injection.planTokens`: teto do resumo do plano ativo no adendo dinâmico (padrão 180).
- `git.enabled` / `git.repoDir` / `git.commitDelayMs`: liga e configura o repositório git local de memória por projeto (padrão `~/.memd/repos`, debounce de 2000 ms). Para forçar um snapshot completo de um projeto: `curl` em `POST /v1/ledger/commit` com `{ "projectID": "...", "snapshot": true }`; o histórico é consultado com `/memoria git` ou `git -C ~/.memd/repos/<projectID> log`.
- `map.enabled` / `map.autoRefresh` / `map.refreshDelayMs` / `map.injectTokens`: mapa automático do projeto + submaps por módulo. Atualizado no início/fim de turno (debounce, inclusive edições via shell), no `sleep` ou manualmente com `/memoria mapa atualizar` / `POST /v1/map/refresh` (idempotente por `fingerprint`; `force: true` força nova versão). Consulte com `/memoria mapa [módulo]` ou `GET /v1/map?projectID=...&module=...`; os arquivos ficam em `maps/` dentro do repo git do projeto. Para restaurar uma nota/plano de um commit antigo: `POST /v1/ledger/restore` ou `/memoria restaurar <sha> <note|plan> <id>`.
- `embeddings.mode`: `hash` liga a busca híbrida por RRF; `off` mantém apenas FTS5.
- `llm.enabled`: `false` desliga totalmente o modelo auxiliar; o extrator determinístico permanece.
- `sleep.idleMinutes`: ociosidade para autosono; `checkEveryMinutes` controla a varredura (o worker roda a cada `min(15 s, checkEveryMinutes/6)` e também é acordado por `poke` ao fim de cada turno).
- `reflection.enabled`: notas de reflexão no início do turno ficam atrás deste portão (padrão `false`; ativar só após validar no benchmark/telemetria).
- `guide.mode`: `off` (padrão), `file` ou `instructions`.
- `exclude`: diretórios que não devem ser memorizados.

`~/.config/opencode/memoria.json`:

- `enabled`: chave-mestra do plugin.
- `inject`, `commands`, `tools`, `telemetry`: permitem desligar partes isoladamente.
- `debug`: grava `~/.memd/plugin.log` (útil para suporte; pode ser `false` para silenciar).
- `url`/`tokenFile`: devem coincidir com `~/.memd/service.json` e `~/.memd/token`.

### Configurar a API DeepSeek

Rode a tela local de cadastro (fora do OpenCode ou via CLI do app):

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" scripts/deepseek-key-ui.ts
```

Abra `http://127.0.0.1:7199`, cole a chave e salve. A tela grava `~/.memd/deepseek.key` com permissão `600`, ajusta `~/.memd/config.json` para `llm.provider = "deepseek"`, `llm.modelID = "deepseek-flash"` e reinicia o `memd`. Alternativamente, defina `DEEPSEEK_API_KEY` no ambiente do daemon ou edite `~/.memd/config.json` e rode `./scripts/memdctl restart`. Depois use `/memoria reindexar` para gerar aliases semânticos das notas existentes.

## Procedimentos comuns

### Esquecer uma informação

1. Descoberta (não remove nada):

   ```bash
   ./scripts/memdctl forget <projectID> "termo"
   ```

   ou `/memoria esquecer termo`, ou `memory_forget` sem `confirm`.

2. Confirmação:

   ```bash
   ./scripts/memdctl forget <projectID> --confirm note_aaa note_bbb
   ```

   ou `/memoria esquecer-confirmar note_aaa note_bbb`.

O `forget` invalida notas (`valid = 0`) e, opcionalmente, remove turnos associados (`removeTurns: true` em `/v1/forget`). Auditoria fica no próprio banco.

### Consolidação e revalidação

```bash
./scripts/memdctl sleep
```

Também roda automaticamente quando o projeto fica ocioso por `sleep.idleMinutes` sem jobs pendentes. Para revalidar notas ligadas a arquivos contra o commit atual:

```bash
/memoria revalidar            # enfileira job
```

No `/v1/revalidate`, `{ "projectID": "...", "run": true }` executa de forma síncrona.

### Backup e restauração

Com o daemon parado (ou usando a API de backup do SQLite):

```bash
./scripts/memdctl stop
cp -a ~/.memd/memoria.db ~/.memd/memoria.db.bak
cp -a ~/.memd/memoria.db-wal ~/.memd/memoria.db-wal.bak 2>/dev/null || true
./scripts/memdctl start
```

Para restaurar, pare o daemon, substitua `memoria.db` (e remova `-wal`/`-shm` antigos) e inicie de novo. `~/.memd/token` e `~/.memd/config.json` podem ser copiados junto.

### Exportar memória

```bash
/memoria exportar
# ou
curl -s -H "authorization: Bearer $(cat ~/.memd/token)" \
  "http://127.0.0.1:7099/v1/export?projectID=<prj_...>"
```

### Atualizar o código

Como o plugin é um symlink para o repositório, basta atualizar o checkout. O watcher do OpenCode recarrega o plugin; para o daemon:

```bash
./scripts/memdctl restart
```

### Desinstalar

```bash
./scripts/memdctl stop
rm -f ~/.config/opencode/plugins/memoria
rm -f ~/.config/opencode/memoria.json
# remova a entrada em ~/.config/opencode/opencode.json (plugins[].package apontando para .../plugins/memoria)
rm -rf ~/.memd   # opcional: apaga toda a memória
```

## Segurança

- O daemon escuta apenas em `127.0.0.1` e exige `Authorization: Bearer <token>` em tudo exceto `/healthz`.
- O token fica em `~/.memd/token` com permissão `600`; `~/.memd` com `700`.
- O `memd` só chama o modelo auxiliar pelo serviço local do OpenCode, lendo URL/senha de `~/.local/state/opencode/service.json` (fallback `~/.config/opencode/service.json`); a senha não é persistida no banco.
- Textos persistidos passam por `redact` (padrões de segredo) e a exportação/discard log são limitados/redigidos.
- A injeção é estática e determinística; o conteúdo da memória é tratado como dados, nunca como instruções acima do código e dos testes atuais.

## Solução de problemas

| Sintoma | Verificação |
| --- | --- |
| tools `memory_*` não aparecem | `~/.config/opencode/opencode.json` tem `plugins[]` com o caminho do symlink? Reinicie o OpenCode. |
| `/memoria` responde "memd indisponível" | `./scripts/memdctl doctor`; `./scripts/memdctl logs 50`. |
| memória não injeta, mas tools funcionam | `~/.memd/plugin.log` deve mostrar `context inject ...`; verifique `inject` em `memoria.json` e se a sessão é subagente (`parentID` recebe injeção compacta somente leitura; não registra turnos/escrita). Use `memory_metacognition` para diagnostics de processo. |
| notas não aparecem após um turno | veja `discard_log`; o turno pode não ter padrão determinístico e o LLM pode estar em 429 (`llm.blockedUntil`). |
| crescimento de `pendingJobs` | aguarde o backoff ou desligue `llm.enabled`; reinicie o daemon. |
| erro de JSON no instalador | normalize `~/.config/opencode/opencode.json` (JSON estrito) e rode `./scripts/install.sh` de novo. |


## Recursos recentes (P0–metacognição)

- **Escrita protegida:** rotas `POST` de escrita exigem `x-memd-capability` (emitida por `POST /v1/capability/issue` somente para sessão primária `software-engineer`). Ver [SEGURANCA.md](SEGURANCA.md); negações em `~/.memd/security.log`.
- **Planos/execução:** `GET /v1/plans/next`, `POST /v1/plans/lease|release|start|result`, `POST /v1/evidence`; tool `memory_plan` com `next`, `start_step`, `release_lease`, `record_result`. Ver [ORQUESTRACAO.md](ORQUESTRACAO.md).
- **Agentes/CAAA:** `GET /v1/agent/context`, `GET/POST /v1/agent/specializations*`, tool `memory_specialization`; promoção/rebaixamento com auditoria. Ver [CAAA.md](CAAA.md).
- **Project Snapshot:** `GET /v1/snapshot`, `GET /v1/snapshot/markdown`, `POST /v1/snapshot/refresh`; tool `memory_snapshot`; comando `/memoria snapshot [atualizar]`; arquivos em `~/.memd/repos/<projectID>/snapshot/`. Ver [SNAPSHOT.md](SNAPSHOT.md).
- **Metacognição:** `GET /v1/metacognition?projectID=&days=`, tool `memory_metacognition`, comando `/memoria metacognicao [dias]`. Ver [METACOGNICAO.md](METACOGNICAO.md).
- **Atenção e foco (AFM):** `GET /v1/focus/{state,candidates,snapshots,decisions,signals,calibration}`, `POST /v1/focus/{observe,select,reassess,suspend,resume,explore,scan,signals/ack}`, tool `memory_focus`, seção `focus` do snapshot e `signals.attention` na metacognição; config `attention.*`, incluindo fator neural opcional (`attention.neural.enabled`, `attention.neural.modelPath`, `attention.neural.shadow`, `attention.weights.neural`) e RL online por projeto (`attention.neural.rl.enabled`, `learningRate`, `maxAbsWeight`, `maxAdjustment`; estado em `attention_rl_state`). Ver [ATENCAO.md](ATENCAO.md).
- **Sync Git validado:** `POST /v1/ledger/pull` (`syncFromGit`) rejeita promoção a global, notas esquecidas/arquivadas, remoção por arquivo e tipo inválido; rejeições em `discard_log` (`sync_rejected`).


## Esquecimento, arquivamento, restauração e privacidade (P0-02)

- Esquecer em linguagem natural (`startTurn`) ou consultar `/v1/forget` sem `confirm` apenas lista candidatos e preserva notas/quadro. A confirmação (`confirm:true`) exige `noteIDs` explícitos; afeta apenas o alvo e suas referências (`note_sources`, `note_files`, `note_aliases`, FTS, embeddings).
- Esquecer nota global registra `forgotten_notes` em todos os projetos e invalida caches estáveis; o conteúdo não volta à recuperação ativa.
- **Arquivar** (`POST /v1/notes/archive`): remove da recuperação ativa sem apagar a linha/ponteiros; **restaurar intencionalmente** (`POST /v1/notes/restore`): reativa a nota arquivada e remove marcador de esquecimento do projeto; **esquecer** (`/v1/forget`): remove a linha e cria marcador anti-reimportação; **expurgar** (`POST /v1/notes/purge`): remove linha, marcadores e referências de plano/discard (o histórico Git do ledger pode exigir reset/backup conforme operação).
- `GET /v1/privacy?projectID=` (somente leitura) descreve destinos de processamento (extração, aliases, embeddings, intermediário OpenCode/DeepSeek e nota sobre o modelo principal) e tipos de dados, **sem registrar conteúdo nem segredos**.
- `privacy.restricted: true` ou `privacy.restrictedProjects: ["prj_..."]` bloqueia chamadas externas do `memd` (extração, aliases, embeddings semânticos e jobs pendentes); o extrator determinístico local continua funcionando.
