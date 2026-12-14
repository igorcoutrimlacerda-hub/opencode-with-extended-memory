# Benchmark — Memória Estendida v0.3

```bash
CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.5.1-arm64/opencode-cli"
BUN_BE_BUN=1 "$CLI" bench/run.ts          # relatório legível; código de saída 1 se algum portão falhar
BUN_BE_BUN=1 "$CLI" bench/run.ts --json   # relatório completo em JSON
```

O benchmark roda inteiramente em um diretório temporário (`MEMD_HOME` próprio), sem tocar `~/.memd`, e **sem o modelo auxiliar** (`llm.enabled = false`): ele mede os componentes determinísticos da arquitetura, que são a base de segurança do sistema.

Fixture (`fixture.ts`): 36 turnos em 3 sessões, com 8 fatos plantados (preferências, restrições, decisões, comandos) no meio de ruído; uma sessão de perguntas separada para a injeção dinâmica.

## Suítes e portões

| Suíte | O que mede | Portões |
| --- | --- | --- |
| **A** — Recall de longo horizonte | após ingerir os 36 turnos, `searchNotes` com a pergunta de cada fato recupera uma nota que contém o fato | `recall@5 ≥ 0.90` |
| **B** — Injeção A/B | com orçamentos estáveis zerados (forçando o adendo dinâmico), `/v1/turn/start` + `inject` por pergunta; compara com a linha de base sem memória | cobertura com memória `≥ 0.80`; sem memória `≤ 0.10` |
| **C** — Precisão do verificador | 8 propostas válidas (evidência literal) e 8 inventadas contra um turno real; `saveVerifiedNote` | precisão `≥ 0.95`; recall `≥ 0.90`; falsos positivos `≤ 1` |
| **D** — Cache e orçamento | 10 turnos na mesma sessão chamando `inject`; hash do bloco estável, tokens estáveis e dinâmicos | hashes distintos `≤ 1`; tokens estáveis `≤ 1200`; dinâmicos `≤ dynamicTokens (2000)` |
| **E** — Portão do checklist | candidato criado, duas confirmações adicionais e depois 5 falhas consecutivas | ativo após 1 `≤ 0`; após 2 `≤ 0`; após 3 `≥ 1`; aposentado após falhas |

## Justificativa dos portões

- **A/B**: uma memória que não devolve fatos antigos em 5 resultados ou que não os coloca no prompt não paga o custo de injeção. Como o extrator determinístico é de alta precisão, a expectativa é 1,0; os portões dão margem para variações de tokenização/idioma.
- **C**: o verificador é a barreira contra alucinação do modelo auxiliar; aceitar evidência fabricada é falha grave (por isso o teto de 1 falso positivo é conservador, mas a precisão exigida é ≥ 0,95). Recall 1,0 é esperado para evidência literal.
- **D**: o bloco estável precisa ser byte a byte idêntico entre chamadas da mesma sessão para não invalidar o cache do prompt; os orçamentos de tokens são os da configuração padrão.
- **E**: garante que regras aprendidas não entram no prompt sem confirmação independente e saem quando não reduzem falhas.

## Resultado de referência (v0.3.0)

```
Benchmark memória estendida v0.3 — PASSOU
Fixture: 36 turnos · 8 fatos plantados

A. Recall de longo horizonte            recall@5 = 1 (8/8)
B. Injeção A/B                          cobertura = 1 (8/8) · linha de base = 0
C. Precisão do verificador              precisão = 1 · recall = 1 · falsos positivos = 0
D. Estabilidade do prefixo              hashes = 1 · estáveis ≤ 276 tokens · dinâmicos = 0
E. Portão do checklist                  ativo após 3 = 1 · aposentado após falhas = sim
```

Observação: a suíte B mede a presença do fato no texto injetado, não a qualidade da resposta do modelo; testes com o modelo principal e o auxiliar ficam fora do harness offline porque dependem de cota e de um provedor configurado (o `memd` registra tokens/cache/custo em `model_calls` para acompanhamento real via `/memoria stats`).
