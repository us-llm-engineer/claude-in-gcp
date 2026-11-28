// The git gate inside the cloud containers: the Workflow server writes a rule file for the CLOUD sessions' repositories (git-gates.cloud.json); this pushes it, with the hook
// bundle, to the folder the containers see as ~/.cgcp/git-gate, and, once a human switches it on, the containers' ~/.gitconfig points core.hooksPath at the hooks there. The hook reads the pushed
// file offline and fails closed when it is gone. Nothing is pushed while the switch is off, and nothing about local sessions is ever in the pushed file. Nothing here talks to a model or a coder.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GateTransport {
  /** Makes the VM's copy of the folder equal to `stage`. Throws on any failure. */
  mirror(stage: string): Promise<void>;
  /** Of these repository keys (absolute paths seen by the containers) the ones that do not exist on the VM. */
  missingDirs(paths: string[]): Promise<string[]>;
}

export interface GateStatus { enabled: boolean; pushed: boolean; lastPushedAt: string | null; lastError: string | null; missingKeys: string[]; hooksPath: string | null }
export type TickResult = { action: "idle" | "pushed" | "skipped" | "failed"; reason?: string };

const SAFE_DIR = /^\/[A-Za-z0-9._/-]+$/;
const BUNDLE = ["hook-main.js", "hook.js", "decide.js"];

/** The pre-commit and pre-merge-commit script of the containers: the rule file path and the node entry are fixed, git's own arguments pass through. */
export function gateHookScript(dir: string): string {
  if (!SAFE_DIR.test(dir)) throw new Error("the git gate's folder must be an absolute path of letters, digits and . _ / - only");
  return `#!/bin/sh\n# Installed by claude-in-gcp (git gate). The rules are pushed by the daemon on this computer; nothing here asks a server.\nexport VWF_GIT_GATES='${dir}/git-gates.json'\nexec node '${dir}/hook-main.js' "$@"\n`;
}

export class GitGateSync {
  private lastHash: string | null = null;
  private lastPushedAt: string | null = null;
  private lastError: string | null = null;
  private missingKeys: string[] = [];
  private applied = false;
  private pending: Promise<void> = Promise.resolve();
  private running = false;
  private applyFailed = false;

  constructor(private readonly o: {
    workflowDir: string; stateFile: string; containerDir: string; transport: GateTransport; linkUp: () => boolean;
    /** Rewrites the containers' ~/.gitconfig (it asks hooksPath() whether to point at the hooks). */
    applyGitConfig: () => Promise<void>;
    log?: (event: string, data: Record<string, unknown>) => void;
  }) {}

  enabled(): boolean { try { return JSON.parse(fs.readFileSync(this.o.stateFile, "utf8")).enabled === true; } catch { return false; } }
  private store(enabled: boolean) { fs.mkdirSync(path.dirname(this.o.stateFile), { recursive: true }); fs.writeFileSync(this.o.stateFile, JSON.stringify({ enabled }), { mode: 0o600 }); }

  enable() { this.store(true); if (this.lastHash !== null && !this.applied) this.reapply(true); }
  disable() { this.store(false); this.reapply(false); }
  /** Resolves when a pending rewrite of the git config has finished. */
  settle(): Promise<void> { return this.pending; }
  private reapply(on: boolean) {
    this.applied = on;
    this.pending = this.pending.then(() => this.o.applyGitConfig()).then(() => { this.applyFailed = false; if (this.lastError?.startsWith("git config:")) this.lastError = null; })
      .catch((e) => { this.applyFailed = true; this.lastError = `git config: ${(e as Error).message}`; });
  }

  /** The folder git should use as core.hooksPath in the containers, or null: switched off, or nothing usable has been pushed yet (a hooks folder that is missing would silently mean no gate). */
  hooksPath(): string | null { return this.enabled() && this.lastHash !== null ? path.posix.join(this.o.containerDir, "hooks") : null; }

  status(): GateStatus { return { enabled: this.enabled(), pushed: this.lastHash !== null, lastPushedAt: this.lastPushedAt, lastError: this.lastError, missingKeys: this.missingKeys, hooksPath: this.hooksPath() }; }

