const SENSITIVE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "private_key", pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i },
  { name: "api_key_sk", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "aws_key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "google_key", pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}/i },
  {
    name: "credential_assignment",
    pattern: /\b(?:password|passwd|senha|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"',;]{6,}/i,
  },
  { name: "url_credentials", pattern: /:\/\/[^:/\s@]+:[^@\s/]+@/ },
];

/** Deterministic detector for secrets/credentials that must never be promoted across projects. */
export function sensitiveContentReason(text: string | null | undefined): string | undefined {
  const value = text ?? "";
  if (!value.trim()) return undefined;
  for (const item of SENSITIVE_PATTERNS) {
    if (item.pattern.test(value)) return item.name;
  }
  return undefined;
}
