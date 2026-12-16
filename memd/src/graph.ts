import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { now, randomId, sha1 } from "./util.ts";

interface GraphNodeInput {
  nodeType: string;
  entityID: string;
  label: string;
  modulePath?: string;
  metadata?: Record<string, unknown>;
}
interface GraphEdgeInput {
  fromType: string;
  fromID: string;
  toType: string;
  toID: string;
  relation: string;
  weight?: number;
}

export function graphNodeID(type: string, entityID: string): string {
  return `gn_${sha1(`${type}:${entityID}`).slice(0, 20)}`;
}

function parseArray<T>(text: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function rebuildProjectGraph(store: Store, config: Config, projectID: string): { nodes: number; edges: number } {
  void config;
  const project = store.get<{ directory: string; name: string }>("SELECT directory, name FROM projects WHERE id = ?", [projectID]);
  if (!project) return { nodes: 0, edges: 0 };
  const ts = now();
  const nodes = new Map<string, GraphNodeInput>();
  const edges = new Map<string, GraphEdgeInput>();
  const addNode = (node: GraphNodeInput) => {
    const key = `${node.nodeType}:${node.entityID}`;
    if (!nodes.has(key)) nodes.set(key, node);
  };
  const addEdge = (edge: GraphEdgeInput) => {
    const key = `${edge.fromType}:${edge.fromID}|${edge.relation}|${edge.toType}:${edge.toID}`;
    if (!edges.has(key)) edges.set(key, edge);
  };
  const addModule = (modulePath: string, label: string) => addNode({ nodeType: "module", entityID: modulePath, label, modulePath });
  const addFile = (path: string, modulePath: string, test = false) =>
    addNode({ nodeType: "file", entityID: path, label: path, modulePath, metadata: { test } });

  const mapRow = store.get<{ modules_json: string; files_json: string }>(
    "SELECT modules_json, files_json FROM project_maps WHERE project_id = ?",
    [projectID],
  );
  const moduleByPath = new Map<string, string>();
  const fileToModule = new Map<string, string>();
  if (mapRow) {
    const files = parseArray<{ path: string; modulePath: string; test?: boolean }>(mapRow.files_json);
    for (const file of files) {
      fileToModule.set(file.path, file.modulePath);
      addFile(file.path, file.modulePath, Boolean(file.test));
      addModule(file.modulePath, file.modulePath === "." ? "raiz" : file.modulePath);
      moduleByPath.set(file.modulePath, file.modulePath);
      addEdge({ fromType: "module", fromID: file.modulePath, toType: "file", toID: file.path, relation: file.test ? "tested_by" : "contains" });
    }
    for (const mod of store.all<{ module_path: string; parent_path: string; symbols_json: string; imports_json: string; tests_json: string }>(
      "SELECT module_path, parent_path, symbols_json, imports_json, tests_json FROM module_maps WHERE project_id = ?",
      [projectID],
    )) {
      addModule(mod.module_path, mod.module_path === "." ? "raiz" : mod.module_path);
      moduleByPath.set(mod.module_path, mod.module_path);
      if (mod.parent_path && moduleByPath.has(mod.parent_path)) {
        addEdge({ fromType: "module", fromID: mod.parent_path, toType: "module", toID: mod.module_path, relation: "has_submodule" });
      }
      for (const sym of parseArray<{ name: string; kind: string; file: string }>(mod.symbols_json)) {
        const symbolID = `${sym.file}:${sym.name}`;
        addNode({ nodeType: "symbol", entityID: symbolID, label: `${sym.name} (${sym.kind})`, modulePath: mod.module_path, metadata: { file: sym.file, kind: sym.kind } });
        addEdge({ fromType: "file", fromID: sym.file, toType: "symbol", toID: symbolID, relation: "defines" });
        addEdge({ fromType: "module", fromID: mod.module_path, toType: "symbol", toID: symbolID, relation: "contains" });
      }
      for (const target of parseArray<string>(mod.imports_json)) {
        addModule(target, target);
        addEdge({ fromType: "module", fromID: mod.module_path, toType: "module", toID: target, relation: "depends_on" });
      }
      for (const test of parseArray<string>(mod.tests_json)) {
        addFile(test, mod.module_path, true);
        addEdge({ fromType: "module", fromID: mod.module_path, toType: "file", toID: test, relation: "tested_by" });
      }
    }
  }

  for (const note of store.all<{
    id: string;
    statement: string;
    type: string;
    status: string;
    authority: string;
    validation: string;
    module_path?: string;
  }>("SELECT id, statement, type, status, authority, validation FROM notes WHERE project_id = ? AND valid = 1", [projectID])) {
    addNode({ nodeType: "note", entityID: note.id, label: note.statement.slice(0, 180), metadata: { type: note.type, status: note.status, authority: note.authority, validation: note.validation } });
    for (const file of store.all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ?", [note.id])) {
      addFile(file.path, fileToModule.get(file.path) ?? ".");
      addEdge({ fromType: "note", fromID: note.id, toType: "file", toID: file.path, relation: "about" });
      const mod = fileToModule.get(file.path);
      if (mod) addEdge({ fromType: "note", fromID: note.id, toType: "module", toID: mod, relation: "in_module" });
    }
  }

  const plans = store.all<{ id: string; title: string; status: string; checkpoint: string; map_id: string | null }>(
    "SELECT id, title, status, checkpoint, map_id FROM plans WHERE project_id = ?",
    [projectID],
  );
  for (const plan of plans) {
    addNode({ nodeType: "plan", entityID: plan.id, label: plan.title, metadata: { status: plan.status, checkpoint: plan.checkpoint } });
    const steps = store.all<{
      id: string;
      title: string;
      status: string;
      depends_on: string;
      acceptance: string;
      note_ids: string;
      files_json: string;
      module_paths: string;
      commit_sha: string | null;
    }>("SELECT id, title, status, depends_on, acceptance, note_ids, files_json, module_paths, commit_sha FROM plan_steps WHERE plan_id = ?", [plan.id]);
    for (const step of steps) {
      addNode({ nodeType: "step", entityID: step.id, label: step.title, metadata: { status: step.status, acceptance: step.acceptance, planID: plan.id } });
      addEdge({ fromType: "plan", fromID: plan.id, toType: "step", toID: step.id, relation: "has_step" });
      for (const dep of parseArray<string>(step.depends_on)) addEdge({ fromType: "step", fromID: step.id, toType: "step", toID: dep, relation: "depends_on" });
      for (const mod of parseArray<string>(step.module_paths)) {
        addModule(mod, mod);
        addEdge({ fromType: "step", fromID: step.id, toType: "module", toID: mod, relation: "affects" });
      }
      for (const file of parseArray<string>(step.files_json)) {
        addFile(file, fileToModule.get(file) ?? ".");
        addEdge({ fromType: "step", fromID: step.id, toType: "file", toID: file, relation: "touches" });
      }
      for (const noteID of parseArray<string>(step.note_ids)) addEdge({ fromType: "step", fromID: step.id, toType: "note", toID: noteID, relation: "uses_note" });
      if (step.commit_sha) {
        addNode({ nodeType: "commit", entityID: step.commit_sha, label: step.commit_sha.slice(0, 10) });
        addEdge({ fromType: "step", fromID: step.id, toType: "commit", toID: step.commit_sha, relation: "references_commit" });
      }
    }
  }

  for (const ep of store.all<{ id: string; goal: string; outcome: string; lesson: string | null; session_id: string }>(
    "SELECT id, goal, outcome, lesson, session_id FROM episodes WHERE project_id = ?",
    [projectID],
  )) {
    addNode({ nodeType: "episode", entityID: ep.id, label: ep.lesson || ep.goal || ep.outcome || ep.id, metadata: { goal: ep.goal, outcome: ep.outcome } });
    for (const slot of store.all<{ slot_id: string }>("SELECT slot_id FROM episode_slots WHERE episode_id = ? LIMIT 5", [ep.id])) {
      addNode({ nodeType: "slot", entityID: slot.slot_id, label: slot.slot_id, metadata: {} });
      addEdge({ fromType: "episode", fromID: ep.id, toType: "slot", toID: slot.slot_id, relation: "has_slot" });
    }
  }

  for (const chk of store.all<{ id: string; trigger: string; instruction: string }>("SELECT id, trigger, instruction FROM checklist WHERE project_id = ?", [projectID])) {
    addNode({ nodeType: "checklist", entityID: chk.id, label: chk.instruction, metadata: { trigger: chk.trigger } });
    for (const link of store.all<{ episode_id: string }>("SELECT episode_id FROM checklist_episodes WHERE checklist_id = ?", [chk.id])) {
      addEdge({ fromType: "checklist", fromID: chk.id, toType: "episode", toID: link.episode_id, relation: "derived_from" });
    }
  }

  for (const commit of store.all<{ sha: string; summary: string; kind: string }>("SELECT sha, summary, kind FROM ledger_commits WHERE project_id = ? ORDER BY ts DESC LIMIT 100", [projectID])) {
    addNode({ nodeType: "commit", entityID: commit.sha, label: commit.summary || commit.kind || commit.sha.slice(0, 10), metadata: { kind: commit.kind } });
  }
  for (const link of store.all<{ entity_type: string; entity_id: string; commit_sha: string; path: string }>(
    "SELECT entity_type, entity_id, commit_sha, path FROM ledger_links WHERE project_id = ?",
    [projectID],
  )) {
    const type = link.entity_type === "module_map" ? "module" : link.entity_type;
    const id = link.entity_type === "module_map" ? link.entity_id.split(":").slice(1).join(":") : link.entity_id;
    if (!nodes.has(`${type}:${id}`)) continue;
    addNode({ nodeType: "commit", entityID: link.commit_sha, label: link.commit_sha.slice(0, 10) });
    addEdge({ fromType: type, fromID: id, toType: "commit", toID: link.commit_sha, relation: "snapshot_in" });
  }

  const nodeID = (type: string, id: string) => graphNodeID(type, id);
  store.tx(() => {
    store.run("DELETE FROM graph_edges WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM graph_nodes WHERE project_id = ?", [projectID]);
    for (const node of nodes.values()) {
      store.run(
        `INSERT INTO graph_nodes(id, project_id, node_type, entity_id, label, module_path, metadata_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        [nodeID(node.nodeType, node.entityID), projectID, node.nodeType, node.entityID, node.label.slice(0, 300), node.modulePath ?? "", JSON.stringify(node.metadata ?? {}), ts],
      );
    }
    for (const edge of edges.values()) {
      const from = nodeID(edge.fromType, edge.fromID);
      const to = nodeID(edge.toType, edge.toID);
      if (!nodes.has(`${edge.fromType}:${edge.fromID}`) || !nodes.has(`${edge.toType}:${edge.toID}`)) continue;
      const id = `ge_${sha1(`${from}|${edge.relation}|${to}`).slice(0, 20)}`;
      store.run(
        `INSERT OR IGNORE INTO graph_edges(id, project_id, from_node_id, to_node_id, relation, weight, metadata_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, '{}', ?)`,
        [id, projectID, from, to, edge.relation, edge.weight ?? 1, ts],
      );
    }
  });
  return { nodes: nodes.size, edges: edges.size };
}

export function graphStats(store: Store, projectID: string): { nodes: number; edges: number; byType: Record<string, number> } {
  const nodes = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_nodes WHERE project_id = ?", [projectID])?.n ?? 0;
  const edges = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_edges WHERE project_id = ?", [projectID])?.n ?? 0;
  const byType: Record<string, number> = {};
  for (const row of store.all<{ node_type: string; n: number }>("SELECT node_type, COUNT(*) AS n FROM graph_nodes WHERE project_id = ? GROUP BY node_type", [projectID])) {
    byType[row.node_type] = row.n;
  }
  return { nodes, edges, byType };
}

export function maybeScheduleGraphRebuild(store: Store, config: Config, projectID: string, delayMs?: number): boolean {
  if (config.rag?.enabled === false || config.rag?.indexGraph === false) return false;
  const ts = now();
  const delay = Math.max(0, delayMs ?? config.map.refreshDelayMs ?? 3000);
  const pending = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'graph_rebuild' AND project_id = ? AND state = 'pendente' LIMIT 1",
    [projectID],
  );
  if (pending) {
    store.run("UPDATE jobs SET run_after = ?, updated_at = ? WHERE id = ?", [ts + delay, ts, pending.id]);
    return true;
  }
  const running = store.get<{ id: string }>(
    "SELECT id FROM jobs WHERE kind = 'graph_rebuild' AND project_id = ? AND state = 'rodando' LIMIT 1",
    [projectID],
  );
  if (running) return false;
  store.enqueue({ kind: "graph_rebuild", projectID, payload: {}, runAfter: ts + delay });
  return true;
}