  async tick(): Promise<TickResult> {
    if (this.applyFailed && this.o.linkUp()) { this.reapply(this.applied); await this.pending; }   // the containers' git config must end up as the switch says
    if (!this.enabled()) return { action: "idle" };
    if (this.running) return { action: "skipped", reason: "a push is already running" };
    if (!this.o.linkUp()) return { action: "skipped", reason: "the VM link is down" };
    this.running = true;
    try { return await this.push(); } finally { this.running = false; }
  }

  private fail(reason: string): TickResult { this.lastError = reason; this.o.log?.("git_gate_push_failed", { reason: reason.slice(0, 300) }); return { action: "failed", reason }; }

  private async push(): Promise<TickResult> {
    const rulesFile = path.join(this.o.workflowDir, "data", "git-gates.cloud.json");
    let rulesText: string;
    try { rulesText = fs.readFileSync(rulesFile, "utf8"); } catch { this.lastError = null; return { action: "skipped", reason: `the cloud rule file ${rulesFile} does not exist yet (register a branch for a cloud session first)` }; }
    let repos: Record<string, unknown>;
    try {
      const j = JSON.parse(rulesText);
      if (j?.version !== 1 || typeof j.repos !== "object" || j.repos === null || Array.isArray(j.repos)) throw new Error("not a version 1 rule file");
      repos = j.repos;
    } catch (e) { return this.fail(`the cloud rule file is not valid (${(e as Error).message}); the copy on the VM was left as it was`); }
    const bundle: Record<string, Buffer> = {};
    for (const f of BUNDLE) {
      try { bundle[f] = fs.readFileSync(path.join(this.o.workflowDir, "dist", "git-gate", f)); }
      catch { return this.fail(`the hook bundle ${f} is missing: build the Workflow server (npm run build in ${this.o.workflowDir})`); }
    }
    const files: Record<string, string | Buffer> = { ...bundle, "package.json": '{"type":"module"}\n', "git-gates.json": rulesText, "hooks/pre-commit": gateHookScript(this.o.containerDir), "hooks/pre-merge-commit": gateHookScript(this.o.containerDir) };
    const hash = crypto.createHash("sha256"); for (const k of Object.keys(files).sort()) hash.update(k).update("\0").update(files[k]!).update("\0");
    const digest = hash.digest("hex");
    if (digest === this.lastHash) return { action: "idle" };
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-gate-"));
    try {
      for (const [name, body] of Object.entries(files)) {
        const f = path.join(stage, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); fs.chmodSync(f, 0o755);
      }
      try { await this.o.transport.mirror(stage); } catch (e) { return this.fail(`pushing to the VM failed: ${(e as Error).message}`); }
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    this.lastHash = digest; this.lastPushedAt = new Date().toISOString(); this.lastError = null;
    try { this.missingKeys = await this.o.transport.missingDirs(Object.keys(repos)); } catch { this.missingKeys = []; }
    if (this.missingKeys.length) this.o.log?.("git_gate_keys_missing", { keys: this.missingKeys.slice(0, 20) });
    if (!this.applied) { this.reapply(true); await this.pending; }
    return { action: "pushed" };
  }
}

const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
/** The real transport: ssh and rsync over the daemon's own generated config. Every path is checked before it reaches a shell. */
export class SshGateTransport implements GateTransport {
  constructor(private readonly o: { ssh: (command: string) => Promise<{ stdout: string }>; rsync: (args: string[]) => Promise<unknown>; host: string; mountDir: string; dir: string }) {}
  private vm(p: string): string { if (!SAFE_PATH.test(p) || !SAFE_PATH.test(this.o.mountDir)) throw new Error(`refusing the path ${JSON.stringify(p).slice(0, 80)}: letters, digits and . _ / - only`); return `${this.o.mountDir}${p}`; }
  async mirror(stage: string): Promise<void> {
    const remote = this.vm(this.o.dir);
    await this.o.ssh(`mkdir -p '${remote}'`);
    await this.o.rsync(["--delete", "--chmod=D755,F755", `${stage.replace(/\/+$/, "")}/`, `${this.o.host}:${remote}/`]);
  }
  async missingDirs(paths: string[]): Promise<string[]> {
    if (!paths.length) return [];
    const quoted = paths.map((p) => `'${this.vm(p)}'`).join(" ");
    const { stdout } = await this.o.ssh(`for p in ${quoted}; do [ -d "$p" ] || echo "\${p#${this.o.mountDir}}"; done`);
    return stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  }
}
