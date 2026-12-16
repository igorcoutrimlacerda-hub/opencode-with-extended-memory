import type { Config } from "../config.ts";
import { deepseekApiKey, discoverService } from "../llm.ts";

export function isExternalProcessingAllowed(config: Config, projectID?: string | null): boolean {
  const privacy = config.privacy;
  if (!privacy) return true;
  if (privacy.restricted) return false;
  if (projectID && Array.isArray(privacy.restrictedProjects) && privacy.restrictedProjects.includes(projectID)) return false;
  return true;
}

/** Diagnóstico de destinos de processamento sem registrar conteúdo de memória/turnos. */
export function describeDataDestinations(config: Config, projectID?: string | null): Record<string, unknown> {
  const allowed = isExternalProcessingAllowed(config, projectID);
  const llmEnabled = Boolean(config.llm.enabled) && allowed;
  const providerKind = config.llm.provider === "deepseek" ? "deepseek-api" : "opencode-service";
  const service = config.llm.provider === "opencode" ? discoverService(config) : undefined;
  const credentialConfigured = config.llm.provider === "deepseek" ? Boolean(deepseekApiKey(config)) : Boolean(service);
  const llmDestination = llmEnabled
    ? {
        kind: providerKind,
        model: config.llm.modelID,
        endpoint: config.llm.provider === "deepseek" ? config.llm.apiBase : "opencode/service.json",
        intermediary: config.llm.provider === "opencode",
        local: false,
        credentialConfigured,
      }
    : null;
  const embeddingMode = config.embeddings.mode;
  const embeddingExternal = embeddingMode === "semantic-local";
  const embeddingDestination =
    embeddingExternal && allowed
      ? {
          kind: config.embeddings.provider,
          model: config.embeddings.model,
          endpoint: config.embeddings.baseURL,
          local: config.embeddings.provider === "ollama" && /127\.0\.0\.1|localhost/.test(config.embeddings.baseURL),
        }
      : null;
  const projectRestricted = Boolean(projectID && config.privacy?.restrictedProjects?.includes(projectID));
  return {
    projectID: projectID ?? null,
    externalProcessingAllowed: allowed,
    restricted: {
      global: Boolean(config.privacy?.restricted),
      project: projectRestricted,
      effective: !allowed,
    },
    destinations: {
      extraction: {
        enabled: llmEnabled,
        blocked: Boolean(config.llm.enabled) && !allowed,
        destination: llmDestination,
        dataTypes: ["user_turn_text", "assistant_text", "tool_actions", "commands", "errors"],
      },
      aliases: {
        enabled: llmEnabled && Boolean(config.llm.semanticAliases),
        blocked: Boolean(config.llm.enabled && config.llm.semanticAliases) && !allowed,
        destination: llmDestination,
        dataTypes: ["note_statement", "note_evidence"],
      },
      embeddings: {
        mode: embeddingMode,
        external: embeddingExternal,
        blocked: embeddingExternal && !allowed,
        destination: embeddingDestination,
        dataTypes: embeddingExternal ? ["note_statement", "note_evidence", "query_text"] : [],
      },
    },
    mainModel: {
      calledByMemd: false,
      controlledBy: "OpenCode",
      note: "O memd não chama o modelo principal; verifique o provedor configurado no OpenCode antes de descrever a instalação como totalmente local.",
    },
    contentLoggedInDiagnostics: false,
  };
}
