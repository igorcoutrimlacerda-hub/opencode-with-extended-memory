# Metacognição determinística

> **Idioma:** [Português](METACOGNICAO.md) | [English](en/METACOGNICAO.md)

Camada de avaliação do **processo de trabalho**, derivada exclusivamente de dados verificáveis do SQLite — sem chamadas a LLM e sem alterar identidade canônica, permissões ou promover especializações automaticamente.

## O que mede (`memd/src/metacognition.ts`)

| Sinal | Fonte | Métricas |
| --- | --- | --- |
| `plans` | `plans`, `plan_steps`, `plan_runs` | planos por status, etapas concluídas/bloqueadas, runs por estado, máximo de ciclos sem progresso |
| `attempts` | `plan_step_attempts` | total, falhas, sucesso/falha, tentativas médias por etapa, máximo por etapa, etapas com falha e no limite de 3 |
| `tools` | `tool_evidence`, git do projeto | eventos, erros, taxa de erro, execuções de teste, testes falhos, status do último teste amarrado ao commit/working tree |
| `models` | `model_calls`, orçamento auxiliar | chamadas primárias/auxiliares, tokens, cache read/write, taxa de cache, custo, latência média, uso do orçamento diário auxiliar |
| `rag` | `rag_channel_stats`, `rag_feedback` | canais, seleções/tokens, feedback útil por canal, canais com baixa utilidade |
| `memory` | `notes`, `episodes`, `checklist`, `agent_specializations` | notas confirmadas/hipóteses, episódios consolidados, checklist, especializações ativas, candidatos elegíveis |
| `tasks` | `tasks` | abertas/concluídas/descartadas e idade da mais antiga |
| `errors` | `slots.errors_json` | ocorrências de erro e erros recorrentes (>= 2 ocorrências) |

## Recomendações determinísticas

`recommendations` são geradas por regras explícitas com severidade `high`, `warn` ou `info`, sempre com `evidence` numérica:

- `replanejar_bloqueio` — etapa/run bloqueado ou 5 ciclos sem progresso;
- `revisar_tentativas` — falhas relevantes ou etapa no limite de 3 tentativas;
- `reexecutar_testes` — última evidência de teste falhou, está `stale`, `unverified` ou ausente no commit atual;
- `orcamento_auxiliar` — tokens/chamadas auxiliares >= 80% do limite diário;
- `cache_baixo` — cache hit rate < 20% com >= 5 chamadas;
- `revisar_rag` — canais com baixa utilidade (< 50% com >= 3 feedbacks) ou poucos feedbacks com uso relevante;
- `revisar_especializacoes` — há candidatos elegíveis; **apenas sugere**, promoção continua explícita;
- `erro_recorrente` — mesmo erro aparece >= 2 vezes no período;
- `definir_plano` — sem plano ativo e com tarefas abertas.

## API, tool e comando

- **HTTP:** `GET /v1/metacognition?projectID=...&days=30` → `{ report, text, tokens }`.
- **Tool OpenCode:** `memory_metacognition` (`days?`, `verbose?`) — somente leitura para todos os papéis.
- **Comando:** `/memoria metacognicao [dias]`.
- `report.hash` é determinístico para o mesmo estado/período; `renderMetacognitionText` respeita orçamento de tokens (padrão 260).

## Aprendizado com resultados reais (outcomes)

O sistema agora relaciona as memórias efetivamente colocadas no prompt com o resultado das etapas:

- **`retrieval_usage`**: registrado pelo `/v1/inject` por `(project_id, session_id, slot_id)` (deduplicado/merge), guardando `note_ids`, `checklist_ids` e o `step_id` ativo no momento. Só entram IDs que foram de fato incluídos no adendo.
- **`memory_outcomes`**: criado no `recordPlanResult` para cada tentativa, ligando a etapa/resultado (`completed|failed|blocked`) às memórias recuperadas desde o início da tentativa/etapa.
- **`memory_utility`**: contadores por projeto/entidade (`helpful` em sucesso, `harmful` em falha, `neutral` em bloqueio) com `score = (helpful - harmful) / total` limitado a [-1, 1].
- **Sinais na metacognição**: `signals.learning` com contagem de outcomes, notas atribuídas, `topHelpful`, `topHarmful`, `harmfulCandidates` (>= 2 falhas e mais falhas que sucessos) e `usefulCandidates` (>= 2 sucessos e mais sucessos que falhas).
- **Recomendação**: `revisar_memoria_utilidade` (warn) quando há notas associadas a falhas recorrentes, sempre com o alerta de que **correlação não prova causalidade**.
- **API:** `GET /v1/memory/utility?projectID=...&limit=50` retorna `{ utility, outcomes }` para inspeção.
- **Segurança/limites:** a atribuição é apenas evidência de processo; não altera notas, status, importância, identidade canônica nem promove/rebaixa especializações automaticamente. A nota só muda por ação explícita via `memory_remember`/`memory_forget`/`memory_specialization`/aprovação do usuário.
- **Exposição ≠ uso demonstrado ≠ resultado (notas e checklists):** `retrieval_usage` registra apenas **exposição** (o que entrou no adendo). **Uso demonstrado** é evidência explícita de aplicação (ex.: `checklist.applications` / itens declarados como aplicados na tentativa); para notas, estar exposta ao prompt não prova uso. **Resultado** fica em `memory_outcomes`/`memory_utility` (correlação entre exposição e desfecho). Antes de qualquer promoção ou aposentadoria (checklist, especialização, estratégia), avaliar uso demonstrado + resultado em evidências distintas; **correlação não prova causalidade** e nenhum desses sinais promove ou aposenta automaticamente.
- **Verificação:** `memd/test/outcomes.test.ts` cobre dedup de retrieval, atribuição sucesso/falha, utilidade, `GET /v1/memory/utility` (via lista), sinal `learning`, recomendação e ausência de mutação das notas.

## Estratégias validadas

`applyStrategyOutcome` alimenta `agent_strategies`/`strategy_applications`; `signals.learning.strategies` traz `validated`, `candidates`, `topValidated` e `weakCandidates`, e a recomendação `revisar_estrategias` alerta quando uma estratégia tem >= 2 falhas e falhas >= sucessos. A injeção inclui `Estratégias recomendadas` (orçamento `agents.strategiesTokens`, padrão 140), mas recomendação/`retrieval_usage` não geram crédito: só a estratégia declarada pelo Software Engineer em `appliedStrategyIDs` no `record_result` recebe outcome, após a etapa ser aceita; o funil `recommended → selected → applied → verified` fica em `strategy_tracking` e reenvio idempotente não duplica crédito. Detalhes em [ESTRATEGIAS.md](ESTRATEGIAS.md).

## Segurança e limites

- Somente leitura: não modifica planos, notas, especializações nem permissões.
- Não substitui validação: recomendações apontam evidências; decisões continuam com o Software Engineer/usuário.
- Não é autoavaliação do modelo: os sinais vêm de banco, git, ferramentas executadas e telemetria real.
- Ainda não há execução automática de ações sugeridas nem benchmark de qualidade das recomendações — próximos passos naturais.

## Verificação

- `memd/test/metacognition.test.ts`: agrega planos/tentativas/ferramentas/modelos/RAG/memória/tarefas/erros, gera recomendações esperadas com evidências, hash determinístico, texto dentro do orçamento, endpoint HTTP e confirma que especializações não são alteradas.
- `memd/test/outcomes.test.ts`: atribuição memória→resultado, `memory_utility`, sinal `learning` e recomendação sem mutação.
