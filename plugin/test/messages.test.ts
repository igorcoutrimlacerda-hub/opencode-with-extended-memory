import { describe, expect, test } from "bun:test";
import { captureTurn, lastUserText, textOfParts, toMillis } from "../src/messages.ts";

describe("messages", () => {
  test("textOfParts junta apenas partes de texto", () => {
    expect(
      textOfParts([
        { type: "text", text: "um" },
        { type: "reasoning", text: "ignorar" },
        { type: "text", text: "dois" },
      ]),
    ).toBe("um\ndois");
  });

  test("lastUserText pega a última mensagem do usuário com texto", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "antiga" }] },
      { role: "assistant", content: [{ type: "text", text: "resposta" }] },
      { role: "user", content: [{ type: "text", text: "nova" }] },
      { role: "user", content: [{ type: "text", text: "" }] },
    ];
    expect(lastUserText(messages)).toBe("nova");
  });

  test("captureTurn lê texto e ferramentas do turno", () => {
    const stored = [
      { type: "user", text: "corrija o bug", time: { created: 1000 } },
      {
        type: "assistant",
        time: { created: 2000 },
        content: [
          { type: "reasoning", text: "pensando" },
          { type: "text", text: "Vou rodar os testes" },
          {
            type: "tool",
            name: "bash",
            state: {
              status: "error",
              input: { command: "bun test" },
              error: { message: "2 falhas" },
              content: [{ type: "text", text: "FAIL" }],
            },
          },
        ],
      },
      {
        type: "assistant",
        time: { created: 3000 },
        content: [{ type: "text", text: "Corrigido." }],
      },
    ];
    const capture = captureTurn(stored);
    expect(capture.userText).toBe("corrija o bug");
    expect(capture.assistantText).toBe("Vou rodar os testes\n\nCorrigido.");
    expect(capture.tools).toHaveLength(1);
    expect(capture.tools[0]).toMatchObject({ name: "bash", status: "error", error: "2 falhas" });
    expect(capture.failed).toBe(true);
    expect(capture.ts).toBe(3000);
  });

  test("captureTurn ignora mensagens anteriores ao último usuário", () => {
    const stored = [
      { type: "user", text: "primeira" },
      { type: "assistant", content: [{ type: "text", text: "velha" }] },
      { type: "user", text: "segunda" },
      { type: "assistant", content: [{ type: "text", text: "nova" }] },
    ];
    const capture = captureTurn(stored);
    expect(capture.userText).toBe("segunda");
    expect(capture.assistantText).toBe("nova");
  });

  test("toMillis aceita número, string e objeto", () => {
    expect(toMillis(42)).toBe(42);
    expect(toMillis("2024-01-01T00:00:00.000Z")).toBe(Date.parse("2024-01-01T00:00:00.000Z"));
    expect(toMillis({ epochMillis: 99 })).toBe(99);
  });
});
