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

function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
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

interface ToolContextLike {
  readonly sessionID: string;
  readonly agent?: string;
}

async function resolve(
  deps: Deps,
  context: ToolContextLike,
): Promise<{ client: MemdClient; project: ProjectRef } | { error: string }> {
  const client = await deps.ensure();
  if (!client) return { error: "memd indisponível. Verifique ~/.memd/service.json ou rode `memdctl start`." };
  const project = await projectForSession(deps, String(context.sessionID));
  if (!project) return { error: "Não consegui identificar o projeto desta sessão." };
  return { client, project };
}

async function resolveWriter(
  deps: Deps,
  context: ToolContextLike,
): Promise<{ client: MemdClient; project: ProjectRef; sessionID: string } | { error: string }> {
  const guard = await resolve(deps, context);
  if ("error" in guard) return guard;
  const sessionID = String(context.sessionID);
  let session: { agent?: string; parentID?: string } | undefined;
  try {
    session = await deps.sessionInfo(sessionID);
  } catch {
    session = undefined;
  }
  const agent = typeof context.agent === "string" && context.agent ? context.agent : session?.agent;
  if (session?.parentID) {
    return { error: "Ação de escrita permitida apenas ao Software Engineer; subagentes são somente leitura." };
  }
  if (agent !== "software-engineer") {
    return {
      error: `Ação de escrita permitida apenas ao Software Engineer (agente atual: ${agent ?? "desconhecido"}).`,
    };
  }
  const ok = await guard.client
    .ensureWriterCapability({
      sessionID,
      agent,
      projectID: guard.project.id,
      parentID: session?.parentID,
    })
    .catch(() => false);
  if (!ok) return { error: "Escrita de memória não autorizada para esta sessão." };
  return { ...guard, sessionID };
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
    roles: {
      type: "array",
      items: { type: "string", enum: ["software-engineer", "planner", "builder"] },
      description: "Papéis de agente que devem receber esta memória na camada adaptativa (opcional)",
    },
    scope: {
      type: "string",
      enum: ["projeto", "agente", "global"],
      description: "projeto (padrão), agente (promove para especialização do papel) ou global",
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

const focusSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["state", "candidates", "observe", "select", "reassess", "suspend", "resume", "explore", "snapshots", "signals", "scan", "ack", "calibration"],
      description: "Operação do Attention & Focus Manager",
    },
    workID: { type: "string", description: "ID do trabalho (step:plan:step ou task:id)" },
    checkpoint: { type: "string", description: "Checkpoint obrigatório antes de suspender/trocar de foco" },
    reason: { type: "string", description: "Motivo da suspensão/alteração de foco" },
    resumeWhen: { type: "array", items: { type: "string" }, description: "Condições para retomar" },
    nextAction: { type: "string", description: "Próxima ação ao retomar" },
    force: { type: "boolean", description: "Ignorar histerese explicitamente" },
    signalID: { type: "string", description: "ID do sinal para reconhecer (ack)" },
    kind: { type: "string", description: "Tipo de sinal para reconhecer (ack)" },
    all: { type: "boolean", description: "Reconhecer todos os sinais pendentes (ack)" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const strategySchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "recommend", "create", "select", "apply", "validate", "retire"] },
    role: { type: "string", enum: ["software-engineer", "planner", "builder"] },
    scope: { type: "string", enum: ["projeto", "agente", "global"] },
    title: { type: "string" },
    description: { type: "string" },
    contextTags: { type: "array", items: { type: "string" } },
    sourceNoteIDs: { type: "array", items: { type: "string" } },
    strategyID: { type: "string" },
    planID: { type: "string" },
    stepID: { type: "string" },
    outcome: { type: "string", enum: ["completed", "failed", "blocked"] },
    evidence: { type: "string" },
    reason: { type: "string" },
    confirm: { type: "boolean" },
    query: { type: "string" },
    limit: { type: "number" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const metacognitionSchema = {
  type: "object",
  properties: {
    days: { type: "number", description: "Janela de análise em dias (padrão 30, máx. 365)" },
    verbose: { type: "boolean", description: "Retorna o relatório estruturado completo em JSON" },
  },
  additionalProperties: false,
} as const;

const snapshotSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["get", "module", "refresh"], description: "Operação do Project Snapshot" },
    module: { type: "string", description: "Caminho do módulo (ex.: src/core) para action=module" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const specializationSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "candidates", "promote", "demote"], description: "Operação de especialização" },
    role: {
      type: "string",
      enum: ["software-engineer", "planner", "builder", "global"],
      description: "Papel do agente (global apenas para list/promote com scope global)",
    },
    noteID: { type: "string", description: "ID note_... da nota de origem" },
    scope: { type: "string", enum: ["agente", "global"], description: "Escopo da especialização (padrão agente)" },
    reason: { type: "string", description: "Justificativa da promoção/demissão" },
    confirm: { type: "boolean", description: "Confirmação explícita para notas não confirmadas ou promoção global" },
    limit: { type: "number", description: "Máximo de candidatos (padrão 30)" },
  },
  required: ["action"],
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

const mapSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["get", "list", "module", "refresh"],
      description: "Consulta o mapa geral/módulos do projeto ou atualiza o mapa",
    },
    module: { type: "string", description: "Caminho do módulo (ex.: memd/src/core) para action=module" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const planSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "list",
        "get",
        "create",
        "update",
        "add_step",
        "update_step",
        "checkpoint",
        "next",
        "start_step",
        "release_lease",
        "verify_step",
        "record_result",
      ],
      description: "Operação no plano versionado do projeto",
    },
    summary: { type: "string", description: "Resumo do resultado do builder (record_result)" },
    filesChanged: { type: "array", items: { type: "string" }, description: "Arquivos alterados (record_result)" },
    commands: { type: "array", items: { type: "string" }, description: "Comandos executados (record_result)" },
    tests: {
      type: "object",
      description: "Resultado de testes (record_result)",
      properties: {
        command: { type: "string" },
        passed: { type: "boolean" },
        output: { type: "string" },
      },
    },
    evidence: { type: "array", items: { type: "string" }, description: "Evidências textuais (record_result)" },
    evidenceSlotIds: { type: "array", items: { type: "string" }, description: "Turnos com evidência (record_result)" },
    blockers: { type: "array", items: { type: "string" }, description: "Bloqueios (record_result)" },
    memorySuggestions: { type: "array", items: { type: "string" }, description: "Sugestões de memória (record_result)" },
    planID: { type: "string", description: "ID do plano (plan_...)" },
    title: { type: "string", description: "Título do plano ou da etapa" },
    goal: { type: "string", description: "Objetivo do plano" },
    scope: { type: "string", description: "Escopo do plano" },
    acceptance: { type: "string", description: "Critérios de aceite (texto livre)" },
    doneWhen: {
      type: "array",
      description: "Critérios de aceite estruturados e verificáveis para a etapa",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: ["test", "command", "file_exists", "file_content", "commit", "manual"] },
          description: { type: "string" },
          command: { type: "string" },
          path: { type: "string" },
          pattern: { type: "string" },
          sha: { type: "string" },
          required: { type: "boolean" },
        },
        required: ["kind"],
      },
    },
    manualConfirmations: { type: "array", items: { type: "string" }, description: "IDs/descrições de critérios manuais confirmados" },
    appliedStrategyIDs: { type: "array", items: { type: "string" }, description: "Estratégias efetivamente aplicadas na tentativa (record_result)" },
    status: { type: "string", description: "Status do plano (ativo/concluido/abandonado) ou da etapa (pendente/fazendo/bloqueada/concluida)" },
    checkpoint: { type: "string", description: "Checkpoint atual (onde paramos/próximo passo)" },
    currentStepID: { type: "string", description: "ID da etapa atual" },
    risks: { type: "array", items: { type: "string" }, description: "Riscos/rollback do plano" },
    steps: {
      type: "array",
      description: "Etapas iniciais na criação do plano",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          acceptance: { type: "string" },
          doneWhen: { type: "array", items: { type: "object" } },
          dependsOn: { type: "array", items: { type: "string" } },
        },
      },
    },
    stepID: { type: "string", description: "ID da etapa para update_step" },
    description: { type: "string", description: "Descrição da etapa" },
    dependsOn: { type: "array", items: { type: "string" }, description: "IDs das etapas dependentes" },
    noteIDs: { type: "array", items: { type: "string" }, description: "Ponteiros para notas" },
    slotIDs: { type: "array", items: { type: "string" }, description: "Ponteiros para turnos" },
    files: { type: "array", items: { type: "string" }, description: "Ponteiros para arquivos" },
    commitSha: { type: "string", description: "Ponteiro para commit git do projeto" },
  },
  required: ["action"],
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
            hybrid: args.hybrid ?? true,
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
        const args = input as { text: string; type?: string; roles?: string[]; scope?: string };
        const guard = await resolveWriter(deps, context);
        if ("error" in guard) return { content: guard.error };
        const result = record(
          await guard.client.remember({
            project: guard.project,
            sessionID: String(context.sessionID),
            text: args.text,
            type: args.type,
            roles: args.roles,
            scope: args.scope,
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
      name: "memory_specialization",
      description:
        "Gerencia a memória de especialização dos agentes (camada cross-project): listar, candidatos, promover nota validada ou rebaixar (remover da especialização sem apagar a nota do projeto).",
      input: specializationSchema,
      execute: async (input, context) => {
        const args = input as {
          action: string;
          role?: string;
          noteID?: string;
          scope?: string;
          reason?: string;
          confirm?: boolean;
          limit?: number;
        };
        const guard =
          args.action === "promote" || args.action === "demote"
            ? await resolveWriter(deps, context)
            : await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        if (args.action === "list") {
          const result = record(await guard.client.specializations({ role: args.role }));
          const items = array(result.specializations) as Array<Record<string, unknown>>;
          if (!items.length) return { content: "Nenhuma especialização registrada." };
          const lines = items.map(
            (item) =>
              `- [${String(item.role)}|${String(item.scope)}] ${String(item.statement ?? "")} (${String(item.noteID)}${item.reason ? ` · ${String(item.reason)}` : ""})`,
          );
          return { content: lines.join("\n"), metadata: { total: items.length } };
        }
        if (args.action === "candidates") {
          const result = record(
            await guard.client.specializationCandidates({
              projectID: guard.project.id,
              role: args.role,
              limit: args.limit,
            }),
          );
          const items = array(result.candidates) as Array<Record<string, unknown>>;
          if (!items.length) return { content: "Nenhum candidato a especialização neste projeto." };
          const lines = items.map((item) => {
            const note = record(item.note);
            const roles = array(item.suggestedRoles).join(",");
            const flag = item.eligible ? "elegível" : "observação";
            return `- [${flag}] ${noteLine(note)} · papéis: ${roles || "—"}`;
          });
          return { content: lines.join("\n"), metadata: { candidates: items.length } };
        }
        if (args.action === "promote") {
          if (!args.noteID) return { content: "Informe o noteID para promover." };
          const result = record(
            await guard.client.promoteSpecialization({
              projectID: guard.project.id,
              noteID: args.noteID,
              role: args.role,
              scope: args.scope,
              reason: args.reason,
              confirm: args.confirm,
            }),
          );
          if (result.error) return { content: `Não promovi: ${String(result.error)}` };
          const specs = array(result.specializations) as Array<Record<string, unknown>>;
          const note = record(result.note);
          return {
            content: `Especialização promovida: ${String(note.statement ?? args.noteID)} (${specs
              .map((item) => `${String(item.role)}/${String(item.scope)}`)
              .join(", ")})`,
            metadata: { noteID: args.noteID, specializations: specs.length },
          };
        }
        if (args.action === "demote") {
          if (!args.noteID) return { content: "Informe o noteID para rebaixar." };
          const result = record(
            await guard.client.demoteSpecialization({
              projectID: guard.project.id,
              noteID: args.noteID,
              role: args.role,
              reason: args.reason,
            }),
          );
          return { content: `Especializações removidas: ${String(result.removed ?? 0)}` };
        }
        return { content: `Ação desconhecida: ${args.action}` };
      },
    });

    editor.add({
      name: "memory_forget",
      description:
        "Remove notas da memória. Sem confirm=true apenas lista candidatos com seus IDs; com confirm=true remove as notas indicadas. Nunca remova dados sem o pedido explícito do usuário.",
      input: forgetSchema,
      execute: async (input, context) => {
        const args = input as { query?: string; noteIDs?: string[]; confirm?: boolean };
        if (args.confirm && (!Array.isArray(args.noteIDs) || args.noteIDs.length === 0)) {
          return { content: "Informe noteIDs explícitos para confirmar a remoção; use query sem confirm para listar candidatos." };
        }
        const guard = await resolveWriter(deps, context);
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
        const guard = args.action === "list" ? await resolve(deps, context) : await resolveWriter(deps, context);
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
        const guard = args.action === "read" ? await resolve(deps, context) : await resolveWriter(deps, context);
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
      name: "memory_map",
      description:
        "Consulta o mapa automático do projeto: mapa geral, mapa de um módulo (arquivos, símbolos, dependências, testes, comandos) ou força a atualização do mapa.",
      input: mapSchema,
      execute: async (input, context) => {
        const args = input as { action: string; module?: string };
        const action = String(args.action ?? "get");
        const guard = action === "refresh" ? await resolveWriter(deps, context) : await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        if (action === "refresh") {
          const result = record(await guard.client.refreshMap(guard.project.id));
          const map = record(result.map);
          return {
            content: `Mapa atualizado: ${String(map.summary ?? "")}`,
            metadata: { modules: array(map.modules).length },
          };
        }
        if (action === "module") {
          const modulePath = args.module ?? "";
          if (!modulePath) return { content: "Informe o módulo (ex.: memd/src/core)." };
          const result = record(await guard.client.map(guard.project.id, modulePath));
          const mod = record(result.module);
          if (!mod.id) return { content: "Módulo não encontrado no mapa." };
          const files = array(mod.files) as Array<Record<string, unknown>>;
          const symbols = array(mod.symbols) as Array<Record<string, unknown>>;
          const lines = [
            `Módulo: ${String(mod.modulePath)}`,
            `Resumo: ${String(mod.summary)}`,
            `Depende de: ${array(mod.imports).join(", ") || "—"}`,
            `Usado por: ${array(mod.dependents).join(", ") || "—"}`,
            `Arquivos (${files.length}): ${files.map((file) => String(file.path)).join(", ")}`,
          ];
          if (symbols.length) lines.push(`Símbolos: ${symbols.slice(0, 40).map((symbol) => `${String(symbol.name)} (${String(symbol.kind)})`).join(", ")}`);
          if (array(mod.tests).length) lines.push(`Testes: ${array(mod.tests).join(", ")}`);
          if (array(mod.commands).length) lines.push(`Comandos: ${array(mod.commands).slice(0, 8).join(" | ")}`);
          return { content: lines.join("\n") };
        }
        const result = record(await guard.client.map(guard.project.id));
        const map = record(result.map);
        if (!map.id) return { content: "Mapa ainda não gerado. Use action=refresh para gerar agora." };
        const modules = array(result.modules) as Array<Record<string, unknown>>;
        const lines = [
          `Mapa do projeto: ${String(map.summary ?? "")}`,
          `Commit analisado: ${String(map.sourceCommitSha || "(sem git)")} · working tree: ${map.gitDirty ? "sujo" : "limpo"}`,
          `Módulos (${modules.length}):`,
        ];
        for (const mod of modules) {
          const name = String(mod.modulePath ?? "");
          const files = array(mod.files).length;
          const tests = array(mod.tests).length;
          const imports = array(mod.imports).join(", ");
          lines.push(`- ${name} (${files} arquivo(s), ${tests} teste(s))${imports ? ` → ${imports}` : ""}`);
        }
        if (array(map.commands).length) lines.push(`Comandos: ${array(map.commands).slice(0, 10).join(" | ")}`);
        return { content: lines.join("\n"), metadata: { modules: modules.length } };
      },
    });

    editor.add({
      name: "memory_snapshot",
      description:
        "Project Snapshot determinístico: lê o snapshot executivo do projeto (identidade, saúde, progresso, trabalho, memória, módulos, ponteiros), um snapshot de módulo ou força a atualização (refresh, apenas Software Engineer).",
      input: snapshotSchema,
      execute: async (input, context) => {
        const args = input as { action: string; module?: string };
        if (args.action === "refresh") {
          const guard = await resolveWriter(deps, context);
          if ("error" in guard) return { content: guard.error };
          const result = record(await guard.client.refreshSnapshot(guard.project.id));
          const snap = record(result.snapshot);
          return {
            content: `Snapshot atualizado: v${String(snap.version ?? "?")} (alterado: ${result.changed ? "sim" : "não"}) · módulos: ${String(result.moduleCount ?? 0)}`,
            metadata: { version: snap.version, changed: Boolean(result.changed) },
          };
        }
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        if (args.action === "module") {
          if (!args.module) return { content: "Informe o módulo (ex.: memd/src/core)." };
          const result = record(await guard.client.snapshot(guard.project.id, { level: "module", module: args.module }));
          const mod = record(result.module);
          if (!mod.modulePath) return { content: "Módulo não encontrado no snapshot." };
          return {
            content: clipText(JSON.stringify(mod, null, 2), 12_000),
            metadata: { modulePath: mod.modulePath, version: mod.hash },
          };
        }
        const result = record(await guard.client.snapshot(guard.project.id));
        const markdown = typeof result.markdown === "string" ? result.markdown : "";
        const snapshot = record(result.snapshot);
        if (!markdown && !snapshot.snapshotId) return { content: "Snapshot indisponível." };
        return {
          content: clipText(markdown || JSON.stringify(snapshot, null, 2), 12_000),
          metadata: { version: snapshot.version, snapshotId: snapshot.snapshotId },
        };
      },
    });

    editor.add({
      name: "memory_metacognition",
      description:
        "Relatório determinístico de metacognição do projeto: tentativas/falhas de plano, saúde de testes/ferramentas, orçamento e cache do modelo, utilidade dos canais RAG, erros recorrentes, candidatos a especialização e recomendações de processo baseadas em evidências.",
      input: metacognitionSchema,
      execute: async (input, context) => {
        const args = input as { days?: number; verbose?: boolean };
        const guard = await resolve(deps, context);
        if ("error" in guard) return { content: guard.error };
        const result = record(await guard.client.metacognition(guard.project.id, args.days));
        const report = record(result.report);
        if (args.verbose) {
          return { content: clipText(JSON.stringify(report, null, 2), 12_000) };
        }
        const text = typeof result.text === "string" ? result.text : "Relatório indisponível.";
        return {
          content: text,
          metadata: {
            recommendations: array(report.recommendations).length,
            hash: report.hash,
            tokens: result.tokens,
          },
        };
      },
    });

    editor.add({
      name: "memory_strategy",
      description:
        "Gerencia estratégias de engenharia validadas por experiência (cross-project): listar, recomendar por papel/contexto, criar candidata, registrar resultado (apply), validar (global exige confirm) ou aposentar. Não altera identidade canônica.",
      input: strategySchema,
      execute: async (input, context) => {
        const args = input as Record<string, unknown>;
        const action = String(args.action ?? "list");
        const readOnly = action === "list" || action === "recommend";
        const guard = readOnly ? await resolve(deps, context) : await resolveWriter(deps, context);
        if ("error" in guard) return { content: guard.error };
        if (readOnly) {
          const result = record(
            await guard.client.strategies(guard.project.id, {
              role: typeof args.role === "string" ? args.role : undefined,
              query: typeof args.query === "string" ? args.query : undefined,
              limit: typeof args.limit === "number" ? args.limit : undefined,
            }),
          );
          const items = array(action === "recommend" ? result.recommended : result.strategies) as Array<Record<string, unknown>>;
          if (!items.length) return { content: "Nenhuma estratégia encontrada." };
          const lines = items.map((item) => {
            const total = Number(item.total ?? 0);
            const reason = item.reason ?? `${String(item.helpful ?? 0)}/${total || Number(item.helpful ?? 0)} sucessos · confiança ${String(item.confidence ?? 0)}`;
            return `- [${String(item.status)}|${String(item.scope)}|${String(item.role || "geral")}] ${String(item.title)} (${String(item.id)}) — ${String(reason)}`;
          });
          return { content: lines.join("\n"), metadata: { total: items.length } };
        }
        if (action === "create") {
          const result = record(
            await guard.client.createStrategy({
              projectID: guard.project.id,
              role: typeof args.role === "string" ? args.role : undefined,
              scope: typeof args.scope === "string" ? args.scope : undefined,
              title: typeof args.title === "string" ? args.title : "",
              description: typeof args.description === "string" ? args.description : undefined,
              contextTags: Array.isArray(args.contextTags) ? args.contextTags : undefined,
              sourceNoteIDs: Array.isArray(args.sourceNoteIDs) ? args.sourceNoteIDs : undefined,
              confirm: args.confirm === true,
            }),
          );
          if (result.error) return { content: `Não criei estratégia: ${String(result.error)}` };
          const strategy = record(result.strategy);
          return { content: `Estratégia criada: ${String(strategy.title)} (${String(strategy.id)})`, metadata: { id: strategy.id } };
        }
        if (action === "select") {
          if (typeof args.strategyID !== "string" || !args.strategyID) return { content: "Informe strategyID." };
          const result = record(
            await guard.client.selectStrategy({
              strategyID: args.strategyID,
              projectID: guard.project.id,
              planID: typeof args.planID === "string" ? args.planID : undefined,
              stepID: typeof args.stepID === "string" ? args.stepID : undefined,
              sessionID: String(context.sessionID),
            }),
          );
          if (result.error) return { content: `Falha ao selecionar: ${String(result.error)}` };
          const tracking = record(result.tracking);
          return { content: `Estratégia selecionada para a etapa (${String(tracking.strategyID ?? args.strategyID)}).` };
        }
        if (action === "apply") {
          if (typeof args.strategyID !== "string" || !args.strategyID) return { content: "Informe strategyID." };
          const result = record(
            await guard.client.applyStrategy({
              strategyID: args.strategyID,
              projectID: guard.project.id,
              outcome: typeof args.outcome === "string" ? args.outcome : "blocked",
              evidence: typeof args.evidence === "string" ? args.evidence : undefined,
            }),
          );
          if (result.error) return { content: `Falha ao aplicar: ${String(result.error)}` };
          const strategy = record(result.strategy);
          return {
            content: `Estratégia atualizada: ${String(strategy.title)} · ${String(strategy.helpful)}/${String(strategy.total)} sucessos · status ${String(strategy.status)}`,
          };
        }
        if (typeof args.strategyID !== "string" || !args.strategyID) return { content: "Informe strategyID." };
        if (action === "validate") {
          const result = record(
            await guard.client.validateStrategy({
              strategyID: args.strategyID,
              confirm: args.confirm === true,
              reason: typeof args.reason === "string" ? args.reason : undefined,
            }),
          );
          if (result.error) return { content: `Não validei: ${String(result.error)}` };
          return { content: "Estratégia validada." };
        }
        if (action === "retire") {
          const result = record(
            await guard.client.retireStrategy({
              strategyID: args.strategyID,
              reason: typeof args.reason === "string" ? args.reason : undefined,
            }),
          );
          if (result.error) return { content: `Não aposentei: ${String(result.error)}` };
          return { content: "Estratégia aposentada." };
        }
        return { content: `Ação desconhecida: ${action}` };
      },
    });

    editor.add({
      name: "memory_focus",
      description:
        "Attention & Focus Manager determinístico: observa candidatos (janela de 6), seleciona foco principal, reavalia progresso verificado, suspende com checkpoint/Task Snapshot, retoma (detectando stale) e controla orçamento de exploração.",
      input: focusSchema,
      execute: async (input, context) => {
        const args = input as {
          action: string;
          workID?: string;
          checkpoint?: string;
          reason?: string;
          resumeWhen?: string[];
          nextAction?: string;
          force?: boolean;
          signalID?: string;
          kind?: string;
          all?: boolean;
        };
        const readOnly = args.action === "state" || args.action === "candidates" || args.action === "snapshots" || args.action === "signals" || args.action === "calibration";
        const guard = readOnly ? await resolve(deps, context) : await resolveWriter(deps, context);
        if ("error" in guard) return { content: guard.error };
        const sessionID = String(context.sessionID);
        const formatState = (state: Record<string, unknown>, candidates: unknown[] = []): string => {
          const lines = [
            `Foco: ${String(state.state ?? "?")} · ativo=${String(state.activeWorkID ?? "(nenhum)")} · progresso=${String(state.activeProgress ?? 0)} · exploração=${String(state.explorationCount ?? 0)} · sem-progresso=${String(state.reassessWithoutProgress ?? 0)}`,
          ];
          for (const item of candidates.slice(0, 6)) {
            const cand = record(item);
            lines.push(`- [${String(cand.score ?? 0)}] ${String(cand.workID)} · ${String(cand.title)} (${String(cand.reason)})`);
          }
          return lines.join("\n");
        };
        if (args.action === "signals") {
          const result = record(await guard.client.focusSignals(guard.project.id, "pendente"));
          const items = array(result.signals) as Array<Record<string, unknown>>;
          if (!items.length) return { content: "Nenhum sinal de atenção pendente." };
          return {
            content: items
              .map((item) => `- [${String(item.severity)}] ${String(item.kind)} · ${String(item.message)}${item.workID ? ` (${String(item.workID)})` : ""} [#${String(item.id)}]`)
              .join("\n"),
          };
        }
        if (args.action === "calibration") {
          const result = record(await guard.client.focusCalibration(guard.project.id));
          const metrics = record(result.metrics);
          const suggestions = array(result.suggestions) as Array<Record<string, unknown>>;
          const advice = array(result.advice);
          const lines = [
            `Calibração AFM (${String(result.minSamples ?? 2)}+ amostras): ${String(metrics.focusSuccesses ?? 0)}/${String(metrics.focusSamples ?? 0)} decisões produtivas (${Math.round(Number(metrics.focusSuccessRate ?? 0) * 100)}%) · trocas ${String(metrics.switchSamples ?? 0)} · retomadas ${String(metrics.resumeSamples ?? 0)} · stale ${String(metrics.staleResumes ?? 0)}`,
          ];
          for (const suggestion of suggestions) {
            lines.push(`- ${String(suggestion.parameter)}: ${String(suggestion.current)} → ${String(suggestion.suggested)} — ${String(suggestion.reason)}`);
          }
          if (!suggestions.length) lines.push("- sem ajustes sugeridos");
          for (const item of advice) lines.push(`! ${String(item)}`);
          return { content: lines.join("\n") };
        }
        if (args.action === "scan") {
          const result = record(await guard.client.focusAction("scan", { projectID: guard.project.id }));
          return { content: `Varredura de atenção: ${String(result.created ?? 0)} novo(s), ${String(result.updated ?? 0)} atualizado(s), ${String(result.resolved ?? 0)} resolvido(s).` };
        }
        if (args.action === "ack") {
          const result = record(
            await guard.client.focusAction("signals/ack", {
              projectID: guard.project.id,
              ...(args.signalID ? { id: args.signalID } : {}),
              ...(args.kind ? { kind: args.kind } : {}),
              ...(args.all ? { all: true } : {}),
            }),
          );
          if (result.error) return { content: `Falha ao reconhecer sinal: ${String(result.error)}` };
          return { content: `Sinal(is) reconhecido(s): ${String(result.acknowledged ?? 0)}.` };
        }
        if (args.action === "state" || args.action === "candidates") {
          const result = record(
            args.action === "state"
              ? await guard.client.focusState(guard.project.id, sessionID, String(context.agent ?? ""))
              : await guard.client.focusCandidates(guard.project.id, sessionID, String(context.agent ?? "")),
          );
          if (args.action === "candidates") {
            const candidates = array(result.candidates);
            return {
              content: candidates.length
                ? candidates.map((item) => {
                    const cand = record(item);
                    return `- [${String(cand.score ?? 0)}] ${String(cand.workID)} · ${String(cand.title)} — ${String(cand.reason)}`;
                  }).join("\n")
                : "Nenhum candidato.",
            };
          }
          return { content: formatState(record(result.state), array(result.candidates)) };
        }
        if (args.action === "snapshots") {
          const result = record(await guard.client.focusSnapshots(guard.project.id, args.workID));
          const items = array(result.snapshots) as Array<Record<string, unknown>>;
          if (!items.length) return { content: "Nenhuma tarefa suspensa." };
          return {
            content: items
              .map((item) => `- [${String(item.status)}] ${String(item.workID)} · ${String(item.title)}${item.pauseReason ? ` (${String(item.pauseReason)})` : ""}`)
              .join("\n"),
          };
        }
        const action = args.action;
        const result = record(
          await guard.client.focusAction(action, {
            projectID: guard.project.id,
            sessionID,
            agent: typeof context.agent === "string" ? context.agent : undefined,
            ...(args.workID ? { workID: args.workID } : {}),
            ...(args.checkpoint ? { checkpoint: args.checkpoint } : {}),
            ...(args.reason ? { reason: args.reason } : {}),
            ...(args.resumeWhen ? { resumeWhen: args.resumeWhen } : {}),
            ...(args.nextAction ? { nextAction: args.nextAction } : {}),
            ...(args.force ? { force: true } : {}),
          }),
        );
        if (result.error) return { content: `Falha no foco: ${String(result.error)}` };
        if (action === "observe") return { content: formatState(record(result.state), array(result.candidates)) };
        if (action === "select") {
          const candidate = record(result.candidate);
          return {
            content: `Foco selecionado: ${String(candidate.workID ?? "")} · ${String(candidate.title ?? "")} (score ${String(candidate.score ?? 0)})${result.switched ? " · troca de foco" : ""}${result.needsReassess ? " · reavaliar foco principal" : ""}`,
          };
        }
        if (action === "reassess") {
          const suggestion = result.switchSuggested ? record(result.switchSuggested) : null;
          return {
            content: `Reavaliação: ${String(result.decision)} (progresso Δ=${String(result.progressDelta ?? 0)}) · estado ${String(record(result.state).state ?? "")}${suggestion ? ` · troca sugerida: ${String(suggestion.workID ?? "")} (${String(suggestion.title ?? "")})` : ""}`,
          };
        }
        if (action === "suspend") {
          const snap = record(result.snapshot);
          return { content: `Tarefa suspensa: ${String(snap.workID ?? "")} · snapshot ${String(snap.id ?? "")}` };
        }
        if (action === "resume") {
          const snap = record(result.snapshot);
          return {
            content: `Tarefa retomada: ${String(snap.workID ?? "")}${result.stale ? " · ATENÇÃO: código mudou desde a suspensão (snapshot stale)" : ""}`,
          };
        }
        if (action === "explore") {
          return { content: `Exploração ${String(result.explorationCount ?? 0)}/${String(result.budget ?? 0)}` };
        }
        return { content: JSON.stringify(result).slice(0, 4000) };
      },
    });

    editor.add({
      name: "memory_plan",
      description:
        "Gerencia o plano versionado do projeto (SQLite + espelho git): listar, criar, ver, atualizar plano, adicionar/atualizar etapas com dependências e ponteiros, e salvar checkpoint.",
      input: planSchema,
      execute: async (input, context) => {
        const args = input as Record<string, unknown>;
        const action = String(args.action ?? "list");
        const readOnlyPlanActions = new Set(["list", "get", "next", "verify_step"]);
        const guard = readOnlyPlanActions.has(action) ? await resolve(deps, context) : await resolveWriter(deps, context);
        if ("error" in guard) return { content: guard.error };
        const sessionID = String(context.sessionID);
        const formatPlan = (plan: Record<string, unknown>): string => {
          const steps = array(plan.steps) as Array<Record<string, unknown>>;
          const current = steps.find((step) => step.id === plan.currentStepID);
          const lines = [
            `Plano: ${String(plan.title ?? "")} (${String(plan.status ?? "")}) [${String(plan.id ?? "")}]`,
            `Objetivo: ${String(plan.goal ?? "")}`,
            `Checkpoint: ${String(plan.checkpoint ?? "(vazio)")}`,
            `Etapa atual: ${current ? `[${String(current.status)}] ${String(current.title)}` : "(nenhuma)"}`,
          ];
          if (steps.length) {
            lines.push("Etapas:");
            for (const step of steps) {
              const dep = Array.isArray(step.dependsOn) && step.dependsOn.length ? ` (depende: ${(step.dependsOn as string[]).join(", ")})` : "";
              lines.push(`- [${String(step.status)}] ${String(step.title)} (${String(step.id)})${dep}`);
            }
          }
          return lines.join("\n");
        };
        if (action === "list") {
          const result = record(await guard.client.plans(guard.project.id));
          const plans = array(result.plans) as Array<Record<string, unknown>>;
          if (!plans.length) return { content: "Nenhum plano cadastrado neste projeto." };
          return {
            content: plans.map((plan) => `- [${String(plan.status)}] ${String(plan.title)} (${String(plan.id)})`).join("\n"),
            metadata: { plans: plans.length },
          };
        }
        const planID = typeof args.planID === "string" ? args.planID : "";
        if (action === "verify_step") {
          if (!planID) return { content: "Informe o planID." };
          const stepID = typeof args.stepID === "string" ? args.stepID : "";
          if (!stepID) return { content: "Informe o stepID." };
          const result = record(
            await guard.client.planVerify({
              projectID: guard.project.id,
              planID,
              stepID,
              tests: args.tests && typeof args.tests === "object" ? args.tests : undefined,
              evidence: Array.isArray(args.evidence) ? args.evidence : undefined,
              evidenceSlotIds: Array.isArray(args.evidenceSlotIds) ? args.evidenceSlotIds : undefined,
              commitSha: typeof args.commitSha === "string" ? args.commitSha : undefined,
              manualConfirmations: Array.isArray(args.manualConfirmations) ? args.manualConfirmations : undefined,
            }),
          );
          const results = array(result.results) as Array<Record<string, unknown>>;
          const missing = array(result.missing);
          const lines = [
            `Critérios: ${result.ok ? "atendidos" : `pendentes (${missing.join(", ")})`} (${results.length})`,
          ];
          for (const item of results) {
            const refs = array(item.verifiedBy).join(",");
            lines.push(
              `- [${item.ok ? "✓" : "✗"}] ${String(item.kind)}:${String(item.id)} ${String(item.description)}${item.ok ? ` (${refs})` : ` — ${String(item.error ?? "não atendido")}`}`,
            );
          }
          return { content: lines.join("\n"), metadata: { ok: Boolean(result.ok), missing } };
        }
        if (action === "get") {
          if (!planID) return { content: "Informe o planID." };
          const result = record(await guard.client.plan(guard.project.id, planID));
          const plan = record(result.plan);
          if (!plan.id) return { content: "Plano não encontrado." };
          return { content: formatPlan(plan) };
        }
        if (action === "next") {
          const result = record(await guard.client.planNext(guard.project.id, planID || undefined));
          const plan = record(result.plan);
          if (!plan.id) return { content: "Nenhum plano ativo/plano não encontrado." };
          const current = record(result.currentStep);
          const nextReady = record(result.nextReadyStep);
          const blocked = array(result.blockedSteps) as Array<Record<string, unknown>>;
          const hints = array(result.moduleHints) as Array<Record<string, unknown>>;
          const lines = [
            `Plano: ${String(plan.title ?? "")} (${String(plan.status ?? "")}) [${String(plan.id ?? "")}]`,
            `Mapa: ${String(result.mapSummary ?? "")}`,
            `Etapa atual: ${current.id ? `[${String(current.status)}] ${String(current.title)} (${String(current.id)})` : "(nenhuma)"}`,
          ];
          if (current.acceptance) lines.push(`Aceite: ${String(current.acceptance)}`);
          if (nextReady.id) lines.push(`Próxima pronta: ${String(nextReady.title)} (${String(nextReady.id)})`);
          if (blocked.length) lines.push(`Bloqueadas: ${blocked.map((b) => `${String(b.title)} (${String(b.id)})`).join("; ")}`);
          const run = record(result.run);
          if (run.state) {
            const lease = record(run.lease);
            lines.push(
              `Execução: ${String(run.state)} · tentativas da etapa: ${String(run.failedAttemptsCurrentStep ?? 0)}/3 · ciclos sem progresso: ${String(run.noProgressCycles ?? 0)}/5`,
            );
            if (lease.sessionID) {
              lines.push(
                `Lease: sessão ${String(lease.sessionID)} (${lease.active ? "ativa" : "expirada"}, expira ${new Date(Number(lease.expiresAt ?? 0)).toISOString()})`,
              );
            }
          }
          if (hints.length) lines.push(`Módulos: ${hints.map((h) => String(h.summary ?? h.modulePath)).join(" | ")}`);
          return { content: lines.join("\n") };
        }
        if (action === "record_result") {
          const planIDForResult = planID;
          const stepID = typeof args.stepID === "string" ? args.stepID : "";
          const resultStatus = typeof args.status === "string" ? args.status : "";
          if (!planIDForResult || !stepID || !resultStatus) return { content: "Informe planID, stepID e status (completed|failed|blocked)." };
          try {
            const result = record(
              await guard.client.planResult({
                projectID: guard.project.id,
                planID: planIDForResult,
                stepID,
                sessionID,
                status: resultStatus,
                summary: typeof args.summary === "string" ? args.summary : undefined,
                filesChanged: Array.isArray(args.filesChanged) ? args.filesChanged : undefined,
                commands: Array.isArray(args.commands) ? args.commands : undefined,
                tests: args.tests && typeof args.tests === "object" ? args.tests : undefined,
                manualConfirmations: Array.isArray(args.manualConfirmations) ? args.manualConfirmations : undefined,
                appliedStrategyIDs: Array.isArray(args.appliedStrategyIDs) ? args.appliedStrategyIDs : undefined,
                evidence: Array.isArray(args.evidence) ? args.evidence : undefined,
                evidenceSlotIds: Array.isArray(args.evidenceSlotIds) ? args.evidenceSlotIds : undefined,
                commitSha: typeof args.commitSha === "string" ? args.commitSha : undefined,
                blockers: Array.isArray(args.blockers) ? args.blockers : undefined,
                memorySuggestions: Array.isArray(args.memorySuggestions) ? args.memorySuggestions : undefined,
              }),
            );
            if (!result.plan) return { content: `Falha ao registrar resultado: ${String(result.error ?? "plano/etapa inexistente")}` };
            const nextReady = record(result.nextReadyStep);
            const run = record(result.run);
            const runInfo = run.state ? ` · execução: ${String(run.state)}` : "";
            return {
              content: `Resultado registrado (${resultStatus})${runInfo}. Próxima etapa: ${nextReady.id ? `${String(nextReady.title)} (${String(nextReady.id)})` : "(nenhuma)"}`,
            };
          } catch (error) {
            return { content: `Falha ao registrar resultado: ${(error as Error).message}` };
          }
        }
        if (action === "create") {
          const result = record(
            await guard.client.createPlan({
              project: guard.project,
              sessionID,
              title: typeof args.title === "string" ? args.title : undefined,
              goal: typeof args.goal === "string" ? args.goal : undefined,
              scope: typeof args.scope === "string" ? args.scope : undefined,
              acceptance: typeof args.acceptance === "string" ? args.acceptance : undefined,
              risks: Array.isArray(args.risks) ? (args.risks as string[]) : undefined,
              steps: Array.isArray(args.steps) ? (args.steps as Array<Record<string, unknown>>) : undefined,
            }),
          );
          const plan = record(result.plan);
          if (!plan.id) return { content: `Falha ao criar plano: ${String(result.error ?? "erro")}` };
          return { content: `Plano criado: ${String(plan.title)} (${String(plan.id)})`, metadata: { planID: plan.id } };
        }
        if (!planID) return { content: "Informe o planID." };
        if (action === "start_step") {
          const stepID = typeof args.stepID === "string" ? args.stepID : undefined;
          const result = record(
            await guard.client.planStart({
              projectID: guard.project.id,
              planID,
              sessionID,
              ...(stepID ? { stepID } : {}),
            }),
          );
          if (result.error) return { content: `Não iniciei a etapa: ${String(result.error)}` };
          const plan = record(result.plan);
          const run = record(result.run);
          const lines = [
            `Etapa iniciada: ${String(result.startedStepID ?? stepID ?? "")} (tentativa ${String(result.attempt ?? "?")})`,
            `Execução: ${String(run.state ?? "")}`,
          ];
          lines.push(plan.id ? formatPlan(plan) : "");
          return { content: lines.filter(Boolean).join("\n"), metadata: { stepID: result.startedStepID, attempt: result.attempt } };
        }
        if (action === "release_lease") {
          const result = record(
            await guard.client.planRelease({ projectID: guard.project.id, planID, sessionID }),
          );
          if (result.error) return { content: `Não liberei o lease: ${String(result.error)}` };
          return { content: "Lease do plano liberado." };
        }
        if (action === "update") {
          const result = record(
            await guard.client.updatePlan({
              projectID: guard.project.id,
              planID,
              ...(typeof args.title === "string" ? { title: args.title } : {}),
              ...(typeof args.goal === "string" ? { goal: args.goal } : {}),
              ...(typeof args.scope === "string" ? { scope: args.scope } : {}),
              ...(typeof args.acceptance === "string" ? { acceptance: args.acceptance } : {}),
              ...(typeof args.status === "string" ? { status: args.status } : {}),
              ...(typeof args.checkpoint === "string" ? { checkpoint: args.checkpoint } : {}),
              ...(typeof args.currentStepID === "string" ? { currentStepID: args.currentStepID } : {}),
              ...(Array.isArray(args.risks) ? { risks: args.risks } : {}),
            }),
          );
          const plan = record(result.plan);
          return { content: plan.id ? formatPlan(plan) : "Plano não encontrado." };
        }
        if (action === "add_step" || action === "update_step") {
          const stepID = typeof args.stepID === "string" ? args.stepID : "";
          if (action === "update_step" && !stepID) return { content: "Informe o stepID." };
          const result = record(
            await guard.client.planStep({
              projectID: guard.project.id,
              planID,
              ...(stepID ? { stepID } : {}),
              ...(typeof args.title === "string" ? { title: args.title } : {}),
              ...(typeof args.description === "string" ? { description: args.description } : {}),
              ...(typeof args.status === "string" ? { status: args.status } : {}),
              ...(typeof args.acceptance === "string" ? { acceptance: args.acceptance } : {}),
              ...(Array.isArray(args.doneWhen) ? { doneWhen: args.doneWhen } : {}),
              ...(Array.isArray(args.dependsOn) ? { dependsOn: args.dependsOn } : {}),
              ...(Array.isArray(args.noteIDs) ? { noteIDs: args.noteIDs } : {}),
              ...(Array.isArray(args.slotIDs) ? { slotIDs: args.slotIDs } : {}),
              ...(Array.isArray(args.files) ? { files: args.files } : {}),
              ...(typeof args.commitSha === "string" ? { commitSha: args.commitSha } : {}),
            }),
          );
          const plan = record(result.plan);
          if (!plan.id) return { content: `Falha ao atualizar etapa: ${String(result.error ?? "plano ou etapa inexistente")}` };
          return { content: formatPlan(plan) };
        }
        if (action === "checkpoint") {
          if (typeof args.checkpoint !== "string") return { content: "Informe o checkpoint." };
          const result = record(
            await guard.client.planCheckpoint({
              projectID: guard.project.id,
              planID,
              checkpoint: args.checkpoint,
              ...(typeof args.currentStepID === "string" ? { currentStepID: args.currentStepID } : {}),
            }),
          );
          const plan = record(result.plan);
          return { content: plan.id ? formatPlan(plan) : "Plano não encontrado." };
        }
        return { content: `Ação desconhecida: ${action}` };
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
