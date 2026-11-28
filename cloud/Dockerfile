# A cloud session's home: the same Claude Code binary as the local computer, same user and same paths.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv python3-yaml git rsync openssh-client ca-certificates curl procps tini build-essential jq ripgrep zip unzip \
 && rm -rf /var/lib/apt/lists/*
RUN pip3 install --break-system-packages --no-cache-dir ruff
RUN userdel node 2>/dev/null || true; useradd -u 1000 -m -s /bin/bash user
RUN mkdir -p /opt/cgcp && chown user:user /opt/cgcp
COPY package.json package-lock.json /opt/cgcp/
RUN cd /opt/cgcp && npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY dist /opt/cgcp/dist
COPY model_proxy.py deepseek_proxy.py entrypoint.sh /opt/cgcp/
# The Claude Code binary is not in the image: it lives on the persistent disk, per version, and is mounted at /usr/local/bin/claude.
RUN chmod 755 /opt/cgcp/entrypoint.sh
USER user
ENV HOME=/home/user CLAUDE_BIN=/usr/local/bin/claude CAPTURE=0 DISABLE_AUTOUPDATER=1
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/cgcp/entrypoint.sh"]
