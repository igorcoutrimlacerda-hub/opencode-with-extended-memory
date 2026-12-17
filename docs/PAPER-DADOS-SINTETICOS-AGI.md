# O poder dos dados sintéticos para uma AGI operacional baseada em poucos dados reais

> **Idioma:** [Português](PAPER-DADOS-SINTETICOS-AGI.md) | [English](en/PAPER-DADOS-SINTETICOS-AGI.md)

**Documento ensaístico-técnico — versão 1.0**

## Resumo

Dados sintéticos podem funcionar como **multiplicador de experiência e de avaliação** para arquiteturas cognitivas operacionais: permitem gerar cobertura, cenários raros, trajetórias contrafactuais e ambientes de teste a custo marginal baixo e sem risco direto. Mas eles não substituem dados reais nem verificação: "poucos dados reais" são valiosos justamente como **sementes, âncoras, critérios ocultos e holdout independente**. Este paper estrutura essa tese e a confronta com evidência empírica do projeto `memd` (Attention & Focus Manager + fator neural de atenção). O caso empírico é deliberadamente sóbrio: um modelo neural 10→24→1 (289 parâmetros, offline, hoje em `shadow=true`) foi treinado com 7.968 projetos sintéticos (~US$ 11,68) e obteve ganho de apenas +0,9 p.p. sobre o AFM determinístico em holdout sintético (48,2% vs 49,1%; oráculo 49,4%). Uma tentativa posterior com 494 projetos complexos (14.808 tarefas, US$ 1,688432) **não superou** o modelo original no holdout de validação (49,2% original vs 49,0% new-only vs 49,2% old+new; determinístico 47,7%; oráculo 49,5%). A lição central não é "dados sintéticos não servem", e sim que **volume não garante ganho**: qualidade, independência do simulador, filtros, avaliação por famílias e governança sombra/rollback são decisivos. Conclui-se que dados sintéticos bem desenhados são infraestrutura plausível para componentes de uma AGI operacional — memória, atenção, planejamento, metacognição e estratégias — desde que ancorados em dados reais e em critérios de evidência estritos. Não há alegação de AGI criada nem de ganho comprovado em ambiente real.

**Palavras-chave:** dados sintéticos; poucos dados reais; simulação determinística; avaliação; arquitetura cognitiva; AGI operacional; governança; resultado negativo.

---

## 1. Introdução e tese

A discussão pública sobre sistemas de aprendizado costuma operar em dois extremos igualmente pouco úteis: de um lado, a ideia de que só dados massivos e reais produziriam capacidade; de outro, a promessa de que dados gerados por LLMs resolveriam tudo. Este documento defende uma posição intermediária e verificável:

> **Tese central:** dados sintéticos derivados de dados reais, combinados a um simulador determinístico de consequências, são um multiplicador de experiência e de avaliação. Eles não substituem os dados reais nem a verificação; os poucos dados reais funcionam como sementes, âncoras, critérios ocultos e holdout.

A formulação tem duas metades inseparáveis. A primeira é construtiva: em domínios onde coletar dados reais é caro, lento, arriscado ou privado, pode-se expandir um pequeno conjunto de observações reais em milhares de episódios sintéticos, desde que a expansão respeite a estrutura do domínio e não apenas imite opiniões de um LLM. A segunda é cética: o valor dessa expansão só se sustenta se houver **dados reais de referência** capazes de desmentir o sintético. Sem âncoras reais, o sintético vira espelho: o modelo aprende o simulador, não o mundo.

O termo "AGI" é usado aqui em sentido estreito e operacional: uma **arquitetura cognitiva** que integra memória persistente, atenção seletiva, planejamento com verificação, metacognição e repertório de estratégias, com aprendizado contínuo e limites explícitos. Não se trata de consciência, nem de afirmação de que tal sistema já exista. Trata-se de um alvo de engenharia cuja proximidade deve ser medida por evidências, não por narrativa.

O paper se organiza assim: a Seção 2 caracteriza "poucos dados reais" como âncoras; a Seção 3 discute mecanismos pelos quais dados sintéticos ajudam; a Seção 4 propõe uma arquitetura de referência com diagrama; a Seção 5 apresenta o estudo de caso `memd` com números reais, inclusive os negativos; a Seção 6 extrai lições; a Seção 7 trata de riscos e governança; a Seção 8 discute o caminho para uma AGI operacional; a Seção 9 traz limitações e agenda; a Seção 10 conclui.

