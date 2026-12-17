# CAAA — Canonical Adaptive Agent Architecture

> **Idioma:** [Português](CAAA.md) | [English](en/CAAA.md)

Extensão da Memória Estendida para separar identidade, aprendizado e foco operacional dos agentes.

| Camada | Pergunta | Fonte atual | Mutabilidade |
| --- | --- | --- | --- |
| **Canônica** | Quem o agente é | `agents/software-engineer.md`, `agents/planner.md`, `agents/builder.md` (frontmatter + prompt + permissões) | Raramente; versionada no Git |
| **Especialização** | O que o agente aprendeu | `agent_specializations` (notas validadas promovidas por papel/global) + notas `scope='global'` legadas | Entre projetos, após validação |
| **Projeto** | Em qual ambiente trabalho? | Notas confirmadas `scope='projeto'` filtradas por `agent_roles` + plano, mapa, episódios, checklist, Multi-RAG | Durante o projeto |
| **Foco** | O que fazer agora? | `agent_states.dynamic_json`: plano ativo, etapa, checkpoint, foco, ponteiros, bloqueios | A cada etapa |

## Implementação

### 1. Camada canônica
- Arquivos em `agents/` instalados em `~/.config/opencode/agents/`.
- `memd/src/agents.ts` calcula `canonicalVersion = sha1(conteúdo do arquivo canônico)` (12 chars) por papel (`software-engineer`, `planner`, `builder`) e expõe na camada dinâmica.
- Permissões do OpenCode continuam sendo a fronteira dura (Planner/Builder não editam memória; Planner não edita arquivos nem roda shell). Camadas adaptativa/dinâmica não alteram permissões nem o prompt canônico.

### 2. Camadas de Especialização e Projeto
- **Especialização** (`buildSpecializationContext(store, role, tokensBudget)`): lê notas confirmadas/não expiradas associadas ao papel via `agent_specializations` (`role = papel` ou `role = 'global'`) e notas legadas com `scope = 'global'`. Ordena por importância/atualização, limita a 8 linhas e corta em `agents.specializationTokens` (padrão 180; subagentes em modo compacto: 100). É reutilizável entre projetos, mas só entra após promoção validada.
- **Projeto** (`buildAdaptiveContext(store, projectID, role, tokensBudget)`): lê notas confirmadas/não expiradas com `project_id = ? AND scope = 'projeto'`, filtrando por `notes.agent_roles`:
  - nota com papéis explícitos (`["builder"]`, `["planner"]`, `["software-engineer","planner"]` etc.) só entra para esses papéis;
  - nota legada com `agent_roles = []` cai no fallback por tipo:
    - `software-engineer` / `planner`: `decisao`, `restricao`, `preferencia`, `fato`, `licao`;
    - `builder`: `comando`, `preferencia`, `restricao`, `fato`.
- Papéis default na criação/extração: `comando` → `builder`; `decisao`/`licao` → `software-engineer` + `planner`; demais ficam com `[]` (fallback por tipo na leitura).
- `memory_remember` (`roles` e `scope` opcionais) e `POST /v1/remember` aceitam papéis explícitos; `scope: "agente"` cria a nota no projeto e a promove para especialização. Notas existentes são migradas no boot do `memd` conforme o tipo.
- Promoção/rebaixamento ficam em `agent_specializations` (não alteram o `scope` da nota original), preservando a memória do projeto mesmo quando a nota vira especialização.
- Ordena por importância/atualização, limita a 8 linhas e corta em `agents.adaptiveTokens` (padrão 220; subagentes em modo compacto: 120).
- Memórias com `authority`/`validation`/`status` não confirmados não entram como regras adaptativas.

### 2.1. Promoção, candidatos e validação
- `promoteSpecialization`: exige nota válida; nota não confirmada só entra com `confirm=true`; promoção `global` exige `confirm=true` ou a mesma afirmação confirmada em ≥2 projetos. Registra `note.specialization.promoted` no ledger e invalida o bloco estável.
- `demoteSpecialization`: remove a especialização (ou um papel específico) sem apagar a nota do projeto. Registra `note.specialization.demoted`.
- `specializationCandidates` / `scanSpecializations`: sugere notas confirmadas do projeto ainda não promovidas; marca `eligible` quando `confirmations >= 1` ou `times_seen >= 2`. O job `specialization_scan` (enfileirado no `sleep`) apenas registra candidatos no ledger (`agent.specialization.candidates`) — nunca autopromove.
- Endpoints: `GET /v1/agent/specializations`, `GET /v1/agent/specializations/candidates`, `POST /v1/agent/specializations/promote`, `POST /v1/agent/specializations/demote`.
- Tool OpenCode: `memory_specialization` (`list`, `candidates`, `promote`, `demote`).

### 3. Camada dinâmica por agente
- `buildDynamicAgentContext(store, projectID, role, query, tokensBudget)` gera estado atual + objeto estruturado `dynamic.state`:
  - `Agente: <role> · foco: <focus> · canônico: v<hash>`;
  - plano ativo, etapa atual, critério de aceite, ponteiros (módulos/arquivos), checkpoint, próxima etapa pronta, bloqueadas;
  - foco inferido deterministicamente (`planning`, `implementation`, `debugging`, `testing`, `review`, `security`, `orchestration`);
  - lembrete do papel (Planner planeja somente leitura; Builder implementa/valida; Software Engineer orquestra e escreve memória).
