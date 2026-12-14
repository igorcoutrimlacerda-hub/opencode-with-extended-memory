import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";

export interface ProjectRef {
  id: string;
  directory: string;
  remote?: string;
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return path;
}

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export interface GitSnapshot {
  branch: string;
  commit: string;
  remote: string;
}

const gitCache = new Map<string, { at: number; value: GitSnapshot }>();

export function gitSnapshot(directory: string): GitSnapshot {
  const cached = gitCache.get(directory);
  if (cached && Date.now() - cached.at < 15_000) return cached.value;
  const run = (args: string[]): string => {
    try {
      return execFileSync("git", ["-C", directory, ...args], {
        timeout: 400,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "";
    }
  };
  const value: GitSnapshot = {
    branch: run(["rev-parse", "--abbrev-ref", "HEAD"]),
    commit: run(["rev-parse", "HEAD"]),
    remote: run(["config", "--get", "remote.origin.url"]),
  };
  gitCache.set(directory, { at: Date.now(), value });
  return value;
}

const projectCache = new Map<string, ProjectRef>();

export function projectFor(directory: string): ProjectRef {
  const cached = projectCache.get(directory);
  if (cached) return cached;
  const snapshot = gitSnapshot(directory);
  const key = snapshot.remote || directory;
  const project: ProjectRef = {
    id: `prj_${sha1(key).slice(0, 24)}`,
    directory,
    remote: snapshot.remote || undefined,
  };
  projectCache.set(directory, project);
  return project;
}
