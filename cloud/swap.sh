#!/bin/sh
# Runs on the VM as root. Safe hot-fix of the cgcp container, the same way every time:
#   1. candidate  = the live image + the staged files (the live container is not touched)
#   2. smoke test = the candidate runs on other ports with an EMPTY home, so it cannot resume or touch any session
#   3. cutover    = the live container is stopped, the candidate is started under the same name with the same mounts, ports and
#                   secrets (sessions live on the mounted disk, so they resume as in the same container); a failed health check
#                   puts the old container back
# Usage: swap.sh <staged-dir> [prepare|cutover]   prepare = steps 1-2 only. Everything in <staged-dir> is copied to /opt/cgcp.
set -eu
STAGE="$1"; MODE="${2:-cutover}"
LIVE=cgcp; CAND=cgcp-cand; SMOKE=cgcp-smoke
say() { echo "[swap] $*"; }
cleanup() { docker rm -f "$CAND" "$SMOKE" >/dev/null 2>&1 || true; rm -rf /tmp/cgcp-smoke-home; }
trap cleanup EXIT
cleanup

insp() { docker inspect "$LIVE" --format "$1"; }
BIN="$(insp '{{range .Mounts}}{{if eq .Destination "/usr/local/bin/claude"}}{{.Source}}{{end}}{{end}}')"
ENVS="$(insp '{{range .Config.Env}}{{println .}}{{end}}')"
APORT="$(echo "$ENVS" | sed -n 's/^CGCP_AGENTD_PORT=//p')"; GPORT="$(echo "$ENVS" | sed -n 's/^CGCP_GATEWAY_PORT=//p')"
[ -n "$BIN" ] && [ -n "$APORT" ] && [ -n "$GPORT" ] || { say "cannot read the live container's settings"; exit 2; }
TOKEN="$(cat /srv/cgcp/secrets/control_token)"

say "1/3 candidate image"
docker create --name "$CAND" cgcp:latest >/dev/null
docker cp "$STAGE/." "$CAND:/opt/cgcp/"
docker commit "$CAND" cgcp:next >/dev/null
docker rm -f "$CAND" >/dev/null

say "2/3 smoke test on spare ports, empty home"
mkdir -p /tmp/cgcp-smoke-home && chown 1000:1000 /tmp/cgcp-smoke-home
docker run -d --name "$SMOKE" --network host -e CGCP_AGENTD_PORT=18121 -e CGCP_GATEWAY_PORT=18130 -e CGCP_PROXY_PORT=18199 -e TRANSLATOR_PORT=18198 \
  -v /tmp/cgcp-smoke-home:/home/user -v /srv/cgcp/secrets:/run/secrets:ro -v "$BIN:/usr/local/bin/claude:ro" cgcp:next >/dev/null
ok=0
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  sleep 2
  if curl -fs -m3 -H "x-cgcp-token: $TOKEN" http://127.0.0.1:18121/health | grep -q '"ok":true' && curl -s -o /dev/null -m3 http://127.0.0.1:18199/; then ok=1; break; fi
done
if [ "$ok" != 1 ]; then say "SMOKE FAILED; the live container is untouched"; docker logs --tail 15 "$SMOKE" 2>&1 | sed 's/^/[smoke] /'; exit 3; fi
docker rm -f "$SMOKE" >/dev/null
say "smoke test passed"
[ "$MODE" = prepare ] && { say "prepared only; cgcp:next is ready for cutover"; exit 0; }

say "3/3 cutover"
docker tag cgcp:latest cgcp:prev
docker stop -t 10 "$LIVE" >/dev/null
docker rename "$LIVE" cgcp-prev
# Per-session jail (plan: delegation passes, option A): the live container keeps the launcher socket and the switch when the daemon asked for it (CGCP_JAIL=1), so a hot redeploy never undoes it.
JAIL_ARGS=""; [ "${CGCP_JAIL:-0}" = 1 ] && JAIL_ARGS="-v /run/cgcp:/run/cgcp -e CGCP_JAIL=1"
start() {
  docker run -d --name "$LIVE" --restart unless-stopped --network host $JAIL_ARGS \
    -e CGCP_AGENTD_PORT="$APORT" -e CGCP_GATEWAY_PORT="$GPORT" \
    -v ${CGCP_MOUNT:-/mnt/cgcp}/home/user:/home/user -v ${CGCP_MOUNT:-/mnt/cgcp}/tmp-claude:/tmp -v /srv/cgcp/secrets:/run/secrets:ro -v "$BIN:/usr/local/bin/claude:ro" \
    --mount type=bind,source=/mnt/cgcp-shares,target=/home/user/cloud-shares,readonly,bind-propagation=rslave "$1" >/dev/null
}
start cgcp:next
healthy=0
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  sleep 2
  if curl -fs -m3 -H "x-cgcp-token: $TOKEN" "http://127.0.0.1:$APORT/health" | grep -q '"ok":true'; then healthy=1; break; fi
done
if [ "$healthy" != 1 ]; then
  say "NEW CONTAINER UNHEALTHY; rolling back"
  docker rm -f "$LIVE" >/dev/null 2>&1 || true
  docker rename cgcp-prev "$LIVE"; docker start "$LIVE" >/dev/null
  exit 4
fi
docker tag cgcp:next cgcp:latest
docker rm -f cgcp-prev >/dev/null 2>&1 || true
say "done: the new container is live; cgcp:prev is the previous image for a manual rollback"
