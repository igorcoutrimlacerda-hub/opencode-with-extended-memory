import type { NoteRow } from "../db.ts";
import { currentPlan, renderPlanInjection, type PlanStepView, type PlanView } from "../core/plans.ts";
import { estimateTokens } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

function shorten(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function linkedNoteLine(store: RagContext["store"], note: NoteRow): string {
  // SEC-06: tool-origin notes render as hypotheses requiring revalidation.
  const toolOrigin = note.evidence_type === "ferramenta";
  const prefix = note.status === "hipotese" || toolOrigin ? `[hipótese|${note.type}] ` : `[${note.type}] `;
  const flag = toolOrigin ? " [revalidar: origem ferramenta]" : "";
  return `- ${prefix}${shorten(note.statement)}${flag}`;
}

export interface ActivePlanSection {
  plan: PlanView;
  currentStep?: PlanStepView;
  text: string;
  noteIDs: string[];
}

export function renderActivePlanSection(ctx: {
  store: RagContext["store"];
  projectID: string;
  stableText?: string;
  maxChars: number;
}): ActivePlanSection | undefined {
  const plan = currentPlan(ctx.store, ctx.projectID);
  if (!plan) return undefined;
  const currentStep =
    plan.steps.find((step) => step.id === plan.currentStepID) ?? plan.steps.find((step) => step.status === "fazendo");
  let text = renderPlanInjection(plan, ctx.maxChars);
  const noteIDs: string[] = [];
  if (currentStep?.noteIDs.length) {
    const linked = currentStep.noteIDs
      .map((id) => ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]))
      .filter((note): note is NoteRow => Boolean(note) && !ctx.stableText?.includes(note!.statement))
      .slice(0, 3);
    for (const note of linked) {
      const line = linkedNoteLine(ctx.store, note);
      const addition = `${noteIDs.length === 0 ? "\nNotas ligadas à etapa:\n" : "\n"}${line}`;
      if (text.length + addition.length > ctx.maxChars) break;
      text += addition;
      noteIDs.push(note.id);
    }
  }
  return { plan, currentStep, text, noteIDs };
}

export function retrievePlanning(ctx: RagContext): RetrievedItem[] {
  const maxChars = Math.max(200, (ctx.config.injection.planTokens ?? 180) * 4);
  const section = renderActivePlanSection({
    store: ctx.store,
    projectID: ctx.projectID,
    stableText: ctx.stableText,
    maxChars,
  });
  if (!section) return [];
  const { plan, currentStep, text, noteIDs } = section;
  return [
    {
      channel: "planning",
      entityType: "plan",
      entityID: plan.id,
      title: plan.title,
      text,
      score: 1,
      pointers: {
        planID: plan.id,
        stepID: currentStep?.id,
        noteIDs,
        files: currentStep?.files,
        modulePaths: currentStep?.modulePaths,
      },
      authority: "usuario",
      validation: "suportada",
      status: plan.status === "ativo" ? "confirmada" : "hipotese",
      estimatedTokens: estimateTokens(text) + 6,
    },
  ];
}