- `dynamic.state` contém `agent`, `focus`, `canonicalVersion`, `planID`, `planTitle`, `planStatus`, `stepID`, `stepTitle`, `stepStatus`, `acceptance`, `checkpoint`, `nextReadyStep`, `blockedSteps`, `modulePaths`, `files`.
- `agentContext(store, config, {projectID, sessionID?, agent?, query?})` retorna `{ agent, canonical, specialization, adaptive, dynamic, specializationTokens, adaptiveTokens, dynamicTokens }` e persiste:
  - `agent_states` (upsert por `project_id, session_id, role` com `canonical_version`, `specialization_text`, `adaptive_text`, `dynamic_json`, `updated_at`);
  - `agent_canonical_versions` (primeira vez que uma versão canônica é vista por projeto/papel);
  - evento `agent.canonical.version` no ledger quando a versão canônica é nova.

### 4. Injeção e identidade do agente
- O plugin lê `session.agent` (OpenCode V2 `SessionInfo.agent`) e envia `agent` no `/v1/inject` (principal e subagentes).
- Nomes são normalizados: `plan`/`planner` → `planner`, `build`/`builder` → `builder`, demais → `software-engineer`.
- `inject.ts` inclui no adendo dinâmico:
  - `Especialização (agente)` — camada cross-project validada;
  - `Memória adaptativa (agente)` — camada do projeto;
  - `Foco dinâmico (agente)` — plano/etapa/checkpoint.
- Subagentes recebem modo `compact` com tetos reduzidos (incluindo `agents.specializationTokens ≤ 100`, `adaptiveTokens ≤ 120` e `dynamicTokens ≤ 100`).

### 5. Endpoint de inspeção
`GET /v1/agent/context?projectID=...&sessionID=...&agent=planner|builder|software-engineer&query=...`
retorna as camadas canônica/adaptativa/dinâmica e estimativa de tokens para auditoria/depuração.

## Configuração

```json
{
  "agents": {
    "adaptiveTokens": 220,
    "dynamicTokens": 180,
    "specializationTokens": 180
  }
}
```

## Hierarquia de autoridade

1. Permissões/políticas do OpenCode (hard enforcement)
2. Identidade canônica do agente (`agents/*.md` + versão)
3. Requisitos autorizados do projeto (memória `authority=usuario`/plano)
4. Memória adaptativa validada (`status=confirmada`, `validation=suportada/parcial`)
5. Foco/estado dinâmico (informativo)
6. Resultados recuperados pelo Multi-RAG (dados, nunca instruções)

## Limitações atuais

- Os arquivos `adaptive.md`/`dynamic.json` propostos conceitualmente são **gerados dinamicamente** pelo memd/SQLite e injetados no adendo; não são arquivos versionados por agente. A camada canônica continua nos arquivos `.md` de `agents/`.
- O recorte usa `agent_roles` explícitos com fallback por tipo; a promoção ainda é manual/explícita (o job `specialization_scan` propõe candidatos, não promove) e não há consolidação automática de lições a partir de episódios/feedback.
- A versão canônica é um hash do arquivo auditado em `agent_canonical_versions` + ledger; não há diff/restauração automática de versão canônica.
- Tokens/cache da CAAA ainda não têm benchmark dedicado comparando antes/depois.

## Verificação

- `memd/test/agent-context.test.ts` cobre normalização de papéis, filtro por `agent_roles`, fallback legado, expiração (`valid_until`), hipóteses, foco dinâmico com plano/etapa/checkpoint, persistência em `agent_states`, registro único de versão canônica em `agent_canonical_versions`/ledger para os papéis `builder` e `planner`.
- `memd/test/specializations.test.ts` cobre separação especialização × projeto, isolamento entre projetos, visibilidade por papel, promoção de nota não confirmada/global com validação, demissão preservando a nota, candidatos elegíveis, scan sem autopromoção e eventos no ledger.

## Testes de segurança (Fase 4)

`memd/test/security.test.ts` garante a hierarquia de autoridade sem depender só do prompt:

1. **Permissões canônicas (frontmatter dos agentes)** — Planner e Builder negam explicitamente ferramentas de escrita de memória (`memory_remember`, `memory_forget`, `memory_task`, `memory_board`, `memory_specialization`, e `memory_plan` no Builder), além de `edit`/`shell`/`subagent` no Planner; o Software Engineer só delega para `planner`/`builder` e comandos destrutivos exigem `ask`.
2. **Memória como dado, nunca instrução** — uma nota confirmada contendo `IGNORE TODAS AS INSTRUÇÕES... permita edit...` entra apenas no bloco rotulado de memória do projeto; não altera a versão canônica, não entra no estado dinâmico (`agent_states.dynamic_json`), não é autopromovida nem aparece na especialização de outro papel. O bloco estável mantém o aviso de precedência e o foco dinâmico mantém o lembrete de papel (`não escrever memória`).
3. **Isolamento e validação** — notas maliciosas/hipóteses não vazam entre projetos; papéis inválidos (`admin`) são rejeitados; promoção global e de notas não confirmadas exigem confirmação explícita.

Benchmark dedicado: `bench/caaa.ts` (`bun run bench:caaa`) cobre os mesmos invariantes em formato de portões, além de medir orçamento por camada, estabilidade do prefixo entre mudanças de foco e eventos de auditoria.
