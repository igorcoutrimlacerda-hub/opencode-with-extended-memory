# Operação — Memória Estendida v0.3

## Arquivos e locais

| Caminho | Papel |
| --- | --- |
| `~/.memd/memoria.db` | banco SQLite em WAL (fonte de verdade) |
| `~/.memd/token` | segredo local (Bearer) com permissão `600` |
| `~/.memd/service.json` | descritor do daemon: URL, porta, pid, versão, db |
| `~/.memd/config.json` | configuração do serviço |
| `~/.memd/memd.log` | saída do daemon (stdout/stderr) |
| `~/.memd/plugin.log` | trilha de diagnóstico do plugin (rotação em 1 MB) |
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

- `injection.*Tokens`: orçamentos do bloco estável (`preferenceTokens`, `projectTokens`, `taskTokens`) e do adendo (`dynamicTokens`, `whiteboardTokens`). Aumentar o estável reduz o dinamismo, mas aumenta o prefixo cacheável.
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
| memória não injeta, mas tools funcionam | `~/.memd/plugin.log` deve mostrar `context inject ...`; verifique `inject` em `memoria.json` e se a sessão é subagente (`parentID` é ignorado). |
| notas não aparecem após um turno | veja `discard_log`; o turno pode não ter padrão determinístico e o LLM pode estar em 429 (`llm.blockedUntil`). |
| crescimento de `pendingJobs` | aguarde o backoff ou desligue `llm.enabled`; reinicie o daemon. |
| erro de JSON no instalador | normalize `~/.config/opencode/opencode.json` (JSON estrito) e rode `./scripts/install.sh` de novo. |
