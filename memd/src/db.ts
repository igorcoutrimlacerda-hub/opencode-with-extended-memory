import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDir, expandHome, now } from "./util.ts";

export type SqlParam = string | number | null | Uint8Array;

export interface ProjectRow {
  id: string;
  directory: string;
  remote: string;
  name: string;
  guide_text: string | null;
  guide_hash: string | null;
  guide_updated_at: number | null;
  excluded: number;
  created_at: number;
}

export interface SessionRow {
  id: string;
  project_id: string;
  directory: string;
  workspace_id: string;
  stable_text: string | null;
  stable_hash: string | null;
  stable_tokens: number | null;
  created_at: number;
  last_turn_at: number | null;
}

export interface SlotRow {
  id: string;
  project_id: string;
  session_id: string;
  message_id: string | null;
  turn_index: number;
  ts: number;
  branch: string;
  commit_sha: string;
  user_text: string;
  assistant_text: string;
  actions_text: string;
  tools_json: string;
  files_json: string;
  commands_json: string;
  errors_json: string;
  usage_json: string;
  reflex_json: string;
  consolidated: number;
  updated_at: number;
  extract_hash: string | null;
  extracted_at: number | null;
  extract_result: string | null;
  end_hash: string | null;
  created_at: number;
}

export interface NoteRow {
  id: string;
  project_id: string;
  scope: string;
  type: string;
  statement: string;
  status: string;
  evidence: string;
  evidence_type: string;
  evidence_slot: string | null;
  episode_id: string | null;
  confirmations: number;
  times_seen: number;
  importance: number;
  valid: number;
  replaced_by: string | null;
  source: string;
  conditions: string | null;
  authority: string;
  validation: string;
  valid_until: number | null;
  archived: number;
  agent_roles: string;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  use_count: number;
}

export interface EpisodeRow {
  id: string;
  project_id: string;
  session_id: string;
  goal: string;
  outcome: string;
  state: string;
  symptom: string | null;
  lesson: string | null;
  conditions: string | null;
  evidence: string | null;
  evidence_slot: string | null;
  started_at: number;
  ended_at: number;
  created_at: number;
}

export interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  state: string;
  next_steps: string | null;
  detail: string | null;
  source: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

export interface ChecklistRow {
  id: string;
  project_id: string;
  trigger: string;
  instruction: string;
  status: string;
  evidence: string | null;
  evidence_slot: string | null;
  conditions: string | null;
  confirmations: number;
  applications: number;
  failures_before: number;
  failures_after: number;
  created_at: number;
  updated_at: number;
}

export interface JobRow {
  id: string;
  kind: string;
  project_id: string | null;
  session_id: string | null;
  payload: string;
  state: string;
  attempts: number;
  run_after: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  directory TEXT NOT NULL,
  remote TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  guide_text TEXT,
  guide_hash TEXT,
  guide_updated_at INTEGER,
  excluded INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  remote TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, directory)
);
CREATE INDEX IF NOT EXISTS project_workspaces_project ON project_workspaces(project_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  stable_text TEXT,
  stable_hash TEXT,
  stable_tokens INTEGER,
  created_at INTEGER NOT NULL,
  last_turn_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id);

CREATE TABLE IF NOT EXISTS slots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT,
  turn_index INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL,
  branch TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  user_text TEXT NOT NULL DEFAULT '',
  assistant_text TEXT NOT NULL DEFAULT '',
  actions_text TEXT NOT NULL DEFAULT '',
  tools_json TEXT NOT NULL DEFAULT '[]',
  files_json TEXT NOT NULL DEFAULT '[]',
  commands_json TEXT NOT NULL DEFAULT '[]',
  errors_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT NOT NULL DEFAULT '{}',
  reflex_json TEXT NOT NULL DEFAULT '[]',
  consolidated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  extract_hash TEXT,
  extracted_at INTEGER,
  extract_result TEXT,
  end_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS slots_project_ts ON slots(project_id, ts DESC);