---

## 2. O que são "poucos dados reais" e por que eles são âncoras

"Poucos dados reais" não significa dados ruins nem dados opcionais. Significa um conjunto deliberadamente pequeno, porém **de alta confiança**:

- **Sementes:** alguns projetos, tarefas, decisões e resultados reais que definem o vocabulário, a distribuição de dificuldade e os casos-limite do domínio.
- **Âncoras:** fatos verificados (um requisito que mudou de 10% para 15%, um arquivo com alteração não commitada, um teste que falha) que impedem a deriva semântica da geração.
- **Critérios ocultos:** funções de aceite que o gerador não conhece em detalhe e que, portanto, não pode "ensinar" ao modelo candidato. No protocolo P2-06 (`docs/PROTOCOLO-P2-06.md`), os critérios de cada tarefa são avaliados depois da execução, fora do workspace, com casos numéricos que o agente não vê.
- **Holdout independente:** um conjunto nunca usado para ajustar política, prompt ou pesos, reservado para decidir se um ganho é real ou artefato.

Essa combinação muda a função dos dados reais. Eles deixam de ser apenas "combustível de treino" e passam a ser **constituição e tribunal** do sistema: definem o que é verdade e arbitram o que é ganho. É exatamente o que o `memd` faz ao manter o modelo live congelado, o fator neural em `shadow` e a promoção condicionada a um protocolo pré-registrado.

Há ainda uma razão econômica e ética: em muitos cenários realistas (dados de usuários, logs privados, incidentes de produção, decisões clínicas ou financeiras), dispor de muitos dados reais não é viável ou desejável. Poucos dados reais anonimizados, bem escolhidos, podem ser expandidos sem expor o restante.

---

## 3. Por que dados sintéticos importam

### 3.1 Mecanismos construtivos

| Mecanismo | O que o sintético adiciona | Condição de validade |
| --- | --- | --- |
| **Cobertura** | combinações de domínios, stacks, topologias e cenários que dificilmente apareceriam em poucos casos reais | distribuição auditada; nenhuma fatia dominante |
| **Raridade e adversarialidade** | casos críticos, urgência enganosa, evidência desatualizada, requisitos conflitantes | critérios explícitos de geração; auditoria de viés |
| **Contrafactuais** | a mesma situação com uma decisão alterada, para estimar consequência | simulador determinístico e independente da política avaliada |
| **Privacidade** | treino e teste sem expor dados sensíveis individuais | anonimato real; sintético não pode ser reidentificável |
| **Custo** | milhares de episódios por fração de dólar em relação a execuções reais | teto rígido de orçamento; custo por tarefa aprovada |
| **Reprodutibilidade** | execuções repetíveis com sementes e estado controlado | versionamento de gerador, suítes e checkpoints |
| **Currículo e active learning** | progressão de tarefas simples para complexas; foco onde a incerteza é maior | risco de viés de seleção; validação separada |
| **Avaliação de componentes** | isolar memória, atenção, planejamento e metacognição em tarefas controladas | critérios objetivos; grupos pareados (A–E) |

### 3.2 A analogia com self-play

Sistemas como AlphaZero mostraram que é possível gerar experiência sem dados humanos novos, desde que existam **regras e um resultado verificável** (Silver et al., 2018). A analogia é útil mas limitada: em jogos, o simulador é perfeito e barato; em tarefas de engenharia, o "resultado" (o que é uma boa decisão de atenção, memória ou planejamento) é parcialmente definido por testes, revisão e contexto. O `memd` aproxima essa condição ao acoplar o gerador a um **simulador determinístico de consequências** (`bench/attention-sim.ts`), mas a Seção 6 mostra que o simulador pode ser próximo demais da política determinística — um risco de circularidade.

### 3.3 O que os dados sintéticos não fazem

Eles não criam grounding real, não substituem feedback verificado de produção e não provam transferência para o mundo. O estudo de caso a seguir é exemplar: um ganho sintético pequeno e um resultado negativo subsequente mostram que **mais dados e mais complexidade não se convertem automaticamente em melhor decisão**.

---

## 4. Arquitetura de referência

