import { contentTerms, estimateTokens, norm } from "../util.ts";
import type { RagContext, RetrievedItem } from "./types.ts";

interface NodeRow {
  id: string;
  node_type: string;
  entity_id: string;
  label: string;
  module_path: string;
  metadata_json: string;
}

interface EdgeRow {
  from_node_id: string;
  to_node_id: string;
  relation: string;
}

function shorten(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function retrieveGraph(ctx: RagContext): RetrievedItem[] {
  const terms = contentTerms(ctx.query, 8);
  if (terms.length === 0) return [];
  const allNodes = ctx.store.all<NodeRow>(
    "SELECT id, node_type, entity_id, label, module_path, metadata_json FROM graph_nodes WHERE project_id = ? LIMIT 3000",
    [ctx.projectID],
  );
  if (allNodes.length === 0) return [];
  const nodeByID = new Map(allNodes.map((node) => [node.id, node]));
  const edges = ctx.store.all<EdgeRow>(
    "SELECT from_node_id, to_node_id, relation FROM graph_edges WHERE project_id = ? LIMIT 8000",
    [ctx.projectID],
  );
  const adjacency = new Map<string, Array<{ id: string; relation: string; direction: "out" | "in" }>>();
  for (const edge of edges) {
    const out = adjacency.get(edge.from_node_id) ?? [];
    out.push({ id: edge.to_node_id, relation: edge.relation, direction: "out" });
    adjacency.set(edge.from_node_id, out);
    const inc = adjacency.get(edge.to_node_id) ?? [];
    inc.push({ id: edge.from_node_id, relation: edge.relation, direction: "in" });
    adjacency.set(edge.to_node_id, inc);
  }
  const seeds: Array<{ node: NodeRow; score: number }> = [];
  for (const node of allNodes) {
    const hay = norm(`${node.label} ${node.entity_id} ${node.module_path}`);
    let score = 0;
    for (const term of terms) if (hay.includes(term)) score++;
    if (score > 0) seeds.push({ node, score });
  }
  seeds.sort((a, b) => b.score - a.score || a.node.entity_id.localeCompare(b.node.entity_id));
  const scores = new Map<string, { score: number; relation?: string; via?: string }>();
  const queue: Array<{ id: string; depth: number; score: number }> = [];
  for (const seed of seeds.slice(0, 4)) {
    scores.set(seed.node.id, { score: seed.score * 2.5 });
    queue.push({ id: seed.node.id, depth: 0, score: seed.score * 2.5 });
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= 2) continue;
    for (const edge of adjacency.get(current.id) ?? []) {
      const target = nodeByID.get(edge.id);
      if (!target) continue;
      const nextScore = current.score * 0.55;
      const existing = scores.get(edge.id);
      if (!existing || nextScore > existing.score) {
        const parent = nodeByID.get(current.id);
        scores.set(edge.id, { score: nextScore, relation: edge.relation, via: parent?.label });
      }
      if (!existing) queue.push({ id: edge.id, depth: current.depth + 1, score: nextScore });
    }
  }
  const ranked = [...scores.entries()]
    .map(([id, info]) => ({ node: nodeByID.get(id)!, info }))
    .filter((entry) => Boolean(entry.node))
    .sort((a, b) => b.info.score - a.info.score)
    .slice(0, 10);
  return ranked.map(({ node, info }) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(node.metadata_json) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    const label = shorten(node.label || node.entity_id, 180);
    const relation = info.relation ? ` · ${info.relation}${info.via ? ` ↔ ${shorten(info.via, 80)}` : ""}` : "";
    const text = `- [${node.node_type}] ${label}${node.entity_id !== node.label ? ` (${shorten(node.entity_id, 120)})` : ""}${relation}`;
    const pointers: RetrievedItem["pointers"] = {};
    if (node.node_type === "module") pointers.modulePaths = [node.entity_id];
    if (node.node_type === "file") {
      pointers.files = [node.entity_id];
      if (node.module_path) pointers.modulePaths = [node.module_path];
    }
    if (node.node_type === "note") pointers.noteIDs = [node.entity_id];
    if (node.node_type === "plan") pointers.planID = node.entity_id;
    if (node.node_type === "step") pointers.stepID = node.entity_id;
    if (node.node_type === "episode") pointers.episodeID = node.entity_id;
    if (node.node_type === "checklist") pointers.checklistID = node.entity_id;
    if (node.node_type === "commit") pointers.commitSha = node.entity_id;
    return {
      channel: "graph",
      entityType: node.node_type,
      entityID: node.entity_id,
      title: label,
      text,
      score: info.score,
      pointers,
      authority: node.node_type === "note" ? String(metadata.authority ?? "desconhecida") : "observado",
      validation: node.node_type === "note" ? String(metadata.validation ?? "suportada") : "suportada",
      status: node.node_type === "note" ? String(metadata.status ?? "confirmada") : "confirmada",
      estimatedTokens: estimateTokens(text) + 6,
      metadata: { graphNodeType: node.node_type },
    };
  });
}
