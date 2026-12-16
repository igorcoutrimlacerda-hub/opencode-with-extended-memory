import type { Plugin } from "@opencode/plugin";
import type { ProjectRef } from "./identity.ts";
import { projectForSession as resolveProjectForSession, type Deps } from "./deps.ts";

const HELP = [
  "Memória estendida — comandos",
  "/memoria                 status e ajuda",
  "/memoria buscar <termo>  busca notas e turnos",
  "/memoria notas [termo]   lista notas do projeto",
  "/memoria lembrar <texto> registra uma nota explícita",
  "/memoria esquecer <termo> mostra candidatos para remoção",
  "/memoria esquecer-confirmar <ids> remove as notas",
  "/memoria tarefas         tarefas abertas",
  "/memoria checklist       checklist aprendido",
  "/memoria episodios       episódios consolidados",
  "/memoria sono            roda a consolidação agora",
  "/memoria guia            regenera o guia do projeto",
  "/memoria exportar        exporta a memória em markdown",
  "/memoria stats           métricas de memória e tokens",
  "/memoria reindexar       gera aliases semânticos (DeepSeek) para notas",
  "/memoria plano [ver <id>] lista planos ou mostra um plano",
  "/memoria mapa [módulo]   mostra o mapa geral ou de um módulo",
  "/memoria mapa atualizar  regenera o mapa do projeto agora",
  "/memoria git             mostra commits do repositório git de memória",
  "/memoria restaurar <sha> <note|plan> <id> restaura snapshot do ledger",
  "/memoria sincronizar     importa edições manuais de planos/notas do repo git",
].join("\n");

