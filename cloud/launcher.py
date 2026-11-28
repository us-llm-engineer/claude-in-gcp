#!/usr/bin/env python3
"""cgcp-launcher: starts ONE container per cloud session, from the VM host (plan ~/.claude/plans/quick-read-delegation-passes.md, option A).
agentd runs in the shared container and cannot start containers; it asks this service over a unix socket (mounted into it as /run/cgcp/launcher.sock) and gets the session's stdio back.

  serve                     listen on CGCP_SOCKET (default /run/cgcp/launcher.sock), one thread per session
  plan 'JSON'               print the `docker run` argv for a request (JSON of the header below); runs nothing (tests)

Header (first line from the client, JSON): {"token", "session_id", "cwd", "env": {NAME: value}, "args": [...]}.  The command is always the claude binary: the caller never chooses a program.
Frames after the header, both ways: 1 byte type, 4 bytes big-endian length, payload.
  client -> launcher: 0 stdin bytes, 1 stdin end, 2 kill (payload: signal name)
  launcher -> client: 0 stdout bytes, 1 stderr bytes, 2 exit (payload JSON {"code","signal"}), 3 refusal (payload text; the connection then closes)
Everything the caller sends is validated here; the container gets no capabilities, only its own folders, and only the named environment.
"""
import hmac, json, os, re, signal, socket, struct, subprocess, sys, threading, hashlib

MOUNT = os.environ.get("CGCP_MOUNT", "/mnt/cgcp")                    # the persistent disk: <MOUNT>/home/user is the shared container's /home/user
HOME_IN = "/home/user"
IMAGE = os.environ.get("CGCP_IMAGE", "cgcp:latest")
CLAUDE_BIN = os.environ.get("CGCP_CLAUDE_BIN", "")                   # host path of the versioned claude binary (provision.sh $BIN)
SECRETS = os.environ.get("CGCP_SECRETS", "/srv/cgcp/secrets")
JAIL_ROOT = os.environ.get("CGCP_JAIL_ROOT", "/srv/cgcp/jails")
SOCKET = os.environ.get("CGCP_SOCKET", "/run/cgcp/launcher.sock")
DOCKER = os.environ.get("CGCP_DOCKER", "docker")
MEMORY = os.environ.get("CGCP_SESSION_MEMORY", "2g")
RO_PATHS = [p for p in os.environ.get("CGCP_RO_PATHS", ".claude/skills:.claude/agents:.claude/settings.json:.claude/hooks:.claude/CLAUDE.md").split(":") if p]   # under /home/user, read-only
UID = int(os.environ.get("CGCP_SESSION_UID", "1000"))               # files in the working folder are the human's (uid 1000); isolation comes from the container's own mounts

SAFE_ID = re.compile(r"^[A-Za-z0-9._-]{8,80}$")
ENV_NAME = re.compile(r"^[A-Z_][A-Z0-9_]*$")
ENV_ALLOW = re.compile(r"^(ANTHROPIC_[A-Z_]+|CLAUDE_[A-Z_]+|DISABLE_[A-Z_]+|ENABLE_[A-Z_]+|CGCP_[A-Z_]+|MCP_[A-Z_]+|NODE_[A-Z_]+|BASH_[A-Z_]+|TERM|LANG|LC_[A-Z_]+|NO_COLOR|FORCE_COLOR|CI)$")
ENV_DENY = re.compile(r"(OPENCODE|SECRET|PASSWORD|FORWARD|CGCP_TOKEN_FILE)")


def digest(sid):
    return hashlib.sha256(sid.encode()).hexdigest()


def container_name(sid):
    return "cgcp-s-" + digest(sid)[:10]


def jail_sources(sid):
    return os.path.join(JAIL_ROOT, "cj-" + digest(sid)[:10], "sources")


def slug(folder):
    return re.sub(r"[^A-Za-z0-9]", "-", folder.rstrip("/"))


