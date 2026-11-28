// The SSH side: one generated config (so nothing touches ~/.ssh/config), the persistent link, remote commands, provisioning and file copies.
import { jailEnabled } from "../cloud/jail.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CONFIG, HOME, ROOT, RUN_DIR, controlToken } from "./config.js";

/** The optional second model proxy copied into the VM image; set CGCP_PROXY_FILE to its path. */
const PROXY_FILE = process.env.CGCP_PROXY_FILE ?? path.join(os.homedir(), "proxy", "deepseek_proxy.py");
const execFileP = promisify(execFile);
export const SSH_CONFIG = path.join(RUN_DIR, "ssh_config");
export const SSH_BIN_DIR = path.join(RUN_DIR, "ssh-bin");
export const SSH_HOST = "cgcp-vm";
const FORWARD_REMOTE_PORT = 18097;

/** The container reaches the forwarder and gateway on the VM's loopback; this daemon reaches agentd the same way. */
export function linkArgs(cfg = CONFIG): string[] {
  return ["-N", "-F", SSH_CONFIG,
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ExitOnForwardFailure=yes",
    "-L", `127.0.0.1:${cfg.agentdPort}:127.0.0.1:${cfg.agentdPort}`,
    "-R", `127.0.0.1:${cfg.gatewayPort}:127.0.0.1:${cfg.gatewayPort}`,
    "-R", `127.0.0.1:${FORWARD_REMOTE_PORT}:127.0.0.1:${cfg.forwarderPort}`,
    SSH_HOST];
}

let vmIp: string | null = null;
/** The VM's address changes when it restarts. With no external address the connection goes through IAP. */
export function setVmIp(ip: string | null | undefined) { vmIp = ip ?? null; }

