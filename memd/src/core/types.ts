export type NoteType = "fato" | "decisao" | "preferencia" | "comando" | "licao" | "restricao";
export type NoteStatus = "confirmada" | "hipotese" | "contestada" | "desatualizada";
export type EvidenceType = "teste" | "ferramenta" | "usuario" | "assistente";
export type Scope = "projeto" | "global";

export const NOTE_TYPES: NoteType[] = ["fato", "decisao", "preferencia", "comando", "licao", "restricao"];
export const EVIDENCE_TYPES: EvidenceType[] = ["teste", "ferramenta", "usuario", "assistente"];

export interface ProjectRef {
  id: string;
  directory: string;
  remote?: string;
}

export interface ToolAction {
  name: string;
  input?: Record<string, unknown>;
  status?: "completed" | "error" | "running" | "streaming";
  error?: string;
  content?: string;
  metadata?: Record<string, unknown>;
}

export interface SlotInput {
  slotID?: string;
  messageID?: string;
  sessionID: string;
  project: ProjectRef;
  text: string;
  assistantText?: string;
  tools?: ToolAction[];
  branch?: string;
  commit?: string;
  ts?: number;
}

export interface NoteProposal {
  statement: string;
  type?: NoteType;
  scope?: Scope;
  evidence: string;
  files?: string[];
  conditions?: string;
  replaces?: string;
  roles?: string[];
}

export interface TaskProposal {
  title: string;
  state?: "aberta" | "concluida" | "descartada";
  next_steps?: string;
  detail?: string;
  id?: string;
}

export interface ExtractedNote extends NoteProposal {
  evidence_type?: EvidenceType;
  confidence?: unknown;
}

export interface ExtractionResult {
  notes?: ExtractedNote[];
  tasks?: TaskProposal[];
  episode_boundary?: boolean;
  episode?: {
    goal?: string;
    outcome?: string;
    symptom?: string;
    lesson?: string;
    conditions?: string;
    evidence?: string;
    discarded?: string[];
    steps?: string[];
  };
}

export interface EpisodeLesson {
  goal?: string;
  outcome?: string;
  symptom?: string;
  lesson?: string;
  conditions?: string;
  evidence?: string;
  trigger?: string;
  instruction?: string;
  discarded?: string[];
  steps?: string[];
}

export interface SearchOptions {
  projectID: string;
  query: string;
  type?: NoteType;
  includeHypotheses?: boolean;
  includeGlobal?: boolean;
  limit?: number;
  hybrid?: boolean;
}

export interface SearchHit {
  note: import("../db.ts").NoteRow;
  score: number;
}
