import { activeChecklist } from "../core/checklist.ts";
import { estimateTokens } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

export function retrieveProcedural(ctx: RagContext): RetrievedItem[] {
  const checks = activeChecklist(ctx.store, ctx.projectID, 7);
  return checks.map((check, index) => {
    const line = `- ${check.instruction}${check.trigger ? ` _(quando: ${check.trigger})_` : ""}`;
    return {
      channel: "procedural",
      entityType: "checklist",
      entityID: check.id,
      title: check.instruction.slice(0, 120),
      text: line,
      score: 1 / (index + 1),
      pointers: { checklistID: check.id },
      authority: "usuario",
      validation: "suportada",
      status: "confirmada",
      estimatedTokens: estimateTokens(line) + 6,
    };
  });
}