/** Syncs start in parallel and each one calls writeSshConfig: a plain rewrite would truncate the file while another ssh is reading it. */
export function writeIfChanged(file: string, content: string, mode: number) {
  try { if (fs.readFileSync(file, "utf8") === content) return; } catch { /* first write */ }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

/** Pure: the version of a Claude Code binary from its install path. It becomes a folder name and a shell word, so anything else is refused. */
export function claudeVersionOf(binPath: string): string {
  const v = path.basename(binPath);
  if (!/^\d+\.\d+\.\d+[A-Za-z0-9.-]*$/.test(v)) throw new Error(`cannot tell the Claude Code version from ${binPath}`);
  return v;
}

/** The local end of the one shared IAP tunnel. Every ssh to the VM (the ~30 mutagen
 * sessions, the link, rsync, scp) connects here, so ONE gcloud process carries all of them. The old route started a gcloud Python process
 * per connection as a ProxyCommand: ~30 relays while the VM ran, and a burst of Python start-ups on every reconnect. */
export const IAP_TUNNEL_PORT = 18022;

/** Pure: the ssh route to the VM. An external address is used directly; otherwise the shared local tunnel (HostKeyAlias keeps the VM's
 * known-hosts entry under its own name, not under 127.0.0.1). */
export function sshRoute(ip: string | null, cfg: { vmName: string } = CONFIG): string {
  return ip ? `HostName ${ip}` : `HostName 127.0.0.1\n  Port ${IAP_TUNNEL_PORT}\n  HostKeyAlias ${cfg.vmName}`;
}

/** Pure: the gcloud command of the shared tunnel. */
export function iapTunnelArgs(cfg: { vmName: string; zone: string; project?: string | null } = CONFIG): string[] {
  return ["compute", "start-iap-tunnel", cfg.vmName, "22", `--local-host-port=127.0.0.1:${IAP_TUNNEL_PORT}`, `--zone=${cfg.zone}`,
    ...(cfg.project ? [`--project=${cfg.project}`] : []), "--verbosity=error"];
}

/** Does anything accept connections on the tunnel port now? */
export function tunnelListening(port = IAP_TUNNEL_PORT, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** Waits (up to timeoutMs) for the shared tunnel when the route needs it; returns at once with an external address. Never throws: a caller
 * whose ssh then fails reports that failure itself. */
export async function tunnelReady(timeoutMs = 20_000): Promise<boolean> {
  if (vmIp) return true;
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await tunnelListening()) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Keeps the one shared tunnel up while `wanted` says (VM running, no external address) and stops it when not: a stopped VM then costs
 * nothing, because an ssh to a closed local port fails at once instead of starting a gcloud process. */
export class IapTunnel {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private watch: NodeJS.Timeout | null = null;
  private delay = 2000;
  private stopped = true;
  private planned = false;
  readonly gate = new RetryGate(3);

  constructor(private readonly wanted: () => Promise<boolean>, private readonly cfg = CONFIG) {}

  start() {
    this.stopped = false;
    this.gate.reset();
    void this.tick();
    this.watch = setInterval(() => void this.check(), 10_000);
    this.watch.unref();
  }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); if (this.watch) clearInterval(this.watch); this.child?.kill(); this.child = null; }
  /** Drop the tunnel so the next tick opens a fresh one (after a VM restart). A planned kill is not a failed try. */
  bounce() { if (this.child) { this.planned = true; this.child.kill(); } }
  /** Starts again with a fresh count of three tries (the Sync button). */
  resume() { this.gate.reset(); this.stopped = false; void this.tick(); }

  private schedule(ms: number) { if (!this.stopped) { this.timer = setTimeout(() => void this.tick(), ms); this.timer.unref(); } }

  private async want(): Promise<boolean> { try { return !vmIp && (await this.wanted()); } catch { return false; } }

  private async check() { if (this.child && !(await this.want())) { this.planned = true; this.child.kill(); } }

  private async tick() {
    if (this.stopped || this.child) return;
    if (!(await this.want())) return this.schedule(5000);
    if (await tunnelListening()) return this.schedule(10_000); // another daemon's tunnel already serves the port
    // NumPy in gcloud's Python speeds up the tunnel's frame masking (gcloud's own advice); site-packages lets the bundled Python see it.
    const child = spawn("gcloud", iapTunnelArgs(this.cfg), { stdio: "ignore", env: { ...process.env, CLOUDSDK_PYTHON_SITEPACKAGES: "1" } });
    this.child = child;
    const up = Date.now();
    child.on("exit", (code) => {
      this.child = null;
      const ran = Date.now() - up;
      if (this.planned) { this.planned = false; this.gate.reset(); this.delay = 2000; this.schedule(this.delay); return; }
      if (ran > 60_000) { this.gate.succeeded(); this.delay = 2000; this.schedule(this.delay); return; }
      if (this.gate.failed(`the shared tunnel exited after ${Math.round(ran / 1000)} s (code ${code ?? "none"})`)) {
        this.delay = Math.min(this.delay * 2, 60_000);
        this.schedule(this.delay);
      } else {
        console.error(`[tunnel] paused after ${this.gate.count} failed tries: ${this.gate.reason}. Press Sync in Claude in GCP to try again.`);
      }
    });
  }
}

export function writeSshConfig(cfg = CONFIG) {
  fs.mkdirSync(SSH_BIN_DIR, { recursive: true });
  const route = sshRoute(vmIp, cfg);
  writeIfChanged(SSH_CONFIG, `Host ${SSH_HOST}
  ${route}
  User user
  IdentityFile ${HOME}/.ssh/google_compute_engine
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile ${RUN_DIR}/known_hosts
`, 0o600);
  // Mutagen finds ssh and scp through MUTAGEN_SSH_PATH: these wrappers apply the same config. Mutagen passes ServerAliveCountMax=1, which drops on any 20 s stall; ssh keeps the first value given, so ours wins.
  for (const tool of ["ssh", "scp"]) {
    writeIfChanged(path.join(SSH_BIN_DIR, tool), `#!/bin/sh\nexec /usr/bin/${tool} -F ${SSH_CONFIG} -oServerAliveCountMax=6 "$@"\n`, 0o700);
  }
}

export const ssh = async (command: string, timeout = 600_000) => {
  await tunnelReady();
  return execFileP("/usr/bin/ssh", ["-F", SSH_CONFIG, SSH_HOST, command], { timeout, maxBuffer: 16 * 1024 * 1024 });
};