A arquitetura extraída do projeto separa explicitamente dados reais, expansão sintética, filtros, treino e decisão.

```mermaid
flowchart TD
    A[Poucos dados reais<br/>projetos, decisões, requisitos, testes] --> B[Abstração e sementes<br/>fatos, restrições, critérios ocultos]
    B --> C[Gerador LLM<br/>projetos e tarefas sintéticas]
    C --> D[Simulador determinístico de consequências]
    D --> E[Filtros e auditoria<br/>viés, domínio, stack, cenário, kinds obrigatórios]
    E --> F[Splits por família<br/>treino / validação / holdout]
    F --> G[Treino offline de candidato<br/>nunca sobrescreve o modelo live]
    G --> H[Avaliação externa<br/>holdout independente, múltiplas seeds]
    H --> I{Portões de promoção}
    I -- falha --> J[Sem promoção / rollback<br/>evidência registrada]
    I -- passa --> K[Shadow<br/>calcula e audita sem alterar score]
    K --> L[Protocolo A–E live<br/>grupos pareados e orçamento]
    L --> M[Promoção condicional<br/>rollback por configuração]
    M --> A
```

### 4.1 Custos e orçamento como cidadãos de primeira classe

O gerador `bench/attention-data-gen.ts` exige `--budget-usd`, mantém teto rígido, checkpoint/resume e auditoria por lote, com suítes nomeadas (`complex`, `adversarial`, `trajectory`, `validation`). O treino (`bench/attention-nn.ts`) aceita `--dirs` e `--eval-only`, gera candidatos sem tocar o modelo live e calibra peso recomendado. A avaliação real segue o protocolo A–E (`docs/PROTOCOLO-P2-06.md`, `docs/p2-06-opencode.ts`): grupos que adicionam continuidade, estratégias, fator neural e RL um a um, com ordem rotacionada, isolamento por execução e critérios de avanço congelados.

### 4.2 Por que o desenho importa

Cada seta do diagrama responde a uma falha observada: sem filtros, a geração deriva para trivialidade ou para uma única distribuição; sem holdout por família, o ganho é contaminação; sem simulador independente, o modelo aprende a política determinística; sem shadow, um ganho sintético contamina a operação real; sem critério de custo por tarefa aprovada, "mais dados" parece barato quando na verdade é caro.

---

## 5. Estudo de caso `memd`

### 5.1 Objeto

O `memd` mantém um Attention & Focus Manager (AFM) determinístico com 10 fatores observáveis e um fator neural opcional. O modelo neural é uma MLP **10→24→1** (10 fatores de entrada, 24 neurônios ocultos, saída sigmoide), **289 parâmetros**, treinada offline, usada como um termo adicional no score determinístico. Em produção informada, o neural está `enabled=true`, `shadow=true`, `rl.enabled=false`, peso `7`; ou seja, o fator é calculado e auditado, mas **não altera score, ranking nem prompt**. O contrato e as fronteiras estão em `docs/ATENCAO-NEURAL.md` e `docs/ATENCAO-FSM.md`; a FSM, histerese, checkpoint, permissões e verificação permanecem determinísticos.

### 5.2 Dataset sintético anterior (7.968 projetos)

| Item | Valor |
| --- | --- |
| Projetos sintéticos | 7.968 |
| Custo de geração | ~US$ 11,68 |
| Holdout | 1.194 projetos |
| Modelo | MLP 10→24→1, 289 parâmetros |
| AFM determinístico | 48,2% de conclusão |
| AFM + fator neural (peso 7) | 49,1% |
| Oráculo | 49,4% |
| Ganho neural vs determinístico | +0,9 p.p. |

A leitura honesta: o ganho existe no papel, mas é pequeno, ocorre **em holdout sintético** e o Brier muito baixo indica que a rede aprendeu o simulador. Não há base para tratar isso como prova de ganho real.

### 5.3 Subprojeto complexo P2-06 (494 projetos)

| Suíte | Projetos | Tarefas | Custo (US$) |
| --- | ---: | ---: | ---: |
| complex | 161 | 7.173 | 0,833471 |
| adversarial | 131 | 2.728 | 0,327465 |
| trajectory | 111 | 3.117 | 0,324370 |
| validation | 91 | 1.790 | 0,203126 |
| **Total** | **494** | **14.808** | **1,688432** |

