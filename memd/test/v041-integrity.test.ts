import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi, parseLimit } from "../src/http.ts";
import { selectWithinBudget } from "../src/rag/budget.ts";
import { compareRetrievedPriority, fuseChannels, type ChannelResult } from "../src/rag/fusion.ts";
import type { RagChannelName, RetrievedItem } from "../src/rag/types.ts";
import { loadAttentionNeuralModel, predictNeuralAttention, type AttentionNeuralModel } from "../src/core/attention-neural.ts";

function makeItem(overrides: Partial<RetrievedItem> & { channel: RagChannelName; entityID: string; estimatedTokens: number }): RetrievedItem {
  return {
    entityType: "note",
    title: overrides.entityID,
    text: `texto ${overrides.entityID}`,
    score: 1,
    pointers: {},
    ...overrides,
  };
}

describe("v0.4.1 E1 — Multi-RAG determinístico e validações", () => {
  test("RAG-01: item rejeitado por limite de canal não consome orçamento", () => {
    const config = defaultConfig();
    config.rag = { ...config.rag, maxContextTokens: 100, maxItemsPerChannel: 1, rerank: true };
    const a = makeItem({ channel: "semantic", entityID: "a", estimatedTokens: 10 });
    const b = makeItem({ channel: "semantic", entityID: "b", estimatedTokens: 10 });
    const c = makeItem({ channel: "code", entityID: "c", estimatedTokens: 90 });
    const result = selectWithinBudget([a, b, c], config);
    expect(result.selected.map((item) => item.entityID).sort()).toEqual(["a", "c"]);
    expect(result.tokens).toBe(100);
    expect(result.selectedByChannel.semantic?.map((item) => item.entityID)).toEqual(["a"]);

    // Se c não couber no teto global, b já rejeitado não pode ter consumido orçamento.
    const tooHeavy = makeItem({ channel: "code", entityID: "c", estimatedTokens: 95 });
    const overflow = selectWithinBudget([a, b, tooHeavy], config);
    expect(overflow.selected.map((item) => item.entityID)).toEqual(["a"]);
    expect(overflow.tokens).toBe(10);
  });

  test("RAG-02: fusão mantém authority usuario independente da ordem e desempata de forma estável", () => {
    const config = defaultConfig();
    config.rag = { ...config.rag, rerank: true };
    const usuario = makeItem({ channel: "semantic", entityID: "same", authority: "usuario", validation: "suportada", status: "confirmada", estimatedTokens: 100 });
    const modelo = makeItem({ channel: "code", entityID: "same", authority: "modelo", validation: "suportada", status: "confirmada", estimatedTokens: 20 });
    const order1: ChannelResult[] = [
      { channel: "semantic", items: [usuario] },
      { channel: "code", items: [modelo] },
    ];
    const order2: ChannelResult[] = [
      { channel: "code", items: [modelo] },
      { channel: "semantic", items: [usuario] },
    ];
    for (const results of [order1, order2]) {
      const fused = fuseChannels(results, config);
      expect(fused).toHaveLength(1);
      expect(fused[0]?.authority).toBe("usuario");
      expect(fused[0]?.estimatedTokens).toBe(100);
    }

    // Empate completo em qualidade: desempate estável por campos da entidade/canal, não pela ordem de entrada.
    const semanticTie = makeItem({ channel: "semantic", entityID: "tie", authority: "usuario", estimatedTokens: 10 });
    const codeTie = makeItem({ channel: "code", entityID: "tie", authority: "usuario", estimatedTokens: 10 });
    const tieA = fuseChannels(
      [
        { channel: "semantic", items: [semanticTie] },
        { channel: "code", items: [codeTie] },
      ],
      config,
    );
    const tieB = fuseChannels(
      [
        { channel: "code", items: [codeTie] },
        { channel: "semantic", items: [semanticTie] },
      ],
      config,
    );
    expect(tieA[0]?.channel).toBe("code");
    expect(tieB[0]?.channel).toBe("code");

    // Prioridade: authority > validation > status > não-stale > menor estimatedTokens.
    const stale = makeItem({ channel: "semantic", entityID: "x", authority: "usuario", stale: true, estimatedTokens: 5 });
    const fresh = makeItem({ channel: "semantic", entityID: "x", authority: "usuario", stale: false, estimatedTokens: 50 });
    expect(compareRetrievedPriority(fresh, stale)).toBeLessThan(0);
    const parcial = makeItem({ channel: "semantic", entityID: "x", authority: "usuario", validation: "parcial", estimatedTokens: 5 });
    const suportada = makeItem({ channel: "semantic", entityID: "x", authority: "usuario", validation: "suportada", estimatedTokens: 50 });
    expect(compareRetrievedPriority(suportada, parcial)).toBeLessThan(0);
  });

  test("COR-10: parseLimit e rotas HTTP aplicam piso 1 e teto 200", async () => {
    expect(parseLimit(null)).toBe(100);
    expect(parseLimit("")).toBe(100);
    expect(parseLimit("abc")).toBe(100);
    expect(parseLimit("Infinity")).toBe(100);
    expect(parseLimit("-1")).toBe(1);
    expect(parseLimit("0")).toBe(1);
    expect(parseLimit("9999")).toBe(200);
    expect(parseLimit("9999", 30, 500)).toBe(200);
    expect(parseLimit("12.9", 30)).toBe(12);

    const tmp = mkdtempSync(join(tmpdir(), "memoria-http-v041-"));
    const config = defaultConfig();
    config.tokenFile = join(tmp, "token");
    config.embeddings = { ...config.embeddings, mode: "off" };
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const token = readFileSync(config.tokenFile, "utf8").trim();
      const projectID = "prj_limit";
      const ts = Date.now();
      store.run("INSERT INTO projects(id, directory, created_at) VALUES(?, ?, ?)", [projectID, join(tmp, "proj"), ts]);
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", ["ses_limit", projectID, join(tmp, "proj"), ts]);
      for (let i = 0; i < 250; i++) {
        store.run(
          "INSERT INTO slots(id, project_id, session_id, ts, user_text, created_at) VALUES(?, ?, ?, ?, ?, ?)",
          [`slot_${i}`, projectID, "ses_limit", ts + i, `texto ${i}`, ts],
        );
      }
      const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });

      const negative = await get(`/v1/slots?projectID=${projectID}&limit=-1`);
      expect(negative.status).toBe(200);
      expect(((await negative.json()) as { slots: unknown[] }).slots).toHaveLength(1);

      const zero = await get(`/v1/slots?projectID=${projectID}&limit=0`);
      expect(zero.status).toBe(200);
      expect(((await zero.json()) as { slots: unknown[] }).slots).toHaveLength(1);

      const nan = await get(`/v1/slots?projectID=${projectID}&limit=NaN`);
      expect(nan.status).toBe(200);
      expect(((await nan.json()) as { slots: unknown[] }).slots).toHaveLength(30);

      const huge = await get(`/v1/slots?projectID=${projectID}&limit=9999`);
      expect(huge.status).toBe(200);
      expect(((await huge.json()) as { slots: unknown[] }).slots).toHaveLength(200);

      const notes = await get(`/v1/notes?projectID=${projectID}&limit=-1`);
      expect(notes.status).toBe(200);
      expect(((await notes.json()) as { notes: unknown[] }).notes).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("NN-01: loader neural rejeita shapes incompatíveis/bias vazio e predict usa pontuação neutra", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-nn-v041-"));
    try {
      const base = {
        version: 1,
        features: ["a", "b"],
        mean: [0, 0],
        std: [1, 1],
        hiddenActivation: "tanh",
        outputActivation: "sigmoid",
      };
      const writeModel = (name: string, layers: unknown) => {
        const path = join(tmp, `${name}.json`);
        writeFileSync(path, JSON.stringify({ ...base, layers }));
        return path;
      };

      const valid = loadAttentionNeuralModel(
        writeModel("valid", [
          { weights: [[1, 0], [0, 1]], bias: [0, 0] },
          { weights: [[1, 1]], bias: [0] },
        ]),
      );
      expect(valid).toBeDefined();
      const score = predictNeuralAttention(valid!, { a: 0.5, b: 0.2 });
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);

      // Rejeitados: bias vazio, weights vazio, linha com dimensão errada, bias com tamanho errado, camadas incompatíveis.
      expect(loadAttentionNeuralModel(writeModel("empty-bias", [{ weights: [[1, 0]], bias: [] }]))).toBeUndefined();
      expect(loadAttentionNeuralModel(writeModel("empty-weights", [{ weights: [], bias: [0] }]))).toBeUndefined();
      expect(loadAttentionNeuralModel(writeModel("bad-input", [{ weights: [[1, 0, 2]], bias: [0] }]))).toBeUndefined();
      expect(loadAttentionNeuralModel(writeModel("bad-bias-size", [{ weights: [[1, 0], [0, 1]], bias: [0] }]))).toBeUndefined();
      expect(
        loadAttentionNeuralModel(
          writeModel("bad-chain", [
            { weights: [[1, 0]], bias: [0] },
            { weights: [[1, 2]], bias: [0] },
          ]),
        ),
      ).toBeUndefined();
      expect(loadAttentionNeuralModel(writeModel("finding-shape", [{ weights: [[1], [2, 3, 4]], bias: [] }]))).toBeUndefined();

      // Modelo montado manualmente com shape inválido não usa bias[j] ?? 0 silencioso: retorna 0.5 neutro.
      const malformed = {
        version: 1,
        features: ["a", "b"],
        mean: [0, 0],
        std: [1, 1],
        layers: [{ weights: [[1, 2]], bias: [] }],
      } as unknown as AttentionNeuralModel;
      expect(predictNeuralAttention(malformed, { a: 1, b: 1 })).toBe(0.5);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