/** rsync over the same config, for the once-only seed and for sync-to-local. Never follows symlinks out of the tree. */
export const rsync = async (args: string[]) => {
  await tunnelReady();
  return execFileP("rsync", ["-a", "-z", "--zc=zstd", "--zl=3", "--partial", "-e", `/usr/bin/ssh -F ${SSH_CONFIG}`, ...args], { timeout: 1_800_000, maxBuffer: 16 * 1024 * 1024 });
};

/** At most `max` tries in a row. A try that stays up for over a minute counts as a success and clears the count. After the last failed try the
 * gate pauses: nothing reconnects until someone asks again (the Sync button calls `reset`). the reconnect logic must not loop. */
export class RetryGate {
  private failures = 0;
  private paused_ = false;
  private last: string | null = null;
  constructor(private readonly max = 3) {}
  get paused(): boolean { return this.paused_; }
  get reason(): string | null { return this.last; }
  get count(): number { return this.failures; }
  /** One try failed. Returns true when another try may be made. */
  failed(reason: string): boolean {
    this.failures += 1;
    this.last = reason;
    if (this.failures >= this.max) this.paused_ = true;
    return !this.paused_;
  }
  succeeded(): void { this.failures = 0; this.paused_ = false; this.last = null; }
  reset(): void { this.succeeded(); }
}

/** Keeps the link up for as long as `wanted` says. Backs off on failure, pauses after three failed tries in a row; the daemon works with the link down. */
export class Link {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private delay = 2000;
  private stopped = true;

  private planned = false;
  readonly gate = new RetryGate(3);

  constructor(private readonly wanted: () => Promise<boolean>) {}

  start() { this.stopped = false; this.gate.reset(); void this.tick(); }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.child?.kill(); this.child = null; }
  /** Drop the connection so the next tick reconnects (after a VM restart). A planned kill is not a failed try. */
  bounce() { if (this.child) { this.planned = true; this.child.kill(); } }
  /** Starts again with a fresh count of three tries (the Sync button). */
  resume() { this.gate.reset(); this.stopped = false; void this.tick(); }

  private schedule(ms: number) { if (!this.stopped) this.timer = setTimeout(() => void this.tick(), ms); }

  private async tick() {
    if (this.stopped || this.child) return;
    let want = false;
    try { want = await this.wanted(); } catch { /* treat as not wanted */ }
    if (!want) return this.schedule(5000);
    writeSshConfig();
    const child = spawn("/usr/bin/ssh", linkArgs(), { stdio: "ignore" });
    this.child = child;
    const up = Date.now();
    child.on("exit", (code) => {
      this.child = null;
      const ran = Date.now() - up;
      if (this.planned) { this.planned = false; this.gate.reset(); this.delay = 2000; this.schedule(this.delay); return; }
      if (ran > 60_000) { this.gate.succeeded(); this.delay = 2000; this.schedule(this.delay); return; }
      if (this.gate.failed(`the ssh link exited after ${Math.round(ran / 1000)} s (code ${code ?? "none"})`)) {
        this.delay = Math.min(this.delay * 2, 60_000);
        this.schedule(this.delay);
      } else {
        console.error(`[link] paused after ${this.gate.count} failed tries: ${this.gate.reason}. Press Sync in Claude in GCP to try again.`);
      }
    });
  }
}

/** A new VM needs a moment, and `gcloud compute ssh` installs the login key on first use. Plain ssh works from then on. */
export async function waitForSsh(cfg = CONFIG) {
  const scope = ["--zone", cfg.zone, ...(cfg.project ? ["--project", cfg.project] : []), "--quiet"];
  let last: unknown;
  for (let i = 0; i < 30; i++) {
    try { await execFileP("gcloud", ["compute", "ssh", cfg.vmName, ...scope, "--command=true"], { timeout: 90_000 }); return; }
    catch (e) { last = e; await new Promise((r) => setTimeout(r, 6000)); }
  }
  throw new Error(`the VM did not accept SSH: ${String((last as Error)?.message ?? last).slice(0, 300)}`);
}

