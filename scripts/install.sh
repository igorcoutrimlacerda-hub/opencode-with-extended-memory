#!/usr/bin/env bash
# Instala a Memória Estendida no OpenCode do usuário:
#  - symlink do plugin em ~/.config/opencode/plugins/memoria
#  - registro em ~/.config/opencode/opencode.json (preserva o restante)
#  - configuração do plugin em ~/.config/opencode/memoria.json
#  - token e diretório ~/.memd, e inicia o memd
set -euo pipefail

SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do SELF="$(readlink "$SELF")"; done
REPO="$(cd "$(dirname "$SELF")/.." && pwd -P)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
PLUGIN_LINK="$CONFIG_DIR/plugins/memoria"
OPENCODE_JSON="$CONFIG_DIR/opencode.json"
PLUGIN_CONFIG="$CONFIG_DIR/memoria.json"
MEMD_HOME="${MEMD_HOME:-$HOME/.memd}"
MEMDCTL="$REPO/scripts/memdctl"

find_bun() {
  if [ -n "${MEMORIA_BUN:-}" ] && [ -x "${MEMORIA_BUN}" ]; then echo "$MEMORIA_BUN"; return 0; fi
  if command -v bun >/dev/null 2>&1; then command -v bun; return 0; fi
  if command -v opencode-cli >/dev/null 2>&1; then command -v opencode-cli; return 0; fi
  local dir latest
  dir="$HOME/Library/Application Support/ai.opencode.desktop/cli"
  if [ -d "$dir" ]; then
    latest="$(ls -1d "$dir"/*/opencode-cli 2>/dev/null | sort | tail -n 1 || true)"
    if [ -n "$latest" ] && [ -x "$latest" ]; then echo "$latest"; return 0; fi
  fi
  return 1
}

BUN_BIN="$(find_bun || true)"
if [ -z "$BUN_BIN" ]; then
  echo "Não encontrei o binário Bun/OpenCode. Defina MEMORIA_BUN=/caminho/do/bun e rode de novo." >&2
  exit 1
fi
export MEMORIA_BUN="${MEMORIA_BUN:-$BUN_BIN}"

echo "==> Memória Estendida — instalação"
echo "    repo:   $REPO"
echo "    bun:    $BUN_BIN"
echo "    config: $CONFIG_DIR"

chmod +x "$MEMDCTL" "$REPO/scripts/install.sh" 2>/dev/null || true

mkdir -p "$CONFIG_DIR/plugins" "$MEMD_HOME"
chmod 700 "$MEMD_HOME" 2>/dev/null || true

echo "==> vinculando plugin"
rm -rf "$PLUGIN_LINK"
ln -sfn "$REPO/plugin" "$PLUGIN_LINK"
echo "    $PLUGIN_LINK -> $REPO/plugin"

echo "==> registrando em opencode.json"
BUN_BE_BUN=1 "$BUN_BIN" "$REPO/scripts/merge-opencode.ts" "$OPENCODE_JSON" "$PLUGIN_LINK"

