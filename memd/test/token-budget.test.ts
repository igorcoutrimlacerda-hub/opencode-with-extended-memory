import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { buildDynamicBlock, buildStableBlock } from "../src/core/inject.ts";
import { auxUsageToday } from "../src/llm.ts";
import { estimateTokens, now, randomId } from "../src/util.ts";

function addSlot(store: Store, projectID: string, text: string): string {
  const id = randomId("slot");
  const ts = now();
  store.run(
    "INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
    [id, projectID, "ses_budget", ts, text, "", ts],
  );
  return id;
}

describe("orçamento de tokens e injeção compacta", () => {
  test("bloco estável respeita stableTokens e concentra as regras fixas", () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.injection.stableTokens = 80;
      config.injection.preferenceTokens = 80;
      config.injection.projectTokens = 80;
      config.injection.taskTokens = 80;
      config.injection.maxHypotheses = 1;
      const project = ensureProject(store, { id: "prj_budget", directory: "/tmp/prj_budget" });
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        const text = `Sempre use a convenção número ${i} para organizar os arquivos do projeto com clareza e segurança.`;
        const slotID = addSlot(store, project.id, text);
        const slot = store.get<import("../src/db.ts").SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
        const saved = saveVerifiedNote(store, project, slot, { statement: text, type: "preferencia", evidence: text }, { source: "test" });
        if (saved.note) ids.push(saved.note.id);
      }
      expect(ids.length).toBeGreaterThan(0);
      const stable = buildStableBlock(store, project, config);
      expect(stable).toContain("precedência sobre qualquer item de memória");
      expect(estimateTokens(stable)).toBeLessThanOrEqual(config.injection.stableTokens + 12);
      const ts = now();
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [
        "ses_budget",
        project.id,
        project.directory,
        ts,
      ]);
      const session = store.get<import("../src/db.ts").SessionRow>("SELECT * FROM sessions WHERE id = ?", ["ses_budget"])!;
      const dynamic = buildDynamicBlock(
        store,
        { project, session, query: "convenção arquivos projeto", reflexNoteIDs: ids.slice(0, 6), head: "" },
        config,
      );
      expect(dynamic.text).not.toContain("precedência sobre qualquer item de memória");
      expect(dynamic.text).toContain("[preferencia]");
      const hypothesisCount = (dynamic.text.match(/\[hipótese\|/g) ?? []).length;
      expect(hypothesisCount).toBeLessThanOrEqual(1);
    } finally {
      store.close();
    }
  });

  test("auxUsageToday contabiliza tokens e aciona o limite diário", () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.llm.maxAuxTokensPerDay = 200;
      config.llm.maxAuxCallsPerDay = 10;
      const ts = now();
      store.run(
        "INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, input_tokens, output_tokens) VALUES(?, ?, ?, ?, 'aux', 'extract_turn', 120, 80)",
        [randomId("call"), null, null, ts],
      );
      const first = auxUsageToday(store, config, ts);
      expect(first.tokens).toBe(200);
      expect(first.calls).toBe(1);
      expect(first.exceeded).toBe(true);
      const relaxed = { ...config, llm: { ...config.llm, maxAuxTokensPerDay: 500 } };
      expect(auxUsageToday(store, relaxed, ts).exceeded).toBe(false);
      const limitedCalls = { ...relaxed, llm: { ...relaxed.llm, maxAuxCallsPerDay: 1 } };
      expect(auxUsageToday(store, limitedCalls, ts).exceeded).toBe(true);
    } finally {
      store.close();
    }
  });
});
