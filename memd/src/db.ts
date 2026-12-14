import { Database } from "bun:sqlite";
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
`;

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
    this.metaSet("schema_version", "1");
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
    this.run("DELETE FROM notes_fts WHERE note_id = ?", [note.id]);
    this.run("INSERT INTO notes_fts(note_id, statement, evidence) VALUES(?, ?, ?)", [
      note.id,
      note.statement,
      note.evidence,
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