CREATE INDEX IF NOT EXISTS slots_session ON slots(session_id, ts);
CREATE INDEX IF NOT EXISTS slots_consolidated ON slots(project_id, consolidated);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'projeto',
  type TEXT NOT NULL,
  statement TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'hipotese',
  evidence TEXT NOT NULL DEFAULT '',
  evidence_type TEXT NOT NULL DEFAULT 'assistente',
  evidence_slot TEXT,
  episode_id TEXT,
  confirmations INTEGER NOT NULL DEFAULT 0,
  times_seen INTEGER NOT NULL DEFAULT 1,
  importance REAL NOT NULL DEFAULT 0.3,
  valid INTEGER NOT NULL DEFAULT 1,
  replaced_by TEXT,
  source TEXT NOT NULL DEFAULT 'extrator',
  conditions TEXT,
  authority TEXT NOT NULL DEFAULT 'desconhecida',
  validation TEXT NOT NULL DEFAULT 'suportada',
  valid_until INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  agent_roles TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS notes_project_valid ON notes(project_id, valid, status);
CREATE INDEX IF NOT EXISTS notes_type ON notes(project_id, type);
CREATE INDEX IF NOT EXISTS notes_episode ON notes(episode_id);

CREATE TABLE IF NOT EXISTS note_sources (
  note_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  evidence_type TEXT NOT NULL DEFAULT 'assistente',
  PRIMARY KEY (note_id, slot_id, kind)
);
CREATE INDEX IF NOT EXISTS note_sources_slot ON note_sources(slot_id);

CREATE TABLE IF NOT EXISTS note_files (
  note_id TEXT NOT NULL,
  path TEXT NOT NULL,
  commit_sha TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (note_id, path)
);
CREATE INDEX IF NOT EXISTS note_files_path ON note_files(path);