echo "==> instalando agentes (Software Engineer, Planner, Builder)"
mkdir -p "$CONFIG_DIR/agents"
if [ -d "$REPO/agents" ]; then
  for agent_file in "$REPO"/agents/*.md; do
    [ -f "$agent_file" ] || continue
    cp "$agent_file" "$CONFIG_DIR/agents/$(basename "$agent_file")"
    echo "    $CONFIG_DIR/agents/$(basename "$agent_file")"
  done
fi

if [ ! -f "$PLUGIN_CONFIG" ]; then
  echo "==> criando $PLUGIN_CONFIG"
  cat > "$PLUGIN_CONFIG" <<EOF
{
  "enabled": true,
  "autostart": true,
  "url": "http://127.0.0.1:7099",
  "tokenFile": "$MEMD_HOME/token",
  "memdEntry": "$REPO/memd/src/main.ts",
  "port": 7099,
  "timeoutMs": 1500,
  "startTimeoutMs": 6000,
  "inject": true,
  "commands": true,
  "tools": true,
  "telemetry": true,
  "debug": true
}
EOF
else
  echo "==> mantendo $PLUGIN_CONFIG existente"
fi

if [ ! -f "$MEMD_HOME/config.json" ]; then
  echo "==> criando $MEMD_HOME/config.json"
  cat > "$MEMD_HOME/config.json" <<'EOF'
{
  "host": "127.0.0.1",
  "port": 7099,
  "locale": "pt",
  "llm": {
    "enabled": true,
    "providerID": "opencode",
    "modelID": "deepseek-v4.1-flash-free",
    "serviceFile": "~/.local/state/opencode/service.json",
    "timeoutMs": 60000,
    "maxNotesPerTurn": 3,
    "maxInputChars": 12000,
    "maxOutputTokens": 800,
    "semanticAliases": true,
    "maxAuxTokensPerDay": 200000,
    "maxAuxCallsPerDay": 400,
    "aliasMinImportance": 0.45,
    "aliasBatchSize": 24,
    "skipTrivialTurns": true
  },
  "sleep": { "idleMinutes": 30, "checkEveryMinutes": 5, "maxSlotsPerRun": 200 },
  "injection": {
    "stableTokens": 800,
    "dynamicTokens": 1400,
    "preferenceTokens": 220,
    "projectTokens": 420,
    "taskTokens": 140,
    "whiteboardTokens": 800,
    "maxHypotheses": 2,
    "planTokens": 180
  },
  "git": {
    "enabled": true,
    "repoDir": "~/.memd/repos",
    "commitDelayMs": 2000,
    "authorName": "Memória Estendida",
    "authorEmail": "memoria@local",
    "syncFromGit": true
  },
  "map": {
    "enabled": true,
    "autoRefresh": true,
    "maxFiles": 5000,
    "maxFileBytes": 512000,
    "refreshDelayMs": 3000,
    "injectTokens": 180
  },
  "rag": {
    "enabled": true,
    "routing": "deterministic",
    "fusion": "rrf",
    "rerank": true,
    "maxContextTokens": 1400,
    "maxItemsPerChannel": 4,
    "rrfK": 60,
    "indexCode": true,
    "indexDocuments": true,
    "indexGraph": true,
    "chunkChars": 1200,
    "maxChunksPerFile": 200,
    "adaptiveFeedback": true
  },
  "agents": { "adaptiveTokens": 220, "dynamicTokens": 180, "specializationTokens": 180, "strategiesTokens": 140 },
  "snapshot": {
    "enabled": true,
    "executiveTokens": 420,
    "compactTokens": 220,
    "refreshDebounceMs": 2000,
    "includeInInject": true,
    "injectWhenChanged": true,
    "reinjectAfterTurns": 25
  },
  "attention": {
    "enabled": true,
    "candidateWindow": 6,
    "maxSuspendedPerAgent": 3,
    "reassessWithoutProgress": 2,
    "quickTasksBeforeReassess": 2,
    "hysteresis": 12,
    "agingPerCycle": 2,
    "explorationBudget": 3,
    "peripheralErrorThreshold": 3,
    "peripheralWindowMinutes": 15,
    "neural": {
      "enabled": false,
      "modelPath": "~/.memd/models/attention-nn.json",
      "shadow": true,
      "rl": {
        "enabled": false,
        "learningRate": 0.05,
        "maxAbsWeight": 0.5,
        "maxAdjustment": 0.25
      }
    },
    "weights": {
      "importance": 1.0,
      "urgency": 0.8,
      "impact": 0.7,
      "unblock": 0.8,
      "effort": -0.4,
      "progress": 0.6,
      "confidence": 0.6,
      "wait": 0.5,
      "switchCost": -0.7,
      "learning": 0.4,
      "neural": 0.0
    }
  },
  "privacy": {
    "restricted": false,
    "restrictedProjects": []
  },
  "embeddings": {
    "mode": "hash",
    "dim": 512,
    "fallback": "hash",
    "provider": "ollama",
    "baseURL": "http://127.0.0.1:11434",
    "model": "nomic-embed-text",
    "timeoutMs": 15000
  },
  "reflection": { "enabled": false },
  "guide": { "mode": "off" },
  "triggers": { "repeatError": 2, "editsWithoutTest": 3 },
  "exclude": []
}
EOF
fi

if [ ! -f "$MEMD_HOME/token" ]; then
  echo "==> gerando token local"
  (umask 077; openssl rand -hex 32 > "$MEMD_HOME/token" 2>/dev/null || BUN_BE_BUN=1 "$BUN_BIN" -e 'console.log(crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", ""))' > "$MEMD_HOME/token")
fi

echo "==> iniciando memd"
"$MEMDCTL" start || echo "AVISO: memd não subiu agora; o plugin tenta iniciar sob demanda."

echo
echo "Instalação concluída. Reinicie o OpenCode para carregar o plugin."
echo "Verifique com: $MEMDCTL status"
echo "Depois, na sessão: /memoria"
