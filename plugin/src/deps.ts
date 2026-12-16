import type { MemdClient } from "./client.ts";
import type { ProjectRef } from "./identity.ts";

export interface SessionLite {
  id?: string;
  parentID?: string;
  title?: string;
  agent?: string;
  location?: { directory?: string };
}

export interface Deps {
  ensure(): Promise<MemdClient | undefined>;
  sessionInfo(sessionID: string): Promise<SessionLite | undefined>;
  projectOf(session: SessionLite): ProjectRef | undefined;
}

export async function projectForSession(deps: Deps, sessionID: string): Promise<ProjectRef | undefined> {
  const session = await deps.sessionInfo(sessionID);
  return session ? deps.projectOf(session) : undefined;
}