function clip(text: string, max = 12_000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[saída truncada]`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function line(item: unknown): string {
  const note = asRecord(item);
  const status = typeof note.status === "string" ? note.status : "";
  const type = typeof note.type === "string" ? note.type : "";
  const statement = typeof note.statement === "string" ? note.statement : "";
  const id = typeof note.id === "string" ? note.id : "";
  const prefix = [status, type].filter(Boolean).join("|");
  return `- ${prefix ? `[${prefix}] ` : ""}${statement}${id ? `  (${id})` : ""}`;
}

export async function registerCommands(ctx: Plugin.Context, deps: Deps): Promise<void> {
  const projectForSession = (sessionID: string): Promise<ProjectRef | undefined> => resolveProjectForSession(deps, sessionID);

  const respond = async (sessionID: string, text: string): Promise<void> => {
    await ctx.session.synthetic({ sessionID, text: clip(text), description: "memória" });
  };

  const run = async (sessionID: string, argsRaw: string): Promise<string> => {
    const args = argsRaw.replace(/^\/(memoria|mem)\b/i, "").trim();
    const [verb = "", ...rest] = args.split(/\s+/);
    const tail = args.slice(verb.length).trim();
    const client = await deps.ensure();
    if (!client) return "memd indisponível. Verifique ~/.memd/service.json ou rode `memdctl start`.";
    const project = await projectForSession(sessionID);
    if (!project) return "Não consegui identificar o projeto desta sessão.";
    try {
      const session = await deps.sessionInfo(sessionID);
      if (session && !session.parentID && session.agent === "software-engineer") {
        await client.ensureWriterCapability({
          sessionID,
          agent: session.agent,
          projectID: project.id,
          parentID: session.parentID,
        });
      }
    } catch {
      // comandos de leitura seguem sem capability
    }

    switch (verb.toLowerCase()) {
      case "":
      case "status":
      case "ajuda":
      case "help": {
        const status = asRecord(await client.status().catch(() => ({})));
        const counts = asRecord(status.counts);
        const llm = asRecord(status.llm);
        const blocked = typeof llm.blockedUntil === "number" && llm.blockedUntil > Date.now();
        const summary = [
          `Projeto: ${project.directory}`,
          `Notas: ${String(counts.notes ?? "?")} (hipóteses: ${String(counts.hypotheses ?? "?")})`,
          `Turnos: ${String(counts.slots ?? "?")} · episódios: ${String(counts.episodes ?? "?")} · tarefas abertas: ${String(counts.tasks ?? "?")}`,
          `Jobs pendentes: ${String(counts.pendingJobs ?? "?")}${blocked ? " · modelo auxiliar em espera (limite de uso)" : ""}`,
        ].join("\n");
        return `${summary}\n\n${HELP}`;
      }
      case "buscar":
      case "search": {
        if (!tail) return "Uso: /memoria buscar <termo>";
        const result = asRecord(await client.search({ projectID: project.id, query: tail, limit: 12 }));
        const notes = asArray(result.notes);
        const slots = asArray(result.slots);
        const lines = [`Busca por: ${tail}`, ""];
        if (notes.length) {
          lines.push("Notas:");
          for (const note of notes) {
            const item = asRecord(note);
            lines.push(`${line(note)}  score=${String(item.score ?? "")}`);
          }
        }
        if (slots.length) {
          lines.push("", "Turnos:");
          for (const slot of slots) {
            const item = asRecord(slot);
            const text = String(item.user_text ?? "").replace(/\s+/g, " ").slice(0, 240);
            lines.push(`- ${String(item.id ?? "")}: ${text}`);
          }
        }
        if (!notes.length && !slots.length) lines.push("(nada encontrado)");
        return lines.join("\n");
      }
      case "notas":
      case "notes": {
        const result = asRecord(await client.notes(project.id, tail, 80));
        const notes = asArray(result.notes);
        if (!notes.length) return "Nenhuma nota registrada neste projeto.";
        return [`Notas de ${project.directory}:`, ...notes.map(line)].join("\n");
      }
      case "lembrar":
      case "remember": {
        if (!tail) return "Uso: /memoria lembrar <texto>";
        const result = asRecord(await client.remember({ project, sessionID, text: tail }));
        const note = asRecord(result.note);
        if (typeof note.statement === "string") {
          return `${result.duplicate ? "Nota já existente, reforçada" : "Nota registrada"}: ${note.statement}`;
        }
        return `Não registrei: ${String(result.rejected ?? "motivo desconhecido")}`;
      }
      case "esquecer":
      case "forget": {
        if (!tail) return "Uso: /memoria esquecer <termo>";
        const result = asRecord(await client.forget({ projectID: project.id, query: tail }));
        const candidates = asArray(result.candidates);
        if (!candidates.length) return "Nenhuma nota correspondente encontrada.";
        const ids = candidates.map((candidate) => String(asRecord(candidate).id ?? "")).filter(Boolean);
        return [
          "Candidatos (nada foi removido ainda):",
          ...candidates.map(line),
          "",
          `Para remover: /memoria esquecer-confirmar ${ids.join(" ")}`,
        ].join("\n");
      }
      case "esquecer-confirmar":
      case "forget-confirm": {
        const ids = rest.filter((value) => value.startsWith("note_"));
        if (!ids.length) return "Informe os ids das notas (note_...).";
        const result = asRecord(await client.forget({ projectID: project.id, noteIDs: ids, confirm: true }));
        return `Notas removidas: ${String(result.deleted ?? 0)} · turnos removidos: ${String(result.slotsDeleted ?? 0)}`;
      }
      case "tarefas":
      case "tarefas-concluir":
      case "tasks": {
        if (verb.toLowerCase() === "tarefas-concluir") {
          const id = rest[0];
          if (!id) return "Uso: /memoria tarefas-concluir <task_id>";
          const response = asRecord(await client.updateTask(project.id, { id, state: "concluida" }));
          return asRecord(response.task).id ? "Tarefa concluída." : "Não encontrei essa tarefa.";
        }
        const result = asRecord(await client.tasks(project.id));
        const tasks = asArray(result.tasks);
        if (!tasks.length) return "Nenhuma tarefa aberta.";
        return [
          "Tarefas abertas:",
          ...tasks.map((task) => {
            const item = asRecord(task);
            return `- ${String(item.title ?? "")}${item.next_steps ? ` — ${String(item.next_steps)}` : ""}  (${String(item.id ?? "")})`;
          }),
        ].join("\n");
      }
      case "checklist": {
        const result = asRecord(await client.checklist(project.id));
        const items = asArray(result.items);
        if (!items.length) return "Nenhum item de checklist aprendido ainda.";
        return [
          "Checklist:",
          ...items.map((entry) => {
            const item = asRecord(entry);
            return `- [${String(item.status ?? "")}] ${String(item.instruction ?? "")} (confirmações: ${String(item.confirmations ?? 0)})`;
          }),
        ].join("\n");
      }
      case "episodios":
      case "episódios":
      case "episodes": {
        const result = asRecord(await client.episodes(project.id));
        const episodes = asArray(result.episodes);
        if (!episodes.length) return "Nenhum episódio consolidado ainda.";
        return [
          "Episódios:",
          ...episodes.slice(0, 20).map((entry) => {
            const item = asRecord(entry);
            const lesson = item.lesson ? ` → ${String(item.lesson)}` : "";
            return `- [${String(item.state ?? "")}] ${String(item.goal ?? "").slice(0, 160)}${lesson}`;
          }),
        ].join("\n");
      }
      case "sono":
      case "sleep": {
        const result = asRecord(await client.sleep(project.id));
        return [
          "Consolidação executada.",
          `Episódios novos: ${String(result.episodes ?? 0)} · notas mescladas: ${String(result.merged ?? 0)}`,
          `Episódios na fila do modelo: ${String(result.queuedEpisodes ?? 0)} · guia: ${String(result.guide ?? "")}`,
        ].join("\n");
      }
      case "guia":
      case "guide": {
        const result = asRecord(await client.guide(project.id));
        return `Guia regenerado (${String(result.written ?? "memória interna")}). ${String(result.text ?? "").length} caracteres.`;
      }
      case "exportar":
      case "export": {
        const result = await client.exportMarkdown(project.id);
        return result.markdown;
      }
      case "stats": {
        const stats = asRecord(await client.stats(project.id));
        const totals = asRecord(stats.totals);
        const model = asRecord(stats.model);
        const auxiliary = asRecord(stats.auxiliary);
        return [
          `Notas: ${String(totals.notes ?? 0)} (hipóteses: ${String(totals.hypotheses ?? 0)})`,
          `Episódios: ${String(totals.episodes ?? 0)} · tarefas abertas: ${String(totals.openTasks ?? 0)} · checklist ativo: ${String(totals.checklistActive ?? 0)}`,
          `Modelo principal (30d): ${String(model.calls ?? 0)} passos · entrada ${String(model.inputTokens ?? 0)} · cache lido ${String(model.cacheRead ?? 0)} (${Math.round(Number(model.cacheHitRate ?? 0) * 100)}%) · custo $${String(model.costUSD ?? 0)}`,
          `Modelo auxiliar (30d): ${String(auxiliary.calls ?? 0)} chamadas · ${String(auxiliary.inputTokens ?? 0)} tokens de entrada`,
        ].join("\n");
      }
      case "revalidar": {
        const result = asRecord(await client.revalidate(project.id));
        return `Revalidação: ${String(result.checked ?? 0)} notas verificadas · ${String(result.stale ?? 0)} desatualizadas.`;
      }
      case "reindexar":
      case "alias":
      case "aliases": {
        const result = asRecord(await client.backfillAliases(project.id));
        return result.queued
          ? "Reindexação semântica enfileirada (aliases gerados via DeepSeek)."
          : "Nada a reindexar ou já existe um job de aliases pendente.";
      }
      case "metacognicao":
      case "metacognition": {
        const days = Number(tail) > 0 ? Number(tail) : 30;
        const result = asRecord(await client.metacognition(project.id, days));
        return typeof result.text === "string" ? result.text : "Relatório indisponível.";
      }
      case "snapshot": {
        if (tail === "atualizar" || tail === "refresh") {
          const result = asRecord(await client.refreshSnapshot(project.id));
          const snap = asRecord(result.snapshot);
          return `Snapshot atualizado: v${String(snap.version ?? "?")} (alterado: ${result.changed ? "sim" : "não"})`;
        }
        const result = asRecord(await client.snapshot(project.id));
        return typeof result.markdown === "string" ? result.markdown : "Snapshot indisponível.";
      }
      case "plano":
      case "plan": {
        const sub = (rest[0] ?? "").toLowerCase();
        if (sub === "ver" || sub === "get") {
          const planID = rest[1];
          if (!planID) return "Uso: /memoria plano ver <planID>";
          const result = asRecord(await client.plan(project.id, planID));
          const plan = asRecord(result.plan);
          if (!plan.id) return "Plano não encontrado.";
          const steps = asArray(plan.steps);
          const lines = [
            `Plano: ${String(plan.title)} [${String(plan.status)}] (${String(plan.id)})`,
            `Objetivo: ${String(plan.goal ?? "")}`,
            `Checkpoint: ${String(plan.checkpoint || "(vazio)")}`,
          ];
          if (steps.length) {
            lines.push("Etapas:");
            for (const entry of steps) {
              const step = asRecord(entry);
              lines.push(`- [${String(step.status)}] ${String(step.title)} (${String(step.id)})`);
            }
          }
          return lines.join("\n");
        }
        const result = asRecord(await client.plans(project.id));
        const plans = asArray(result.plans);
        if (!plans.length) return "Nenhum plano cadastrado neste projeto.";
        return [
          "Planos:",
          ...plans.map((entry) => {
            const plan = asRecord(entry);
            return `- [${String(plan.status)}] ${String(plan.title)} (${String(plan.id)})`;
          }),
        ].join("\n");
      }
      case "mapa":
      case "map": {
        const sub = tail.trim();
        if (sub === "atualizar" || sub === "refresh") {
          const result = asRecord(await client.refreshMap(project.id));
          const map = asRecord(result.map);
          return `Mapa atualizado: ${String(map.summary ?? "")}`;
        }
        if (sub) {
          const result = asRecord(await client.map(project.id, sub));
          const mod = asRecord(result.module);
          if (!mod.id) return "Módulo não encontrado no mapa.";
          return [
            `Módulo: ${String(mod.modulePath)}`,
            `Resumo: ${String(mod.summary ?? "")}`,
            `Depende de: ${asArray(mod.imports).join(", ") || "—"}`,
            `Usado por: ${asArray(mod.dependents).join(", ") || "—"}`,
            `Arquivos: ${asArray(mod.files).map((file) => String(asRecord(file).path ?? "")).join(", ")}`,
            `Símbolos: ${asArray(mod.symbols).slice(0, 30).map((symbol) => String(asRecord(symbol).name ?? "")).join(", ") || "—"}`,
            `Testes: ${asArray(mod.tests).join(", ") || "—"}`,
          ].join("\n");
        }
        const result = asRecord(await client.map(project.id));
        const map = asRecord(result.map);
        if (!map.id) return "Mapa ainda não gerado. Use /memoria mapa atualizar.";
        const modules = asArray(result.modules);
        return [
          `Mapa: ${String(map.summary ?? "")}`,
          `Commit: ${String(map.sourceCommitSha || "(sem git)")} · working tree: ${map.gitDirty ? "sujo" : "limpo"}`,
          "Módulos:",
          ...modules.map((entry) => {
            const mod = asRecord(entry);
            const imports = asArray(mod.imports).join(", ");
            return `- ${String(mod.modulePath)}${imports ? ` → ${imports}` : ""}`;
          }),
        ].join("\n");
      }
      case "git":
      case "ledger": {
        const result = asRecord(await client.ledger(project.id));
        const commits = asArray(result.commits);
        if (!commits.length) return `Nenhum commit de memória ainda. Pendentes: ${String(result.pending ?? 0)}.`;
        return [
          `Repositório local: ${String(result.repo ?? "")} · eventos pendentes: ${String(result.pending ?? 0)}`,
          "Commits:",
          ...commits.slice(0, 10).map((entry) => {
            const commit = asRecord(entry);
            return `- ${String(commit.sha ?? "").slice(0, 10)} ${String(commit.summary ?? "")}`;
          }),
        ].join("\n");
      }
      case "sincronizar":
      case "sync": {
        const result = asRecord(await client.pullLedger(project.id));
        return `Sincronização do git: ${String(result.updated ?? 0)} atualização(ões) (planos: ${String(result.plans ?? 0)}, notas: ${String(result.notes ?? 0)}).`;
      }
      case "restaurar":
      case "restore": {
        const commitSha = rest[0] ?? "";
        const entityType = rest[1] ?? "";
        const entityID = rest[2] ?? "";
        if (!commitSha || !entityType || !entityID) {
          return "Uso: /memoria restaurar <commitSha> <note|plan> <id>";
        }
        const result = asRecord(
          await client.restoreLedger({ projectID: project.id, commitSha, entityType, entityID }),
        );
        return result.restored
          ? `Restaurado ${entityType} ${entityID} a partir do commit ${commitSha.slice(0, 10)}.`
          : `Falha ao restaurar: ${String(result.error ?? "motivo desconhecido")}`;
      }
      default:
        return `Comando desconhecido: ${verb}\n\n${HELP}`;
    }
  };

  const execute = async (input: { sessionID: string; prompt: { text: string } }) => {
    try {
      const text = await run(String(input.sessionID), input.prompt.text ?? "");
      await respond(String(input.sessionID), text);
    } catch (error) {
      await respond(String(input.sessionID), `Falha na memória: ${(error as Error).message}`);
    }
  };

  await ctx.command.transform((editor) => {
    editor.add({
      name: "memoria",
      description: "Consulta e mantém a memória estendida do projeto",
      execute,
    });
    editor.add({
      name: "mem",
      description: "Atalho para /memoria",
      execute,
    });
  });
}