class Refused(Exception):
    pass


def host_path(p):
    return os.path.join(MOUNT, p.lstrip("/"))


def validate(req, check_token=True):
    if not isinstance(req, dict):
        raise Refused("the header must be a JSON object")
    sid, cwd, env, args = req.get("session_id"), req.get("cwd"), req.get("env") or {}, req.get("args") or []
    if check_token:
        want = open(os.path.join(SECRETS, "control_token")).read().strip()
        if not isinstance(req.get("token"), str) or not hmac.compare_digest(req["token"], want):
            raise Refused("forbidden")
    if not isinstance(sid, str) or not SAFE_ID.match(sid):
        raise Refused("session_id is not a plain id")
    if not isinstance(cwd, str) or not os.path.isabs(cwd) or os.path.normpath(cwd) != cwd.rstrip("/") or not cwd.startswith(HOME_IN + "/") or "\0" in cwd or "," in cwd:
        raise Refused("cwd must be a normalised absolute folder under " + HOME_IN)
    if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str) and "\0" not in v for k, v in env.items()):
        raise Refused("env must map names to strings")
    if not isinstance(args, list) or len(args) > 200 or not all(isinstance(a, str) and len(a) <= 20000 and "\0" not in a for a in args):
        raise Refused("args must be a list of strings")
    clean = {}
    for k, v in env.items():
        if ENV_NAME.match(k) and ENV_ALLOW.match(k) and not ENV_DENY.search(k):
            clean[k] = v
    return sid, cwd.rstrip("/"), clean, args


def build_run(req, check_token=True, interactive=True, exists=lambda p: True):
    """The `docker run` argv of one session. Pure: runs nothing."""
    sid, cwd, env, args = validate(req, check_token)
    mounts = [
        f"type=bind,source={host_path(cwd)},target={cwd}",
        f"type=bind,source={jail_sources(sid)},target={HOME_IN}/sources,bind-propagation=rslave",   # inside the container only: a mount point under the working folder would create a folder in the human's synced project
        f"type=bind,source={host_path(HOME_IN + '/.claude/projects/' + slug(cwd))},target={HOME_IN}/.claude/projects/{slug(cwd)}",
        f"type=bind,source={SECRETS}/control_token,target=/run/secrets/control_token,readonly",
    ]
    if CLAUDE_BIN:
        mounts.append(f"type=bind,source={CLAUDE_BIN},target=/usr/local/bin/claude,readonly")
    for rel in RO_PATHS:
        if not exists(host_path(HOME_IN + "/" + rel)):
            continue   # an optional read-only path this machine does not have is skipped (docker refuses a bind whose source is missing)
        mounts.append(f"type=bind,source={host_path(HOME_IN + '/' + rel)},target={HOME_IN}/{rel},readonly")
    argv = [DOCKER, "run", "-i" if interactive else "-d", "--rm", "--name", container_name(sid), "--network", "host",
            "--user", f"{UID}:{UID}", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", MEMORY,
            "--tmpfs", "/tmp", "--tmpfs", f"{HOME_IN}:uid={UID},gid={UID},mode=0755"]
    for m in mounts:
        argv += ["--mount", m]
    argv += ["--workdir", cwd, "-e", f"HOME={HOME_IN}"]
    for k in sorted(env):
        argv += ["-e", f"{k}={env[k]}"]
    argv += ["--entrypoint", "/usr/local/bin/claude", IMAGE, *args]
    return argv


# ---- framing ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
def send_frame(sock, kind, payload=b"", lock=None):
    data = struct.pack(">BI", kind, len(payload)) + payload
    if lock:
        with lock:
            sock.sendall(data)
    else:
        sock.sendall(data)


def read_exact(f, n):
    buf = b""
    while len(buf) < n:
        chunk = f.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def read_frame(f):
    head = read_exact(f, 5)
    if head is None:
        return None
    kind, n = struct.unpack(">BI", head)
    if n > 16 * 1024 * 1024:
        return None
    body = read_exact(f, n) if n else b""
    return None if body is None else (kind, body)


