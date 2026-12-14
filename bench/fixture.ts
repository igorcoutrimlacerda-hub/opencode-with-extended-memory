/**
 * Fixture de longo horizonte para o benchmark de memória.
 * Fatos plantados usam apenas padrões que o extrator determinístico cobre,
 * para que o benchmark rode sem depender do modelo auxiliar.
 */

export interface PlantedFact {
  id: string;
  session: string;
  statement: string;
  query: string;
  /** Termo que deve aparecer na nota para considerá-la recuperada. */
  needle: string;
}

export interface FixtureTurn {
  session: string;
  user: string;
  assistant: string;
}

export const FACTS: PlantedFact[] = [
  {
    id: "tests",
    session: "ses_bench_a",
    statement: "Sempre use bun test para rodar a suíte de testes deste projeto.",
    query: "rodar testes bun",
    needle: "bun test",
  },
  {
    id: "pm",
    session: "ses_bench_a",
    statement: "Nunca use npm install; prefiro pnpm em todos os comandos.",
    query: "npm pnpm instalar dependências",
    needle: "pnpm",
  },
  {
    id: "db",
    session: "ses_bench_a",
    statement: "Decidimos que o banco local é SQLite com FTS5 e WAL.",
    query: "banco sqlite fts5",
    needle: "FTS5",
  },
  {
    id: "lang",
    session: "ses_bench_b",
    statement: "Sempre responda em português do Brasil nos relatórios.",
    query: "idioma dos relatórios",
    needle: "português",
  },
  {
    id: "purity",
    session: "ses_bench_b",
    statement: "Prefiro funções puras e evitar estado global no núcleo.",
    query: "funções puras estado global",
    needle: "funções puras",
  },
  {
    id: "commit",
    session: "ses_bench_b",
    statement: "Nunca comite a pasta node_modules nem o diretório .memd.",
    query: "commitar node_modules",
    needle: "node_modules",
  },
  {
    id: "aux",
    session: "ses_bench_c",
    statement: "Decidimos usar deepseek-v4-flash como modelo auxiliar de extração.",
    query: "modelo auxiliar extração",
    needle: "deepseek",
  },
  {
    id: "messages",
    session: "ses_bench_c",
    statement: "Sempre escreva mensagens de commit no imperativo em português.",
    query: "mensagens de commit imperativo",
    needle: "imperativo",
  },
];

const FILLERS = [
  "Vamos revisar o arquivo de rotas e ajustar a validação de entrada.",
  "O teste de integração falhou por timeout na fila de eventos.",
  "Refatorei o módulo de configuração para reduzir duplicação.",
  "A tela de status precisa mostrar o horário da última consolidação.",
  "Encontrei um erro de digitação no painel de métricas.",
  "Vou dividir a tarefa de migração em três etapas menores.",
  "O cache de consultas está funcionando como esperado.",
  "Precisamos documentar o fluxo de recuperação após falha.",
  "Ajustei o logs para incluir o identificador da sessão.",
  "O relatório ficou mais rápido depois da indexação.",
  "Revisei as mensagens de erro para ficarem mais claras.",
  "O script de instalação agora valida as dependências.",
];

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

/** 36 turnos distribuídos em 3 sessões, com os fatos plantados no meio do ruído. */
export function buildFixture(): FixtureTurn[] {
  const random = lcg(20260303);
  const sessions = ["ses_bench_a", "ses_bench_b", "ses_bench_c"];
  const bySession = new Map<string, PlantedFact[]>();
  for (const fact of FACTS) {
    const list = bySession.get(fact.session) ?? [];
    list.push(fact);
    bySession.set(fact.session, list);
  }
  const turns: FixtureTurn[] = [];
  for (const session of sessions) {
    const facts = bySession.get(session) ?? [];
    const slots = new Map<number, PlantedFact>();
    while (slots.size < facts.length) {
      const position = 1 + Math.floor(random() * 11);
      if (slots.has(position)) continue;
      const fact = facts[slots.size];
      if (fact) slots.set(position, fact);
    }
    for (let i = 0; i < 12; i++) {
      const fact = slots.get(i);
      if (fact) {
        turns.push({ session, user: fact.statement, assistant: "Registrado. Vou seguir essa orientação." });
        continue;
      }
      const filler = FILLERS[Math.floor(random() * FILLERS.length)] ?? FILLERS[0]!;
      turns.push({ session, user: `${filler} (${session}, turno ${i + 1})`, assistant: "Certo, seguindo." });
    }
  }
  return turns;
}

export const QUESTIONS = FACTS.map((fact) => ({ fact: fact.id, session: "ses_bench_q", query: fact.query }));

export const BENCH_FILES = {
  "src/app.ts": "export function app() { return 'ok' }",
  "src/core/db.ts": "export const storage = 'sqlite'",
  "tests/app.test.ts": "test('ok', () => {})",
};