/** Idempotent: installs Docker, mounts the persistent disk, installs the secrets, builds the image and (re)starts the container. */
/** The pinned OpenCode Go key version from Secret Manager, or null when it is absent. The value is never logged. */
export async function openCodeKey(): Promise<string | null> {
  const { name, version } = CONFIG.openCodeSecret;
  try {
    const r = await execFileP("gcloud", ["secrets", "versions", "access", version, `--secret=${name}`, "--quiet"], { timeout: 60_000, maxBuffer: 64 * 1024 });
    const v = r.stdout.trim();
    return v.length ? v : null;
  } catch { return null; }
}

export async function provision(log: (s: string) => void = () => {}) {
  writeSshConfig();
  const ctx = fs.mkdtempSync(path.join(RUN_DIR, "ctx-"));
  try {
    const bin = fs.realpathSync(path.join(HOME, ".local/bin/claude"));
    const version = claudeVersionOf(bin);
    for (const f of ["Dockerfile", "entrypoint.sh", "model_proxy.py", "provision.sh"]) fs.copyFileSync(path.join(ROOT, "cloud", f), path.join(ctx, f));
    fs.copyFileSync(PROXY_FILE, path.join(ctx, "deepseek_proxy.py"));
    fs.cpSync(path.join(ROOT, "dist"), path.join(ctx, "dist"), { recursive: true });
    for (const f of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(ROOT, f), path.join(ctx, f));
    await execFileP("tar", ["-C", ctx, "-czf", `${ctx}.tgz`, "."], { timeout: 300_000 });
    log("uploading the build context");
    await execFileP("/usr/bin/scp", ["-F", SSH_CONFIG, `${ctx}.tgz`, `${SSH_HOST}:/tmp/cgcp-context.tgz`], { timeout: 1_200_000 });
    // Secrets go over stdin to files on the VM; they are never placed in an argument or a log.
    const install = `sudo mkdir -p /srv/cgcp/secrets && sudo install -m 600 /dev/null /srv/cgcp/secrets/$NAME && sudo tee /srv/cgcp/secrets/$NAME >/dev/null`;
    const secrets: [string, string][] = [["control_token", controlToken()], ["forward_token", fs.readFileSync(CONFIG.forwardTokenFile, "utf8").trim()]];
    // The OpenCode Go key lives in Secret Manager, read at a pinned version with the local gcloud identity; the VM's own identity stays narrow.
    const oc = await openCodeKey();
    if (oc) secrets.push(["opencode_key", oc]); else log("no OpenCode Go key in Secret Manager; opencode-go sessions will fail");
    for (const [name, value] of secrets) {
      await new Promise<void>((resolve, reject) => {
        const c = spawn("/usr/bin/ssh", ["-F", SSH_CONFIG, SSH_HOST, `NAME=${name}; ${install}`], { stdio: ["pipe", "ignore", "ignore"] });
        c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`could not install the ${name} secret`))));
        c.stdin!.end(value);
      });
    }
    const provisionEnv = `sudo CGCP_MOUNT=${CONFIG.disk.mountDir} CGCP_AGENTD_PORT=${CONFIG.agentdPort} CGCP_GATEWAY_PORT=${CONFIG.gatewayPort} CGCP_CLAUDE_VERSION=${version} CGCP_JAIL=${jailEnabled() ? "1" : "0"} sh /tmp/cgcp-ctx/provision.sh`;   // the per-session jail (plan: delegation passes) follows the daemon's own switch, so a redeploy never undoes it
    // The disk has to be mounted before the binary can be placed on it.
    await ssh(`set -e; rm -rf /tmp/cgcp-ctx; mkdir -p /tmp/cgcp-ctx; tar -C /tmp/cgcp-ctx -xzf /tmp/cgcp-context.tgz; ${provisionEnv} disk`, 300_000);
    const claudeDir = `${CONFIG.disk.mountDir}/opt/claude/${version}`;
    log(`placing Claude Code ${version} on the persistent disk`);
    await rsync(["--rsync-path", `mkdir -p ${claudeDir} && rsync`, bin, `${SSH_HOST}:${claudeDir}/claude`]);
    log("building the image on the VM");
    await ssh(`set -e; ${provisionEnv}`, 1_200_000);
  } finally {
    fs.rmSync(ctx, { recursive: true, force: true });
    fs.rmSync(`${ctx}.tgz`, { force: true });
  }
}