def prepare(sid, cwd):
    """Creates what the container binds and docker would refuse without: the session's sources folder (owned by its jail uid) and its transcripts folder (owned by the session's uid)."""
    sources = jail_sources(sid)
    os.makedirs(sources, mode=0o755, exist_ok=True)
    try:
        os.chown(sources, int(hashlib.sha256(sid.encode()).hexdigest()[10:18], 16) % 40000 + 20000, -1)
    except OSError:
        pass
    tdir = host_path(HOME_IN + "/.claude/projects/" + slug(cwd))
    os.makedirs(tdir, exist_ok=True)
    try:
        os.chown(tdir, UID, -1)
    except OSError:
        pass


def serve_one(conn):
    f = conn.makefile("rb")
    lock = threading.Lock()
    try:
        line = f.readline(1_000_000)
        try:
            hdr = json.loads(line)
            argv = build_run(hdr, exists=os.path.exists)
            if not os.path.isdir(host_path(hdr["cwd"])):
                raise Refused("the working folder does not exist on this machine")
            prepare(hdr["session_id"], hdr["cwd"].rstrip("/"))
        except Refused as e:
            send_frame(conn, 3, str(e).encode(), lock)
            return
        except ValueError:
            send_frame(conn, 3, b"the header is not JSON", lock)
            return
        sid = json.loads(line)["session_id"]
        subprocess.run([DOCKER, "rm", "-f", container_name(sid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)   # a session started again replaces its old container
        p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)

        def pump(stream, kind):
            while True:
                chunk = stream.read1(65536) if hasattr(stream, "read1") else stream.read(65536)
                if not chunk:
                    return
                try:
                    send_frame(conn, kind, chunk, lock)
                except OSError:
                    return
        t1, t2 = threading.Thread(target=pump, args=(p.stdout, 0), daemon=True), threading.Thread(target=pump, args=(p.stderr, 1), daemon=True)
        t1.start(); t2.start()

        def from_client():
            while True:
                fr = read_frame(f)
                if fr is None:   # the client went away: the session is over
                    subprocess.run([DOCKER, "rm", "-f", container_name(sid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    return
                kind, body = fr
                try:
                    if kind == 0:
                        p.stdin.write(body); p.stdin.flush()
                    elif kind == 1:
                        p.stdin.close()
                    elif kind == 2:
                        name = body.decode(errors="replace")
                        if name in ("SIGTERM", "SIGKILL", "SIGINT"):
                            subprocess.run([DOCKER, "kill", "--signal", name, container_name(sid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except (BrokenPipeError, ValueError, OSError):
                    pass
        threading.Thread(target=from_client, daemon=True).start()
        code = p.wait(); t1.join(2); t2.join(2)
        sig = signal.Signals(-code).name if code < 0 else None
        send_frame(conn, 2, json.dumps({"code": None if sig else code, "signal": sig}).encode(), lock)
    except OSError:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def serve():
    os.makedirs(os.path.dirname(SOCKET), exist_ok=True)
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCKET)
    try:
        os.chown(SOCKET, UID, UID)   # only the uid agentd runs as (the same number inside and outside the container) may ask for containers
    except OSError:
        pass
    os.chmod(SOCKET, 0o600)
    srv.listen(64)
    print(f"cgcp-launcher listening on {SOCKET}", flush=True)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=serve_one, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "serve":
        serve()
    elif len(sys.argv) == 3 and sys.argv[1] == "plan":
        try:
            print(json.dumps(build_run(json.loads(sys.argv[2]), check_token=False)))
        except Refused as e:
            print(f"cgcp-launcher: refused: {e}", file=sys.stderr); sys.exit(2)
    else:
        print(__doc__); sys.exit(2)