O conjunto cobre 12 domínios, 10 stacks, 5 topologias e cenários variados. A auditoria registrou `missingRequiredKinds=0` e maior participação de domínio ≤ 9,3% (dados em `bench/results/attention-synth-*/audit.json`). Em custo, é extremamente barato; em desenho, foi deliberadamente mais diverso que o dataset anterior.

### 5.4 Resultado do treino complexo (resultado negativo)

Dois candidatos 10→24→1 foram treinados com 120.000 exemplos: `new-only` (403 projetos do conjunto complexo) e `old+new` (8.371 projetos). Ambos passaram nos portões internos, mas na **avaliação externa** no holdout `validation` (91 projetos / 1.790 tarefas, 5 seeds) **não superaram** o modelo original:

| Política | Taxa de conclusão |
| --- | ---: |
| AFM determinístico | 47,7% |
| Modelo neural original | 49,2% |
| Novo modelo `new-only` | 49,0% |
| Novo modelo `old+new` | 49,2% |
| Oráculo míope | 49,5% |

Além disso, `fullCompletionRate = 0` em todos os casos e 29,3% dos estados tinham margem < 0,1, isto é, **alta ambiguidade** entre alternativas. O resultado foi: sem promoção, modelo live preservado, neural em shadow, RL desligado.

### 5.5 Piloto live A/B/C (efeito teto)

O piloto pago A/B/C em `cart`, `ledger` e `discount` (18 execuções, 2 repetições por tarefa/grupo) teve **aceite 1,0 em todos os grupos**. Custo total ficou entre ~US$ 0,031 e ~US$ 0,038 por grupo. Tarefas fáceis produziram efeito teto: sem variação no resultado, não se pode inferir valor de nenhuma camada adicional.

---

## 6. O que o experimento ensinou

1. **Qualidade > volume.** 494 projetos complexos e 14.808 tarefas não melhoraram o modelo original; o ganho anterior já era pequeno. O número de exemplos não é a variável causal principal.
2. **O simulador precisa ser independente da política.** A semelhança entre a política determinística e o simulador (cosseno de 0,8329 entre pesos default e `TRUE_WEIGHTS`) significa que ambos enxergam o mundo de forma parecida. A rede neural pode aprender a reproduzir essa política — daí ganho marginal e Brier quase zero.
3. **Holdout por família é obrigatório.** Avaliar em cenários da mesma família do treino infla o ganho. O holdout `validation` foi desenhado independente e revelou o resultado negativo.
4. **Tarefas fáceis causam efeito teto.** O piloto A/B/C com aceite 1,0 em todos os grupos é um caso claro: sem variação, não há sinal estatístico. Os experimentos precisam de itens calibrados e margem de dificuldade.
5. **Alta ambiguidade limita todos os modelos.** Com 29,3% dos estados a menos de 0,1 de margem, o teto do oráculo míope (49,5%) mostra que a métrica depende mais da definição do problema do que de capacidade de reordenação.
6. **Avaliar componentes isolados e pareados.** O protocolo A–E isola continuidade, estratégias, fator neural e RL. Sem isso, um ganho de prompt ou de contexto seria atribuído erroneamente à rede.
7. **Custo por tarefa aprovada é a métrica econômica.** O custo de geração é ínfimo (US$ 1,69 por 494 projetos), mas o custo relevante é o da tarefa aprovada em avaliação real, incluindo tentativas falhas; o harness marca `withoutApproval` quando não há aprovação.
8. **Shadow e rollback são baratos e indispensáveis.** Manter `shadow=true` e `rl.enabled=false` permitiu experimentar sem risco operacional e reverter por configuração.

---

## 7. Riscos, falhas e governança

