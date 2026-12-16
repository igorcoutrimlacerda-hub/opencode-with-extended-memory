import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { indexProjectRag } from "../src/indexing/indexer.ts";
import { retrieveMultiRag } from "../src/rag/orchestrator.ts";

describe("Code RAG e Document RAG (indexação incremental)", () => {
  test("indexa código/documentos, busca por FTS e reindexa incrementalmente", () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-index-"));
    const store = new Store(":memory:");
    const config = defaultConfig();
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(join(dir, "src/auth.ts"), "export function rotateToken() {\n  return 'novo-token';\n}\nexport class Session {\n  refresh() { return rotateToken(); }\n}\n");
      writeFileSync(join(dir, "docs/guia.md"), "# Guia de autenticação\n\nA rotação de token acontece no login.\n\n## Testes\n\nRode bun test para validar a sessão.\n");
      const project = ensureProject(store, { id: "prj_index", directory: dir });
      const first = indexProjectRag(store, config, project.id);
      expect(first.documents.documents).toBe(1);
      expect(first.documents.chunks).toBeGreaterThanOrEqual(1);
      expect(first.code.files).toBe(1);
      expect(first.code.chunks).toBeGreaterThanOrEqual(2);

      const second = indexProjectRag(store, config, project.id);
      expect(second.documents.skipped).toBe(1);
      expect(second.code.skipped).toBe(1);

      const code = retrieveMultiRag(store, config, {
        projectID: project.id,
        projectDir: dir,
        query: "onde fica a função rotateToken no arquivo auth.ts",
        head: "",
        hybrid: false,
      });
      expect(code.routed).toContain("code");
      expect(code.selected.some((item) => item.channel === "code" && item.text.includes("rotateToken"))).toBe(true);

      const docs = retrieveMultiRag(store, config, {
        projectID: project.id,
        projectDir: dir,
        query: "documentação do guia de autenticação e testes",
        head: "",
        hybrid: false,
      });
      expect(docs.routed).toContain("document");
      expect(docs.selected.some((item) => item.channel === "document" && item.text.includes("docs/guia.md"))).toBe(true);

      writeFileSync(join(dir, "docs/guia.md"), "# Guia de autenticação\n\nA rotação de token acontece no login e expira em 1 hora.\n");
      const third = indexProjectRag(store, config, project.id);
      expect(third.documents.documents).toBe(1);
      expect(third.documents.skipped).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