/** Files that make the image itself (system packages, npm dependencies). If they change, only a full rebuild helps. */
function imageStamp(): string {
  const h = crypto.createHash("sha256");
  for (const f of [path.join(ROOT, "package.json"), path.join(ROOT, "package-lock.json"), path.join(ROOT, "cloud", "Dockerfile")]) h.update(fs.readFileSync(f));
  return h.digest("hex");
}
const STAMP_FILE = "/srv/cgcp/image.stamp";

/** Records which image inputs the running container was built from (called after a full provision). */
export async function writeImageStamp() { await ssh(`echo ${imageStamp()} | sudo tee ${STAMP_FILE} >/dev/null`, 60_000); }

/** The files a hot fix may change, relative to the repo, and where they go inside the image (/opt/cgcp). Add a line here to hot-fix a new file. */
const HOT_FILES: { from: () => string; to: string; mode?: number }[] = [
  { from: () => path.join(ROOT, "dist", "cloud"), to: "dist/cloud" },
  { from: () => path.join(ROOT, "dist", "shared"), to: "dist/shared" },
  { from: () => path.join(ROOT, "cloud", "model_proxy.py"), to: "model_proxy.py" },
  { from: () => path.join(ROOT, "cloud", "entrypoint.sh"), to: "entrypoint.sh", mode: 0o755 },
  { from: () => PROXY_FILE, to: "deepseek_proxy.py" },
];

/** The general hot-fix strategy (use it for every later fix): only what differs is sent (rsync compares content), the live container is not
 * touched while a candidate image is built and smoke-tested on spare ports (cloud/swap.sh), and only then is the live container replaced by
 * the candidate with the same mounts and ports, with a rollback if it is unhealthy. Falls back to the full provision when the image inputs
 * (packages, Dockerfile) changed. `cutover: false` stops after the smoke test. */
export async function hotDeploy(log: (s: string) => void = () => {}, opts: { cutover?: boolean } = {}): Promise<{ mode: "hot" | "prepared" | "full" | "unchanged"; changed: string[]; ms: Record<string, number>; swap?: string }> {
  writeSshConfig();
  const ms: Record<string, number> = {}; let last = Date.now();
  const lap = (k: string) => { const n = Date.now(); ms[k] = n - last; last = n; };
  const have = (await ssh(`cat ${STAMP_FILE} 2>/dev/null || true`, 60_000)).stdout.trim();
  if (have !== imageStamp()) { log("image inputs changed or unknown: full provision"); await provision(log); await writeImageStamp(); lap("full"); return { mode: "full", changed: [], ms }; }
  const stage = fs.mkdtempSync(path.join(RUN_DIR, "hot-"));
  try {
    for (const f of HOT_FILES) { const dest = path.join(stage, f.to); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.cpSync(f.from(), dest, { recursive: true }); if (f.mode) fs.chmodSync(dest, f.mode); }
    lap("stage");
    const out = await rsync(["--checksum", "--delete", "--itemize-changes", "--rsync-path", "mkdir -p ~/cgcp-hot && rsync", `${stage}/`, `${SSH_HOST}:cgcp-hot/`]);
    const changed = out.stdout.split("\n").filter((l) => /^[<>c]f/.test(l)).map((l) => l.slice(12).trim());
    lap("sync");
    if (!changed.length && !out.stdout.includes("deleting")) { log("nothing changed"); return { mode: "unchanged", changed, ms }; }
    await rsync(["--checksum", path.join(ROOT, "cloud", "swap.sh"), `${SSH_HOST}:cgcp-swap.sh`]);
    const r = await ssh(`sudo CGCP_MOUNT=${CONFIG.disk.mountDir} CGCP_JAIL=${jailEnabled() ? "1" : "0"} sh ~/cgcp-swap.sh ~/cgcp-hot ${opts.cutover === false ? "prepare" : "cutover"} 2>&1`, 300_000);
    lap("candidate_smoke_swap");
    return { mode: opts.cutover === false ? "prepared" : "hot", changed, ms, swap: r.stdout.trim().split("\n").slice(-6).join("\n") };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
