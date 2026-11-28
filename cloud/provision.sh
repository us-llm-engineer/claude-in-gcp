#!/bin/sh
# Runs on the VM as root. Idempotent: safe after a resize, an image change or a fresh VM.
set -eu
MOUNT="${CGCP_MOUNT:-/mnt/cgcp}"
DEV=/dev/disk/by-id/google-cgcp

if ! command -v docker >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq docker.io rsync
fi
command -v rsync >/dev/null 2>&1 || apt-get install -y -qq rsync

mkdir -p "$MOUNT"
blkid "$DEV" >/dev/null 2>&1 || mkfs.ext4 -q -L cgcp "$DEV"
mountpoint -q "$MOUNT" || mount "$DEV" "$MOUNT"
grep -q "$MOUNT" /etc/fstab || echo "$DEV $MOUNT ext4 defaults,nofail 0 2" >> /etc/fstab
mkdir -p "$MOUNT/home/user" "$MOUNT/tmp-claude"
chown -R 1000:1000 "$MOUNT/home" "$MOUNT/tmp-claude"
# Mutagen and rsync arrive as the login user, which must own the mirror.
id user >/dev/null 2>&1 && chown user: "$MOUNT"
mkdir -p "$MOUNT/opt/claude"
id user >/dev/null 2>&1 && chown user: "$MOUNT/opt" "$MOUNT/opt/claude"

# Swap: a memory spike then slows the VM instead of freezing it, SSH and the health answer included (seen with five sessions on 2 GB).
if [ ! -f /swapfile ]; then fallocate -l 4G /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; fi
swapon --show=NAME --noheadings | grep -q '^/swapfile$' || swapon /swapfile
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
sysctl -q vm.swappiness=10

# First pass: only the disk, so the binary can be put on it before the container needs it.
[ "${1:-}" = "disk" ] && exit 0

VERSION="${CGCP_CLAUDE_VERSION:?the Claude Code version is required}"
BIN="$MOUNT/opt/claude/$VERSION/claude"
[ -s "$BIN" ] || { echo "missing $BIN" >&2; exit 1; }
chmod 755 "$BIN"

chmod 755 /srv/cgcp /srv/cgcp/secrets
chown -R 1000:1000 /srv/cgcp/secrets

# A small VM cannot hold the running sessions and an image build together; they resume by themselves afterwards.
[ "$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)" -lt 3000 ] && docker stop -t 5 cgcp >/dev/null 2>&1 || true
docker build -q -t cgcp:latest /tmp/cgcp-ctx
docker rm -f cgcp >/dev/null 2>&1 || true
# Per-session jail (plan: delegation passes, option A; CGCP_JAIL=1 only): the host launcher starts one container per session; agentd reaches it over /run/cgcp/launcher.sock. Without CGCP_JAIL nothing below changes.
JAIL_ARGS=""
if [ "${CGCP_JAIL:-0}" = 1 ]; then
  mkdir -p /run/cgcp /etc/cgcp
  printf 'CGCP_MOUNT=%s\nCGCP_CLAUDE_BIN=%s\nCGCP_IMAGE=cgcp:latest\n' "$MOUNT" "$BIN" > /etc/cgcp/launcher.env
  systemctl enable --now cgcp-launcher >/dev/null 2>&1; systemctl restart cgcp-launcher 2>/dev/null || echo "cgcp-launcher is not installed yet: run bin/jail-provision"
  JAIL_ARGS="-v /run/cgcp:/run/cgcp -e CGCP_JAIL=1"
fi
# Host network: agentd and the proxies listen on loopback, and the SSH link's forwards are on the VM's loopback.
docker run -d --name cgcp --restart unless-stopped --network host \
  -e CGCP_AGENTD_PORT="${CGCP_AGENTD_PORT:-18021}" -e CGCP_GATEWAY_PORT="${CGCP_GATEWAY_PORT:-18030}" \
  -v "$MOUNT/home/user:/home/user" \
  -v "$MOUNT/tmp-claude:/tmp" \
  -v /srv/cgcp/secrets:/run/secrets:ro \
  -v "$BIN:/usr/local/bin/claude:ro" \
  `# Read-only local shares (bin/cloud-shares, shares.json; sshfs by cgcp-shares.service) at ~/cloud-shares/local/<name>. rslave: a remount reaches the container.` \
  $(mkdir -p /mnt/cgcp-shares && echo --mount type=bind,source=/mnt/cgcp-shares,target=/home/user/cloud-shares,readonly,bind-propagation=rslave) \
  $JAIL_ARGS \
  cgcp:latest >/dev/null
# Keep the two newest versions; each is about 325 MB.
ls -1t "$MOUNT/opt/claude" | grep -v "^$VERSION$" | tail -n +2 | while read -r old; do rm -rf -- "$MOUNT/opt/claude/$old"; done
docker ps --filter name=cgcp --format '{{.Status}}'
