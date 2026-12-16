/**
 * Mede o impacto dos aliases semânticos no recall sobre o banco real (cópia).
 * Uso: bun bench/alias-recall.ts [--json]
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type NoteRow, type Store } from "../memd/src/db.ts";
import { searchNotes } from "../memd/src/core/search.ts";
import { contentTerms } from "../memd/src/util.ts";

function expandHome(path: string): string {
  if (path.startsWith("~/")) return join(process.env.HOME ?? "", path.slice(2));
  return path;
}

const SOURCE = expandHome(process.env.MEMD_DB ?? "~/.memd/memoria.db");

function snapshot(target: string): void {
  const db = new Database(SOURCE, { readonly: true });
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

function reindexAll(store: Store): void {
  for (const note of store.all<NoteRow>("SELECT * FROM notes WHERE valid = 1")) store.indexNote(note);
}

interface QueryCase {
  kind: "alias" | "statement";
  projectID: string;
  query: string;
  expectedID: string;
}

function buildQueries(store: Store): QueryCase[] {
  const notes = store.all<NoteRow>("SELECT * FROM notes WHERE valid = 1 ORDER BY project_id, created_at");
  const out: QueryCase[] = [];
  for (const note of notes) {
    const statementTerms = new Set(contentTerms(`${note.statement}\n${note.evidence}`, 200));
    const stmt = [...statementTerms].slice(0, 3).join(" ");
    if (stmt) out.push({ kind: "statement", projectID: note.project_id, query: stmt, expectedID: note.id });
    const aliases = store.get<{ aliases: string }>("SELECT aliases FROM note_aliases WHERE note_id = ?", [note.id])?.aliases ?? "";
    const aliasOnly = contentTerms(aliases, 120)
      .filter((term) => !statementTerms.has(term))
      .slice(0, 6);
    for (const term of aliasOnly) {
      out.push({ kind: "alias", projectID: note.project_id, query: term, expectedID: note.id });
    }
  }
  return out;
}

function evaluate(store: Store, queries: QueryCase[], kind: QueryCase["kind"]): { total: number; hit: number; recall: number } {
  let total = 0;
  let hit = 0;
  for (const query of queries) {
    if (query.kind !== kind) continue;
    total++;
    const hits = searchNotes(store, {
      projectID: query.projectID,
      query: query.query,
      includeHypotheses: true,
      includeGlobal: true,
      limit: 5,
      hybrid: true,
    });
    if (hits.some((item) => item.note.id === query.expectedID)) hit++;
  }
  return { total, hit, recall: total ? hit / total : 0 };
}

function main(): void {
  if (!existsSync(SOURCE)) {
    console.error(`Banco não encontrado: ${SOURCE}`);
    process.exit(1);
  }
  const dir = mkdtempSync(join(tmpdir(), "memoria-alias-recall-"));
  try {
    const withPath = join(dir, "with.db");
    const withoutPath = join(dir, "without.db");
    snapshot(withPath);
    snapshot(withoutPath);

    const withStore = openDb(withPath);
    const withoutStore = openDb(withoutPath);
    try {
      reindexAll(withStore);
      const queries = buildQueries(withStore);
      withoutStore.run("DELETE FROM note_aliases");
      reindexAll(withoutStore);

      const notes = withStore.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE valid = 1")?.n ?? 0;
      const aliasWith = evaluate(withStore, queries, "alias");
      const aliasWithout = evaluate(withoutStore, queries, "alias");
      const stmtWith = evaluate(withStore, queries, "statement");
      const stmtWithout = evaluate(withoutStore, queries, "statement");
      const report = {
        source: SOURCE,
        notes,
        aliasQueries: aliasWith.total,
        statementQueries: stmtWith.total,
        alias: {
          withAliases: aliasWith.recall,
          withoutAliases: aliasWithout.recall,
          hitsWith: aliasWith.hit,
          hitsWithout: aliasWithout.hit,
        },
        statement: {
          withAliases: stmtWith.recall,
          withoutAliases: stmtWithout.recall,
          hitsWith: stmtWith.hit,
          hitsWithout: stmtWithout.hit,
        },
      };
      if (process.argv.includes("--json")) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log("Recall real com vs sem aliases (cópia do banco)");
        console.log(`Notas válidas: ${notes}`);
        console.log(
          `Consultas por termos exclusivos de alias: ${aliasWith.total} · com aliases ${aliasWith.hit}/${aliasWith.total} (${(aliasWith.recall * 100).toFixed(1)}%) · sem aliases ${aliasWithout.hit}/${aliasWithout.total} (${(aliasWithout.recall * 100).toFixed(1)}%)`,
        );
        console.log(
          `Consultas de controle (termos do enunciado): ${stmtWith.total} · com aliases ${stmtWith.hit}/${stmtWith.total} (${(stmtWith.recall * 100).toFixed(1)}%) · sem aliases ${stmtWithout.hit}/${stmtWithout.total} (${(stmtWithout.recall * 100).toFixed(1)}%)`,
        );
      }
    } finally {
      withStore.close();
      withoutStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