CREATE TABLE IF NOT EXISTS note_aliases (
  note_id TEXT PRIMARY KEY,
  aliases TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id UNINDEXED,
  statement,
  evidence,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS slots_fts USING fts5(
  slot_id UNINDEXED,
  user_text,
  assistant_text,
  actions_text,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'aberto',
  symptom TEXT,
  lesson TEXT,
  conditions TEXT,
  evidence TEXT,
  evidence_slot TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS episodes_project ON episodes(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS episode_slots (
  episode_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  PRIMARY KEY (episode_id, slot_id)
);
CREATE INDEX IF NOT EXISTS episode_slots_slot ON episode_slots(slot_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'aberta',
  next_steps TEXT,
  detail TEXT,
  source TEXT NOT NULL DEFAULT 'extrator',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS tasks_project_state ON tasks(project_id, state);

CREATE TABLE IF NOT EXISTS task_slots (
  task_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  PRIMARY KEY (task_id, slot_id)
);

CREATE TABLE IF NOT EXISTS whiteboard (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id)
);

CREATE TABLE IF NOT EXISTS checklist (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidata',
  evidence TEXT,
  evidence_slot TEXT,
  conditions TEXT,
  confirmations INTEGER NOT NULL DEFAULT 0,
  applications INTEGER NOT NULL DEFAULT 0,
  failures_before INTEGER NOT NULL DEFAULT 0,
  failures_after INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS checklist_project_status ON checklist(project_id, status);

CREATE TABLE IF NOT EXISTS checklist_episodes (
  checklist_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  PRIMARY KEY (checklist_id, episode_id)
);

CREATE TABLE IF NOT EXISTS model_calls (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  session_id TEXT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'primary',
  source TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  finish TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS model_calls_project_ts ON model_calls(project_id, ts DESC);

CREATE TABLE IF NOT EXISTS trigger_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  signal TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT 'pendente',
  note_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trigger_events_project ON trigger_events(project_id, ts DESC);

CREATE TABLE IF NOT EXISTS embeddings (
  note_id TEXT PRIMARY KEY,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  model TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pendente',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_state_run ON jobs(state, run_after);

CREATE TABLE IF NOT EXISTS discard_log (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  session_id TEXT,
  ts INTEGER NOT NULL,
  reason TEXT NOT NULL,
  payload TEXT
);

CREATE TABLE IF NOT EXISTS revalidate_cache (
  note_id TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  changed INTEGER,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (note_id, head_sha)
);

CREATE TABLE IF NOT EXISTS ledger_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pendente',
  attempts INTEGER NOT NULL DEFAULT 0,
  commit_sha TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_events_project_status ON ledger_events(project_id, status, ts);

CREATE TABLE IF NOT EXISTS ledger_commits (
  sha TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  event_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_commits_project_ts ON ledger_commits(project_id, ts DESC);

CREATE TABLE IF NOT EXISTS ledger_links (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

CREATE TABLE IF NOT EXISTS forgotten_notes (
  project_id TEXT NOT NULL,
  statement_hash TEXT NOT NULL,
  statement TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, statement_hash)
);

CREATE TABLE IF NOT EXISTS ledger_sync (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  acceptance TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ativo',
  current_step_id TEXT,
  checkpoint TEXT NOT NULL DEFAULT '',
  risks TEXT NOT NULL DEFAULT '[]',
  map_id TEXT,
  map_version INTEGER,
  map_fingerprint TEXT,
  map_commit_sha TEXT,
  git_commit_sha TEXT,
  git_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plans_project_status ON plans(project_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS plan_steps (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pendente',
  depends_on TEXT NOT NULL DEFAULT '[]',
  acceptance TEXT NOT NULL DEFAULT '',
  done_when TEXT NOT NULL DEFAULT '[]',
  note_ids TEXT NOT NULL DEFAULT '[]',
  slot_ids TEXT NOT NULL DEFAULT '[]',
  files_json TEXT NOT NULL DEFAULT '[]',
  module_paths TEXT NOT NULL DEFAULT '[]',
  ledger_event_ids TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  commit_sha TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plan_steps_plan ON plan_steps(plan_id, position);

CREATE TABLE IF NOT EXISTS project_maps (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  source_commit_sha TEXT NOT NULL DEFAULT '',
  git_dirty INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  modules_json TEXT NOT NULL DEFAULT '[]',
  edges_json TEXT NOT NULL DEFAULT '[]',
  commands_json TEXT NOT NULL DEFAULT '[]',
  tests_json TEXT NOT NULL DEFAULT '[]',
  files_json TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT NOT NULL DEFAULT '',
  git_commit_sha TEXT,
  git_path TEXT,
  generated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS module_maps (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  module_path TEXT NOT NULL,
  parent_path TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL DEFAULT '[]',
  symbols_json TEXT NOT NULL DEFAULT '[]',
  imports_json TEXT NOT NULL DEFAULT '[]',
  external_json TEXT NOT NULL DEFAULT '[]',
  dependents_json TEXT NOT NULL DEFAULT '[]',
  tests_json TEXT NOT NULL DEFAULT '[]',
  commands_json TEXT NOT NULL DEFAULT '[]',
  source_commit_sha TEXT NOT NULL DEFAULT '',
  git_commit_sha TEXT,
  git_path TEXT,
  generated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, module_path)
);
CREATE INDEX IF NOT EXISTS module_maps_project ON module_maps(project_id, module_path);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'document',
  hash TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  source_commit_sha TEXT NOT NULL DEFAULT '',
  indexed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, path)
);
CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  path TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  heading TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  char_count INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS document_chunks_project_path ON document_chunks(project_id, path);
CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5(
  chunk_id UNINDEXED, path, heading, content, tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS code_chunks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  symbol TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'module',
  language TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL DEFAULT 1,
  end_line INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  source_commit_sha TEXT NOT NULL DEFAULT '',
  indexed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS code_chunks_project_path ON code_chunks(project_id, path);
CREATE VIRTUAL TABLE IF NOT EXISTS code_chunks_fts USING fts5(
  chunk_id UNINDEXED, path, symbol, content, tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  module_path TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, node_type, entity_id)
);
CREATE INDEX IF NOT EXISTS graph_nodes_project_type ON graph_nodes(project_id, node_type);
CREATE TABLE IF NOT EXISTS graph_edges (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, from_node_id, to_node_id, relation)
);
CREATE INDEX IF NOT EXISTS graph_edges_project_from ON graph_edges(project_id, from_node_id);
CREATE INDEX IF NOT EXISTS graph_edges_project_to ON graph_edges(project_id, to_node_id);

CREATE TABLE IF NOT EXISTS rag_channel_stats (
  project_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  selected_items INTEGER NOT NULL DEFAULT 0,
  tokens_total INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  PRIMARY KEY (project_id, channel)
);

CREATE TABLE IF NOT EXISTS query_embeddings (
  query_hash TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (query_hash, model)
);

CREATE TABLE IF NOT EXISTS rag_feedback (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  useful INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rag_feedback_project_channel ON rag_feedback(project_id, channel, created_at);

CREATE TABLE IF NOT EXISTS agent_states (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  canonical_version TEXT NOT NULL DEFAULT '',
  specialization_text TEXT NOT NULL DEFAULT '',
  adaptive_text TEXT NOT NULL DEFAULT '',
  dynamic_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id, role)
);

CREATE TABLE IF NOT EXISTS agent_specializations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  note_id TEXT NOT NULL,
  role TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'agente',
  reason TEXT NOT NULL DEFAULT '',
  origin_project_ids TEXT NOT NULL DEFAULT '[]',
  promoted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(note_id, role)
);
CREATE INDEX IF NOT EXISTS agent_specializations_role ON agent_specializations(role, scope, promoted_at);

CREATE TABLE IF NOT EXISTS agent_canonical_versions (
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  version TEXT NOT NULL,
  agent_file TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, role, version)
);

CREATE TABLE IF NOT EXISTS plan_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL UNIQUE,
  session_id TEXT,
  state TEXT NOT NULL DEFAULT 'executing',
  current_step_id TEXT,
  no_progress_cycles INTEGER NOT NULL DEFAULT 0,
  lease_session_id TEXT,
  lease_expires_at INTEGER,
  lease_acquired_at INTEGER,
  last_progress_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_step_attempts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  session_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'started',
  summary TEXT NOT NULL DEFAULT '',
  result_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS plan_step_attempts_step ON plan_step_attempts(plan_id, step_id, started_at);

-- Idempotência de reenvio de resultado: uma chave por (projeto, plano, etapa).
-- Guarda o hash do payload e a resposta original para replay sem mutação.
CREATE TABLE IF NOT EXISTS plan_result_applications (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  summary_hash TEXT NOT NULL,
  attempt_id TEXT,
  session_id TEXT,
  result_json TEXT NOT NULL DEFAULT '{}',
  response_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, plan_id, step_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS plan_result_applications_attempt ON plan_result_applications(attempt_id);

CREATE TABLE IF NOT EXISTS tool_evidence (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  branch TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_evidence_project ON tool_evidence(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS project_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  sections_json TEXT NOT NULL DEFAULT '{}',
  hash TEXT NOT NULL,
  source_commit TEXT NOT NULL DEFAULT '',
  source_branch TEXT NOT NULL DEFAULT '',
  source_dirty INTEGER NOT NULL DEFAULT 0,
  generated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS project_snapshots_project_version ON project_snapshots(project_id, version DESC);

CREATE TABLE IF NOT EXISTS module_snapshots (
  project_id TEXT NOT NULL,
  module_path TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  source_commit TEXT NOT NULL DEFAULT '',
  source_dirty INTEGER NOT NULL DEFAULT 0,
  generated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, module_path)
);

CREATE TABLE IF NOT EXISTS session_snapshot_state (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version_injected INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS retrieval_usage (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  slot_id TEXT NOT NULL DEFAULT '',
  step_id TEXT NOT NULL DEFAULT '',
  note_ids TEXT NOT NULL DEFAULT '[]',
  checklist_ids TEXT NOT NULL DEFAULT '[]',
  strategy_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, session_id, slot_id)
);
CREATE INDEX IF NOT EXISTS retrieval_usage_project_ts ON retrieval_usage(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS retrieval_usage_step ON retrieval_usage(project_id, step_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_outcomes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  session_id TEXT,
  outcome TEXT NOT NULL,
  note_ids TEXT NOT NULL DEFAULT '[]',
  checklist_ids TEXT NOT NULL DEFAULT '[]',
  strategy_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_outcomes_project_ts ON memory_outcomes(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS memory_outcomes_step ON memory_outcomes(project_id, step_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_utility (
  project_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  helpful INTEGER NOT NULL DEFAULT 0,
  harmful INTEGER NOT NULL DEFAULT 0,
  neutral INTEGER NOT NULL DEFAULT 0,
  score REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS memory_utility_project_score ON memory_utility(project_id, score DESC);

CREATE TABLE IF NOT EXISTS agent_strategies (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'agente',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  context_tags TEXT NOT NULL DEFAULT '[]',
  source_note_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'candidata',
  helpful INTEGER NOT NULL DEFAULT 0,
  harmful INTEGER NOT NULL DEFAULT 0,
  neutral INTEGER NOT NULL DEFAULT 0,
  distinct_projects INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_strategies_status ON agent_strategies(status, scope, confidence DESC);
CREATE INDEX IF NOT EXISTS agent_strategies_project ON agent_strategies(project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS strategy_applications (
  id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL DEFAULT '',
  step_id TEXT NOT NULL DEFAULT '',
  attempt_id TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS strategy_applications_strategy ON strategy_applications(strategy_id, created_at DESC);
CREATE INDEX IF NOT EXISTS strategy_applications_project ON strategy_applications(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_tracking (
  id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL DEFAULT '',
  step_id TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  recommended_at INTEGER,
  selected_at INTEGER,
  applied_at INTEGER,
  verified_at INTEGER,
  outcome TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(strategy_id, project_id, step_id)
);
CREATE INDEX IF NOT EXISTS strategy_tracking_project ON strategy_tracking(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS strategy_tracking_step ON strategy_tracking(strategy_id, project_id, step_id);

CREATE TABLE IF NOT EXISTS attention_states (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT 'software-engineer',
  state TEXT NOT NULL DEFAULT 'OBSERVE',
  active_work_id TEXT,
  active_progress REAL NOT NULL DEFAULT 0,
  exploration_count INTEGER NOT NULL DEFAULT 0,
  reassess_without_progress INTEGER NOT NULL DEFAULT 0,
  quick_tasks_streak INTEGER NOT NULL DEFAULT 0,
  last_progress_at INTEGER,
  last_decision_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id, agent)
);

CREATE TABLE IF NOT EXISTS task_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL DEFAULT '',
  step_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  work_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'suspenso',
  progress_json TEXT NOT NULL DEFAULT '{}',
  files_json TEXT NOT NULL DEFAULT '[]',
  discoveries_json TEXT NOT NULL DEFAULT '[]',
  hypotheses_json TEXT NOT NULL DEFAULT '[]',
  attempts_json TEXT NOT NULL DEFAULT '[]',
  next_action TEXT NOT NULL DEFAULT '',
  pause_reason TEXT NOT NULL DEFAULT '',
  resume_when_json TEXT NOT NULL DEFAULT '[]',
  source_commit TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, work_id)
);
CREATE INDEX IF NOT EXISTS task_snapshots_project ON task_snapshots(project_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS attention_decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  from_state TEXT NOT NULL DEFAULT '',
  to_state TEXT NOT NULL DEFAULT '',
  from_work_id TEXT,
  to_work_id TEXT,
  action TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  score REAL NOT NULL DEFAULT 0,
  switch_cost REAL NOT NULL DEFAULT 0,
  progress_delta REAL NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attention_decisions_project ON attention_decisions(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS attention_signals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  work_id TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pendente',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attention_signals_project ON attention_signals(project_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS attention_signals_dedup ON attention_signals(project_id, session_id, agent, kind, work_id, status);

CREATE TABLE IF NOT EXISTS attention_rl_state (
  project_id TEXT PRIMARY KEY,
  weights_json TEXT NOT NULL DEFAULT '[]',
  bias REAL NOT NULL DEFAULT 0,
  baseline REAL NOT NULL DEFAULT 0,
  updates INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS capabilities (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS capabilities_expires ON capabilities(expires_at);
`;

/** Restringe permissões do arquivo SQLite (e sidecars WAL/SHM) a 0600, best-effort. */
export function chmodDbFilesBestEffort(path: string): void {
  if (!path || path === ":memory:") return;
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(file)) continue;
    try {
      chmodSync(file, 0o600);
    } catch {
      // sistemas de arquivos sem suporte a chmod não devem quebrar o daemon
    }
  }
}

export class Store {
  readonly db: Database;

  constructor(path: string) {
    const full = path === ":memory:" ? path : expandHome(path);
    if (full !== ":memory:") ensureDir(dirname(full));
    this.db = new Database(full, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (full !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    // Índice único aditivo para idempotência de resultados de plano em bancos legados.
    // Bancos antigos com linhas duplicadas não devem impedir a abertura; a checagem em
    // runtime (pré-consulta + tratamento de conflito) continua valendo nesses casos.
    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS plan_result_applications_unique ON plan_result_applications(project_id, plan_id, step_id, idempotency_key)",
      );
    } catch {
      // DB legado com duplicatas: mantém abertura e deixa a deduplicação para o runtime.
    }
    // LEARN-01: idempotência de resultados estratégicos por tentativa/resultado.
    // Bancos legados com duplicatas não impedem a abertura; o runtime deduplica na leitura.
    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS strategy_applications_unique ON strategy_applications(strategy_id, project_id, plan_id, step_id, attempt_id, outcome)",
      );
    } catch {
      // DB legado com duplicatas: mantém abertura e deixa a deduplicação para o runtime.
    }
    this.ensureColumn("notes", "authority", "TEXT NOT NULL DEFAULT 'desconhecida'");
    this.ensureColumn("notes", "validation", "TEXT NOT NULL DEFAULT 'suportada'");
    this.ensureColumn("notes", "valid_until", "INTEGER");
    this.ensureColumn("notes", "archived", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("notes", "agent_roles", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("agent_states", "specialization_text", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tool_evidence", "branch", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tool_evidence", "commit_sha", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("session_snapshot_state", "turn_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("retrieval_usage", "strategy_ids", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("memory_outcomes", "strategy_ids", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("memory_outcomes", "dedupe_key", "TEXT");
    this.run(
      "UPDATE notes SET agent_roles = '[\"builder\"]' WHERE (agent_roles = '' OR agent_roles = '[]') AND type = 'comando'",
    );
    this.run(
      "UPDATE notes SET agent_roles = '[\"software-engineer\",\"planner\"]' WHERE (agent_roles = '' OR agent_roles = '[]') AND type IN ('decisao', 'licao')",
    );
    this.ensureColumn("slots", "extract_hash", "TEXT");
    this.ensureColumn("slots", "extracted_at", "INTEGER");
    this.ensureColumn("slots", "extract_result", "TEXT");
    this.ensureColumn("slots", "end_hash", "TEXT");
    this.ensureColumn("slots", "updated_at", "INTEGER");
    this.ensureColumn("plans", "map_id", "TEXT");
    this.ensureColumn("plans", "map_version", "INTEGER");
    this.ensureColumn("plans", "map_fingerprint", "TEXT");
    this.ensureColumn("plans", "map_commit_sha", "TEXT");
    this.ensureColumn("plan_steps", "module_paths", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("plan_steps", "ledger_event_ids", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("plan_steps", "result_json", "TEXT");
    this.ensureColumn("plan_steps", "done_when", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("module_maps", "git_commit_sha", "TEXT");
    this.ensureColumn("module_maps", "git_path", "TEXT");
    this.ensureColumn("sessions", "workspace_id", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("plan_step_attempts", "workspace_id", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("plan_step_attempts", "worktree_fingerprint", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tool_evidence", "workspace_id", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tool_evidence", "worktree_fingerprint", "TEXT NOT NULL DEFAULT ''");
    this.metaSet("schema_version", "1");
    if (full !== ":memory:") chmodDbFilesBestEffort(full);
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const columns = this.all<{ name: string }>(`PRAGMA table_info(${table})`);
    if (columns.some((item) => item.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }

  close(): void {
    this.db.close();
  }

  all<T>(sql: string, params: SqlParam[] = []): T[] {
    return this.db.query(sql).all(...params) as T[];
  }

  get<T>(sql: string, params: SqlParam[] = []): T | undefined {
    return (this.db.query(sql).get(...params) as T | null) ?? undefined;
  }

  run(sql: string, params: SqlParam[] = []): { changes: number; lastInsertRowid: number } {
    return this.db.query(sql).run(...params) as { changes: number; lastInsertRowid: number };
  }

  tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  metaGet(key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key])?.value;
  }

  metaSet(key: string, value: string): void {
    this.run("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
      key,
      value,
    ]);
  }

  metaJson<T>(key: string, fallback: T): T {
    const raw = this.metaGet(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  metaSetJson(key: string, value: unknown): void {
    this.metaSet(key, JSON.stringify(value));
  }

  indexNote(note: Pick<NoteRow, "id" | "statement" | "evidence">): void {
    const aliases =
      this.get<{ aliases: string }>("SELECT aliases FROM note_aliases WHERE note_id = ?", [note.id])?.aliases ?? "";
    this.run("DELETE FROM notes_fts WHERE note_id = ?", [note.id]);
    this.run("INSERT INTO notes_fts(note_id, statement, evidence) VALUES(?, ?, ?)", [
      note.id,
      note.statement,
      aliases ? `${note.evidence}\n${aliases}` : note.evidence,
    ]);
  }

  unindexNote(id: string): void {
    this.run("DELETE FROM notes_fts WHERE note_id = ?", [id]);
  }

  indexSlot(slot: Pick<SlotRow, "id" | "user_text" | "assistant_text" | "actions_text">): void {
    this.run("DELETE FROM slots_fts WHERE slot_id = ?", [slot.id]);
    this.run("INSERT INTO slots_fts(slot_id, user_text, assistant_text, actions_text) VALUES(?, ?, ?, ?)", [
      slot.id,
      slot.user_text,
      slot.assistant_text,
      slot.actions_text,
    ]);
  }

  enqueue(input: {
    kind: string;
    projectID?: string | null;
    sessionID?: string | null;
    payload?: unknown;
    runAfter?: number;
  }): string {
    const id = `job_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const ts = now();
    this.run(
      `INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, 'pendente', 0, ?, ?, ?)`,
      [
        id,
        input.kind,
        input.projectID ?? null,
        input.sessionID ?? null,
        JSON.stringify(input.payload ?? {}),
        input.runAfter ?? ts,
        ts,
        ts,
      ],
    );
    return id;
  }

  defaultDbPath(): string {
    return join(expandHome("~/.memd"), "memoria.db");
  }
}

export function openDb(path: string): Store {
  return new Store(path);
}