| Risco | Descrição | Mitigação adotada ou recomendada |
| --- | --- | --- |
| **Colapso por treino recursivo** | treinar sucessivamente em dados gerados por modelos pode degradar distribuição (Shumailov et al., 2024) | manter sementes reais; não gerar sobre sintético sem âncora; diversidade auditada |
| **Viés e homogenização** | LLM gerador pode repetir domínios, stacks e cenários | auditoria de fatias (≤ 9,3% por domínio no P2-06); filtros de `requiredKinds`; suítes adversariais |
| **Circularidade do simulador** | modelo aprende a política determinística em vez do domínio | cosseno baixo entre pesos; simuladores/razões alternativos; holdout fora da política |
| **Leakage e contaminação** | casos de avaliação misturados ao treino | splits por família; holdout selado; `--eval-only` com diretório externo; seeds múltiplas |
| **Goodhart** | otimizar a proxy (score sintético) em vez do objetivo | manter oráculo e métricas de utilidade/produtividade; critérios de promoção congelados; não otimizar diretamente o holdout |
| **Sobreajuste a tarefas fáceis** | efeito teto e falsa confiança | calibrar dificuldade; exigir variância; relatar resultado negativo |
| **Privacidade** | dados reais sensíveis usados como semente | minimização; anonimização; preferir estrutura e critérios a conteúdo cru |
| **Custo** | orçamento aberto em geração ou avaliação live | teto rígido; checkpoint/resume; `--live` só com autorização e `--max-cost-usd`; regra de aborto |
| **Overclaim de AGI** | confundir scaffolding e ganho sintético com inteligência geral | linguagem condicional; separar alcançado vs hipótese; exigir validação real P2-06 |
| **Drift de RL local** | adaptação por projeto com recompensa ruidosa/esparsa | RL desligado por padrão; limites `maxAbsWeight`/`maxAdjustment`; grupo E isolado; rollback |
| **Contaminação do modelo live** | experimento sobrescreve modelo em uso | candidatos em diretórios próprios; live somente leitura; promoção explícita |

O princípio de governança é: **nada que só ganhou no sintético entra na operação real**. O caminho legítimo é sintético → validação externa → shadow → protocolo A–E live → promoção condicional, com rollback sempre disponível por configuração.

---

## 8. Rumo a uma AGI operacional

O caminho que este projeto sugere não é "gerar dados até surgir inteligência", mas construir componentes cognitivos isoláveis e medi-los.

| Componente | Papel | O que o sintético já ajuda a testar | O que ainda falta |
| --- | --- | --- | --- |
| **Memória** | retomar estado, decisões, restrições e evidências | continuidade e consistência entre turnos com estado semeado (grupo B) | memória de longo prazo com feedback real; esquecimento seguro |
| **Atenção** | selecionar o que importa agora | reordenação de candidatos, histerese e custo de troca | ganho comprovado em tarefas reais; incerteza calibrada |
| **Planejamento** | decompor objetivos e verificar progresso | planos, checkpoints e critérios `doneWhen` | replanejamento robusto sob falha; planejamento de longo horizonte |
| **Metacognição** | saber quando não sabe e pedir verificação | detecção de ambiguidade e calibração de confiança (`docs/METACOGNICAO.md`) | autoavaliação confiável fora do simulador |
| **Estratégias** | reutilizar conhecimento validado | promoção/validação de estratégias (`docs/ESTRATEGIAS.md`) | generalização entre projetos e poda de estratégias obsoletas |
| **Aprendizado contínuo** | melhorar com experiência | RL residual por projeto, currículo e active learning | estabilidade, recompensa verídica e ausência de drift |

Critérios de evidência que uma "AGI operacional" deveria satisfazer, na visão deste documento:

1. **Ganho real e replicado** em tarefas do mundo (não só sintéticas), com tamanho de efeito e dispersão reportados.
2. **Não regressão** em critérios críticos (integridade, segurança, permissões, isolamento).
3. **Custo por sucesso** competitivo ou melhor.
4. **Calibração e honestidade** — o sistema reconhece incerteza e não declara conclusão sem evidência.
5. **Transferência** entre famílias de tarefas não vistas no treino.
6. **Governança:** shadow, rollback, auditoria de dados e decisões.

Nada disso autoriza dizer que uma AGI foi criada. O que os dados sintéticos oferecem é um **laboratório de baixo custo para cultivar e testar componentes** enquanto os dados reais escassos mantêm o rumo.

---

## 9. Limitações do paper e agenda de pesquisa

