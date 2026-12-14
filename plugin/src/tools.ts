import type { Plugin } from "@opencode/plugin";
import type { MemdClient } from "./client.ts";
import { projectForSession, type Deps } from "./deps.ts";
import type { ProjectRef } from "./identity.ts";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function noteLine(item: unknown): string {
  const note = record(item);
  const status = typeof note.status === "string" ? note.status : "";
  const type = typeof note.type === "string" ? note.type : "";
  const statement = typeof note.statement === "string" ? note.statement : "";
  const id = typeof note.id === "string" ? note.id : "";
  const tags = [status, type].filter(Boolean).join("|");
  return `- ${tags ? `[${tags}] ` : ""}${statement}${id ? ` (${id})` : ""}`;
}

async function resolve(
  deps: Deps,
  context: { readonly sessionID: string },
): Promise<{ client: MemdClient; project: ProjectRef } | { error: string }> {
  const client = await deps.ensure();
  if (!client) return { error: "memd indisponível. Verifique ~/.memd/service.json ou rode `memdctl start`." };
  const project = await projectForSession(deps, String(context.sessionID));
  if (!project) return { error: "Não consegui identificar o projeto desta sessão." };
  return { client, project };
}

const projectSchema = {
  type: "object",
  properties: {
    query: { type: "string", description: "Termos a buscar (FTS5 e busca híbrida opcional)" },
    limit: { type: "number", description: "Máximo de resultados (padrão 12)" },
    hybrid: { type: "boolean", description: "Ativa o reordenamento híbrido por embeddings locais" },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

const rememberSchema = {
  type: "object",
  properties: {
    text: { type: "string", description: "Fato, preferência, decisão ou comando a memorizar" },
    type: {
      type: "string",
      enum: ["fato", "preferencia", "decisao", "comando", "restricao", "licao"],
      description: "Categoria da nota (opcional; inferida pelo extrator)",
    },
  },
  required: ["text"],
  additionalProperties: false,
} as const;

const forgetSchema = {
  type: "object",
  properties: {
    query: { type: "string", description: "Termo para localizar as notas candidatas" },
    noteIDs: {
      type: "array",
      items: { type: "string" },
      description: "IDs note_... específicos (use após revisar os candidatos)",
    },
    confirm: { type: "boolean", description: "true remove de fato; omitido apenas lista candidatos" },
  },
  additionalProperties: false,
} as const;

const taskSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "add", "update"], description: "Operação desejada" },
    id: { type: "string", description: "ID da tarefa para update" },
    title: { type: "string", description: "Título da tarefa (add) ou novo título (update)" },
    state: { type: "string", enum: ["aberta", "concluida", "descartada"], description: "Novo estado" },
    next_steps: { type: "string", description: "Próximo passo concreto" },
    detail: { type: "string", description: "Detalhe adicional" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const boardSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["read", "write", "clear"], description: "Operação no quadro de trabalho" },
    content: { type: "string", description: "Conteúdo do quadro (write)" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const statusSchema = {
  type: "object",
  properties: {
    verbose: { type: "boolean", description: "Inclui métricas de tokens e fila" },
  },
  additionalProperties: false,
} as const;

export async function registerTools(ctx: Plugin.Context, deps: Deps): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "memory_search",
      description:
        "Busca a memória estendida do projeto (notas verificadas, hipóteses e turnos anteriores). Use antes de assumir decisões, comandos ou restrições do usuário.",
      input: projectSchema,
      execute: async (input, context) => {
        const args = input as { query: string; limit?: number; hybrid?: boolean };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        const result = record(
          await guard.client.search({
            projectID: guard.project.id,
            query: args.query,
            limit: args.limit ?? 12,
            hybrid: args.hybrid,
          }),
        );
        const notes = array(result.notes);
        const slots = array(result.slots);
        const lines = [`Busca por: ${args.query}`, ""];
        if (notes.length) {
          lines.push("Notas:");
          for (const note of notes) {
            const score = record(note).score;
            lines.push(`${noteLine(note)}${score !== undefined ? `  score=${String(score)}` : ""}`);
          }
        }
        if (slots.length) {
          lines.push("", "Turnos:");
          for (const slot of slots) {
            const item = record(slot);
            const text = String(item.user_text ?? "").replace(/\s+/g, " ").slice(0, 240);
            lines.push(`- ${String(item.id ?? "")}: ${text}`);
          }
        }
        if (!notes.length && !slots.length) lines.push("(nada encontrado)");
        return { content: lines.join("\n"), metadata: { notes: notes.length, slots: slots.length } };
      },
    });

    editor.add({
      name: "memory_remember",
      description:
        "Registra explicitamente uma nota durável no projeto (fato, preferência, decisão, comando ou restrição). Use quando o usuário disser para lembrar ou quando uma decisão importante for tomada.",
      input: rememberSchema,
      execute: async (input, context) => {
        const args = input as { text: string; type?: string };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        const result = record(
          await guard.client.remember({
            project: guard.project,
            sessionID: String(context.sessionID),
            text: args.text,
            type: args.type,
          }),
        );
        if (result.rejected) return { content: `Não registrei: ${String(result.rejected)}` };
        const note = record(result.note);
        const prefix = result.duplicate ? "Nota já existente, reforçada" : "Nota registrada";
        return {
          content: `${prefix}: ${String(note.statement ?? args.text)}`,
          metadata: { id: note.id, duplicate: Boolean(result.duplicate) },
        };
      },
    });

    editor.add({
      name: "memory_forget",
      description:
        "Remove notas da memória. Sem confirm=true apenas lista candidatos com seus IDs; com confirm=true remove as notas indicadas. Nunca remova dados sem o pedido explícito do usuário.",
      input: forgetSchema,
      execute: async (input, context) => {
        const args = input as { query?: string; noteIDs?: string[]; confirm?: boolean };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        const result = record(
          await guard.client.forget({
            projectID: guard.project.id,
            query: args.query,
            noteIDs: args.noteIDs,
            confirm: args.confirm,
          }),
        );
        if (args.confirm) {
          return {
            content: `Notas removidas: ${String(result.deleted ?? 0)} · turnos removidos: ${String(result.slotsDeleted ?? 0)}`,
          };
        }
        const candidates = array(result.candidates);
        if (!candidates.length) return { content: "Nenhuma nota correspondente encontrada." };
        return {
          content: [
            "Candidatos (nada foi removido ainda):",
            ...candidates.map(noteLine),
            "",
            "Chame memory_forget com confirm=true e os noteIDs escolhidos para remover.",
          ].join("\n"),
          metadata: { candidates: candidates.length },
        };
      },
    });

    editor.add({
      name: "memory_task",
      description:
        "Lista, cria ou atualiza tarefas duráveis do projeto. Use para não perder trabalho de longo prazo entre sessões.",
      input: taskSchema,
      execute: async (input, context) => {
        const args = input as {
          action: "list" | "add" | "update";
          id?: string;
          title?: string;
          state?: string;
          next_steps?: string;
          detail?: string;
        };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        if (args.action === "list") {
          const result = record(await guard.client.tasks(guard.project.id));
          const tasks = array(result.tasks);
          if (!tasks.length) return { content: "Nenhuma tarefa aberta." };
          return {
            content: [
              "Tarefas abertas:",
              ...tasks.map((task) => {
                const item = record(task);
                const next = item.next_steps ? ` — ${String(item.next_steps)}` : "";
                return `- ${String(item.title ?? "")}${next} (${String(item.id ?? "")})`;
              }),
            ].join("\n"),
            metadata: { tasks: tasks.length },
          };
        }
        if (args.action === "update" && !args.id) return { content: "Informe o id da tarefa para atualizar." };
        if (args.action === "add" && !args.title) return { content: "Informe o título da nova tarefa." };
        const result = record(
          await guard.client.updateTask(guard.project.id, {
            id: args.id,
            title: args.title,
            state: args.state,
            next_steps: args.next_steps,
            detail: args.detail,
          }),
        );
        const task = record(result.task);
        return {
          content: `${args.action === "add" ? "Tarefa criada" : "Tarefa atualizada"}: ${String(task.title ?? args.title ?? args.id ?? "")}`,
          metadata: { id: task.id, state: task.state },
        };
      },
    });

    editor.add({
      name: "memory_board",
      description:
        "Lê, grava ou limpa o quadro de trabalho durável do projeto (estado compartilhado entre sessões: foco atual, hipóteses, próximo passo).",
      input: boardSchema,
      execute: async (input, context) => {
        const args = input as { action: "read" | "write" | "clear"; content?: string };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        const sessionID = String(context.sessionID);
        if (args.action === "read") {
          const result = record(await guard.client.whiteboard(guard.project.id, sessionID));
          const board = record(result.board);
          if (!board.content) return { content: "Quadro vazio." };
          return { content: String(board.content) };
        }
        if (args.action === "clear") {
          await guard.client.writeWhiteboard({ projectID: guard.project.id, sessionID, clear: true });
          return { content: "Quadro limpo." };
        }
        if (!args.content) return { content: "Informe o conteúdo do quadro." };
        await guard.client.writeWhiteboard({ projectID: guard.project.id, sessionID, content: args.content });
        return { content: "Quadro atualizado." };
      },
    });

    editor.add({
      name: "memory_status",
      description:
        "Mostra o estado da memória estendida: notas, hipóteses, tarefas, fila de consolidação e, opcionalmente, métricas de tokens.",
      input: statusSchema,
      execute: async (input, context) => {
        const args = input as { verbose?: boolean };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        const status = record(await guard.client.status().catch(() => ({})));
        const counts = record(status.counts);
        const lines = [
          `Projeto: ${guard.project.directory}`,
          `Notas: ${String(counts.notes ?? "?")} (hipóteses: ${String(counts.hypotheses ?? "?")})`,
          `Turnos: ${String(counts.slots ?? "?")} · episódios: ${String(counts.episodes ?? "?")} · tarefas abertas: ${String(counts.tasks ?? "?")}`,
          `Jobs pendentes: ${String(counts.pendingJobs ?? "?")}`,
        ];
        if (args.verbose) {
          const stats = record(await guard.client.stats(guard.project.id).catch(() => ({})));
          const model = record(stats.model);
          lines.push(
            `Modelo principal (30d): ${String(model.calls ?? 0)} passos · cache lido ${String(model.cacheRead ?? 0)} (${Math.round(Number(model.cacheHitRate ?? 0) * 100)}%) · custo $${String(model.costUSD ?? 0)}`,
          );
        }
        return { content: lines.join("\n") };
      },
    });
  });
}
