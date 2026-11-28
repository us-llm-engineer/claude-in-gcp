#!/bin/bash
# Starts the model routes and agentd. If any of them dies the container exits and Docker restarts it.
set -euo pipefail
export CGCP_PROXY_PORT="${CGCP_PROXY_PORT:-18099}" TRANSLATOR_PORT="${TRANSLATOR_PORT:-18098}" ANTHROPIC_FORWARD=http://127.0.0.1:18097 FORWARD_TOKEN_FILE=/run/secrets/forward_token
export MCP_TIMEOUT=60000 CGCP_TOKEN_FILE=/run/secrets/control_token

# Sessions must find the same .claude layout as on the local computer, without any local credential.
mkdir -p "$HOME/.claude/projects" "$HOME/.cgcp"
[ -f "$HOME/.claude.json" ] || echo '{"hasCompletedOnboarding":true}' > "$HOME/.claude.json"

# The OpenCode Go key is optional: without it, opencode-go requests fail with a clear error and the Claude models still work.
if [ -f /run/secrets/opencode_key ]; then export OPENCODE_KEY="$(cat /run/secrets/opencode_key)"; fi
PROXY_PORT="$TRANSLATOR_PORT" FORCE_MODEL=deepseek-v4.1-flash python3 /opt/cgcp/deepseek_proxy.py &
TRANSLATOR=$!
unset OPENCODE_KEY
python3 /opt/cgcp/model_proxy.py &
ROUTER=$!
node /opt/cgcp/dist/cloud/agentd.js &
AGENTD=$!
trap 'kill $TRANSLATOR $ROUTER $AGENTD 2>/dev/null || true' TERM INT
wait -n $TRANSLATOR $ROUTER $AGENTD
echo "a service stopped; exiting so Docker restarts the container" >&2
exit 1