- **Evidência limitada:** o caso `memd` é um domínio estreito (priorização de atenção em projetos de software) e os holdouts são sintéticos; a generalização para outros componentes e para o mundo real é hipótese.
- **Holdout sintético não é holdout real:** o resultado de 47,7%–49,5% mede comportamento no simulador; a validação real é o protocolo A–E live, ainda não concluído.
- **Resultado negativo é informativo, não definitivo:** pode refletir qualidade do gerador, circularidade do simulador, ambiguidade das tarefas ou inadequação da MLP, não uma impossibilidade geral de dados sintéticos.
- **Amostras pequenas em pilotos live:** o piloto A/B/C com 18 execuções e efeito teto não permite conclusão causal.
- **Simulador como aproximação:** o simulador determinístico simplifica consequências; decisões de longo prazo e efeitos sociais não estão modelados.
- **Citações externas:** referências a colapso de modelos, self-play e domain randomization são usadas como analogias conceituais, não como validação experimental deste projeto.

Agenda sugerida:

1. Aumentar a independência do simulador (fontes de recompensa diversas, perturbações de política, cenários fora da distribuição).
2. Calibrar dificuldade das tarefas para fugir do efeito teto e da alta ambiguidade.
3. Avaliar por família e reportar incerteza (múltiplas seeds, intervalos).
4. Fechar o ciclo com dados reais: protocolo A–E live com repetições suficientes e orçamento congelado.
5. Explorar active learning e currículo, medindo custo por tarefa aprovada.
6. Testar os mesmos princípios em memória, planejamento e metacognição, não só atenção.

---

## 10. Conclusão

Dados sintéticos são poderosos quando entendidos como **amplificadores de experiência e avaliação**, não como substitutos do real. Poucos dados reais bem escolhidos fornecem sementes, âncoras, critérios ocultos e holdout; o gerador e o simulador expandem o que pode ser praticado e testado a custo baixo. O estudo de caso `memd` mostra tanto a promessa quanto o limite: ganho pequeno em holdout sintético (+0,9 p.p.) e resultado negativo com 494 projetos complexos, apesar do custo ínfimo. A conclusão científica é cautelosa: **mais dados sintéticos não garantem melhor decisão**; garantem apenas mais oportunidades de teste, que precisam ser filtradas, auditadas e julgadas por holdouts independentes e, em última instância, por dados reais. É sobre essa base — engenharia de avaliação, governança e verificação — que uma AGI operacional pode ser construída aos poucos, componente por componente, sem hype e sem atalhos.

---

## 11. Referências

### Internas (repositório)

- `docs/PROTOCOLO-P2-06.md` — protocolo A–E, métricas, orçamento e critérios de avanço.
- `docs/ATENCAO-NEURAL.md` — contrato do modelo neural, modos shadow/ativo, RL e limites.
- `docs/ATENCAO-FSM.md` — estados, transições e guardas determinísticas do AFM.
- `docs/ATENCAO.md` — visão geral do Attention & Focus Manager.
- `docs/ESTRATEGIAS.md` — estratégias validadas e reuso.
- `docs/METACOGNICAO.md` — calibração e metacognição.
- `docs/SISTEMA.md` — arquitetura e módulos do memd.
- `docs/CAAA.md` — direção arquitetural em camadas.
- `bench/attention-data-gen.ts` — gerador orçamentado com suítes e auditoria.
- `bench/attention-nn.ts` — treino offline, `--dirs`, `--eval-only`.
- `bench/attention-sim.ts` — simulador determinístico de consequências.
- `bench/p2-06-opencode.ts` — harness do protocolo A–E.
- Evidências: `bench/results/attention-experiment/eval-validation.json`, `bench/results/attention-synth-*/audit.json`, `bench/results/p206-pilot-abc.json`.

### Externas (literatura de apoio)

- Silver, D. et al. (2018). *A general reinforcement learning algorithm that masters chess, shogi, and Go through self-play.* Science, 362(6419), 1140–1146.
- Shumailov, I. et al. (2024). *AI models collapse when trained on recursively generated data.* Nature, 631, 755–759.
- Tobin, J. et al. (2017). *Domain randomization for transferring deep neural networks from simulation to the real world.* IEEE/RSJ IROS.
- Goodhart's law (formulação informal): quando uma medida se torna meta, deixa de ser boa medida — usado aqui como alerta conceitual sobre métricas-síntese.

> Nota: referências externas são citadas apenas como contexto conceitual; nenhum resultado deste projeto depende delas e nenhum número externo foi usado para validar as alegações empíricas.
