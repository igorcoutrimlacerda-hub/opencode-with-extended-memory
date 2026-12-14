# Memória Estendida para Agentes de Vibe Coding — v0.3

Implementação da arquitetura **Memória Estendida v0.3** para o OpenCode: um plugin fino (`plugin/`) e um serviço local de memória (`memd/`) em SQLite + FTS5, com injeção determinística, proveniência verificável, consolidação em segundo plano e benchmark com portões.

O sistema é **local, monousuário e sem dependência obrigatória de LLM**: o extrator determinístico mantém preferências, decisões, restrições e comandos vivos mesmo quando o modelo auxiliar está indisponível. Quando disponível, o modelo auxiliar (`deepseek-v4.1-flash-free`) propõe notas, tarefas e lições, mas toda proposta passa pelo verificador determinístico (a evidência precisa existir literalmente no turno registrado).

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
| `/memoria buscar <termo>` | busca notas e turnos (FTS5, opcionalmente híbrida) |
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

A saída dos comandos é entregue como mensagem sintética na sessão (não dispara o modelo).

### Ferramentas expostas ao agente

- `memory_search` — busca notas verificadas, hipóteses e turnos anteriores.
- `memory_remember` — grava nota durável explícita.
- `memory_forget` — lista candidatos; só remove com `confirm=true` e IDs.
- `memory_task` — lista, cria ou atualiza tarefas do projeto.
- `memory_board` — lê, grava ou limpa o quadro de trabalho durável.
- `memory_status` — estado e métricas (opcionalmente `verbose`).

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

`~/.memd/config.json` (serviço): `llm`, `sleep`, `injection` (orçamentos de tokens), `embeddings` (`hash`/`off`), `reflection.enabled` (padrão `false`), `guide.mode` (`off`/`file`/`instructions`), `triggers`, `exclude`.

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
BUN_BE_BUN=1 "$CLI" bench/run.ts         # benchmark com portões (A–E)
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
bench/               benchmark A–E e fixture de longo horizonte
scripts/             install.sh, memdctl, merge-opencode.ts
docs/                operação e ADR
```

## Limitações conhecidas

- Sem backfill: sessões anteriores à instalação não são importadas.
- O modelo auxiliar gratuito pode responder `429` (limite de uso). Nesse caso o `memd` marca `llm_state` com backoff exponencial (até 1 h), descarta a tentativa no `discard_log` e continua operando com o extrator determinístico.
- Embeddings são hashing local determinístico (512 dims) para busca híbrida opcional; não há modelo de embeddings externo.
- `session.usage.recorded` não faz parte do union público de eventos do OpenCode 2.5.1; o plugin assina `session.step.ended` (modelo principal) e o `memd` registra suas próprias chamadas auxiliares.
- O `opencode.json` precisa ser JSON estrito (o instalador não interpreta JSONC com comentários; ele faz backup `.bak` antes de alterar).
- Sem verificação contra o servidor MCP/embeddings externos: o escopo é local e monousuário.
