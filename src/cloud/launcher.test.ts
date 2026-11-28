// The per-session launcher (cloud/launcher.py) and agentd's client (launcher-client.ts): the container plan, the validation, the framing, and a full round trip through a REAL launcher process with a fake `docker`.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FrameReader, encodeFrame, filterEnv, spawnViaLauncher } from "./launcher-client.js";

const LAUNCHER = path.resolve(__dirname, "../../cloud/launcher.py");
const SID = "11111111-aaaa-bbbb-cccc-000000000001", TOKEN = "t0ken-for-the-test";
let dir: string, env: NodeJS.ProcessEnv, srv: ChildProcess | null = null, sock: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-test-")); sock = path.join(dir, "l.sock");
  fs.mkdirSync(path.join(dir, "secrets")); fs.writeFileSync(path.join(dir, "secrets", "control_token"), TOKEN + "\n");
  const log = path.join(dir, "docker.log"); fs.writeFileSync(log, "");
  // a fake docker: `run` records its argv and behaves like `cat` (echo stdin to stdout, exit 0 at EOF; 'DIE' exits 7); `rm` and `kill` are recorded
  fs.writeFileSync(path.join(dir, "docker"), `#!/bin/bash\necho "$@" >> ${log}\ncase "$1" in run) while IFS= read -r l; do [ "$l" = DIE ] && exit 7; echo "echo:$l"; done; exit 0;; *) exit 0;; esac\n`, { mode: 0o755 });
  env = { ...process.env, CGCP_SOCKET: sock, CGCP_DOCKER: path.join(dir, "docker"), CGCP_MOUNT: "/mnt/cgcp", CGCP_SECRETS: path.join(dir, "secrets"), CGCP_JAIL_ROOT: "/srv/cgcp/jails", CGCP_CLAUDE_BIN: "/opt/claude/1/claude" };
  // the running launcher has its own mount root and jail root (temp folders) so it can create what it binds and the working folder exists
  fs.mkdirSync(path.join(dir, "mnt", "home", "user", "data", "proj-a"), { recursive: true });
  srv = spawn("python3", [LAUNCHER, "serve"], { env: { ...env, CGCP_MOUNT: path.join(dir, "mnt"), CGCP_JAIL_ROOT: path.join(dir, "jails") }, stdio: "ignore" });
  for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
});
afterAll(() => { srv?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const plan = (req: unknown) => spawnSync("python3", [LAUNCHER, "plan", JSON.stringify(req)], { encoding: "utf8", env });
const base = { session_id: SID, cwd: "/home/user/data/proj-a", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:18099", HOME: "/evil", AWS_SECRET: "x", OPENCODE_KEY: "k" }, args: ["--print", "hi"] };

describe("the container plan", () => {
  let argv: string[] = [], mounts: string[] = [];
  beforeAll(() => { argv = JSON.parse(plan(base).stdout); mounts = argv.flatMap((a, i) => (a === "--mount" ? [argv[i + 1]!] : [])); });
  it("drops every capability, forbids gaining any, limits processes and memory, and has no privileged mode or docker socket", () => {
    for (const f of ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "--memory", "--rm"]) expect(argv).toContain(f);
    expect(argv.join(" ")).not.toMatch(/--privileged|--cap-add|docker\.sock/);
  });
  it("mounts only this session's folder, ITS sources folder (rslave), its own transcripts, ONE secret file and the claude binary read-only", () => {
    expect(mounts).toContain("type=bind,source=/mnt/cgcp/home/user/data/proj-a,target=/home/user/data/proj-a");
    expect(mounts).toContain(`type=bind,source=/srv/cgcp/jails/cj-${require("node:crypto").createHash("sha256").update(SID).digest("hex").slice(0, 10)}/sources,target=/home/user/sources,bind-propagation=rslave`);
    expect(mounts).toContain("type=bind,source=/mnt/cgcp/home/user/.claude/projects/-home-user-data-proj-a,target=/home/user/.claude/projects/-home-user-data-proj-a");
    expect(mounts.some((m) => m.endsWith("target=/run/secrets/control_token,readonly"))).toBe(true);
    expect(mounts.filter((m) => m.includes("secrets")).length).toBe(1);
    expect(mounts).toContain("type=bind,source=/opt/claude/1/claude,target=/usr/local/bin/claude,readonly");
    expect(argv.join(" ")).not.toContain("original-sources"); expect(mounts.every((m) => !m.includes("/home/user,") && !m.endsWith("source=/mnt/cgcp/home/user"))).toBe(true);
  });
  it("passes only the allowed environment (no secrets, HOME fixed) and runs the claude binary with the given arguments, never another program", () => {
    const e = argv.flatMap((a, i) => (a === "-e" ? [argv[i + 1]!] : []));
    expect(e.sort()).toEqual(["ANTHROPIC_BASE_URL=http://127.0.0.1:18099", "HOME=/home/user"]);
    expect(argv[argv.indexOf("--entrypoint") + 1]).toBe("/usr/local/bin/claude"); expect(argv.slice(-2)).toEqual(["--print", "hi"]);
  });
  it("has a stable container name per session and a different one for another session", () => {
    const n = (sid: string) => { const a = JSON.parse(plan({ ...base, session_id: sid }).stdout) as string[]; return a[a.indexOf("--name") + 1]; };
    expect(n(SID)).toBe(n(SID)); expect(n(SID)).not.toBe(n("22222222-aaaa-bbbb-cccc-000000000002")); expect(n(SID)).toMatch(/^cgcp-s-[0-9a-f]{10}$/);
  });
});

describe("validation", () => {
  it("refuses a bad session id, a folder outside /home/user or with .. or a comma, and bad args or env", () => {
    for (const bad of [{ session_id: "../x" }, { session_id: "short" }, { cwd: "/etc" }, { cwd: "/home/user/../etc" }, { cwd: "/home/user/a,b" }, { cwd: "relative/x" }, { args: "x" }, { args: [1] }, { env: { A: 1 } }]) {
      expect(plan({ ...base, ...bad }).status, JSON.stringify(bad)).toBe(2);
    }
  });
});

describe("framing and the environment filter (agentd side)", () => {
  it("cuts frames at any chunk boundary", () => {
    const wire = Buffer.concat([encodeFrame(0, "hello"), encodeFrame(2, '{"code":0}'), encodeFrame(1)]), r = new FrameReader(), got: { kind: number; payload: string }[] = [];
    for (const b of wire) for (const f of r.push(Buffer.from([b]))) got.push({ kind: f.kind, payload: f.payload.toString() });
    expect(got).toEqual([{ kind: 0, payload: "hello" }, { kind: 2, payload: '{"code":0}' }, { kind: 1, payload: "" }]);
  });
  it("keeps the session variables and drops agentd's own secrets", () => {
    expect(filterEnv({ ANTHROPIC_BASE_URL: "u", ANTHROPIC_API_KEY: "cgcp-local-proxy", OPENCODE_KEY: "k", AWS_SECRET_ACCESS_KEY: "s", CGCP_TOKEN_FILE: "/run/secrets/control_token", PATH: "/x", CGCP_GATEWAY_PORT: "18030", X: undefined })).toEqual({ ANTHROPIC_BASE_URL: "u", ANTHROPIC_API_KEY: "cgcp-local-proxy", CGCP_GATEWAY_PORT: "18030" });
  });
});

describe("a real round trip: client, framing, launcher process, fake docker", () => {
  const run = (token: string, session = SID) => {
    const err: string[] = [], p = spawnViaLauncher({ sessionId: session, token, socket: sock, onStderr: (s) => err.push(s) }, { command: "claude", args: ["--print"], cwd: "/home/user/data/proj-a", env: { ANTHROPIC_BASE_URL: "u", SECRET_X: "no" } } as never);
    const out: string[] = []; p.stdout.on("data", (d: Buffer) => out.push(d.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => p.on("exit", (code, signal) => res({ code, signal })));
    return { p, out, err, exit };
  };
  it("echoes what the client writes and reports exit 0 at end of input", async () => {
    const r = run(TOKEN); r.p.stdin.write("one\n"); r.p.stdin.write("two\n"); r.p.stdin.end();
    expect(await r.exit).toEqual({ code: 0, signal: null }); expect(r.out.join("")).toBe("echo:one\necho:two\n");
    const log = fs.readFileSync(path.join(dir, "docker.log"), "utf8"); expect(log).toContain("run -i --rm --name cgcp-s-"); expect(log).not.toContain("SECRET_X");
  });
  it("reports the exit code of the container", async () => {
    const r = run(TOKEN); r.p.stdin.write("DIE\n"); expect((await r.exit).code).toBe(7);
  });
  it("refuses a wrong token and a bad session id without starting a container, and says so on stderr", async () => {
    const before = fs.readFileSync(path.join(dir, "docker.log"), "utf8").split("\n").filter((l) => l.startsWith("run")).length;
    const a = run("wrong"); expect((await a.exit).code).toBe(126); expect(a.err.join("")).toMatch(/refused: forbidden/);
    const b = run(TOKEN, "../bad"); expect((await b.exit).code).toBe(126);
    expect(fs.readFileSync(path.join(dir, "docker.log"), "utf8").split("\n").filter((l) => l.startsWith("run")).length).toBe(before);
  });
  it("reports 127 when the launcher is not there", async () => {
    const err: string[] = [], p = spawnViaLauncher({ sessionId: SID, token: TOKEN, socket: path.join(dir, "nope.sock"), onStderr: (s) => err.push(s) }, { command: "c", args: [], cwd: "/home/user/x", env: {} } as never);
    expect(await new Promise((res) => p.on("exit", (c) => res(c)))).toBe(127); expect(err.join("")).toMatch(/unreachable/);
  });
});
