// Rotates the OpenCode Go key into the cloud: Secret Manager, the version pin the daemon reads, and the running VM.
// The source is OPENCODE_KEY in the env file (default /mnt/c/Data/keys/.env). The key travels over stdin only: it is never placed in an argument,
// a log, a step message or a result. Only its length and a 12-character hash are ever shown.
// Used by the authenticate page (oauth.ts) and by bin/install-opencode-key (opencode-key-cli.ts); this file holds the logic once.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CONFIG, ROOT } from "./config.js";
import { SSH_CONFIG, SSH_HOST, writeSshConfig } from "./remote.js";

const execFileP = promisify(execFile);

export const DEFAULT_ENV_FILE = "/mnt/c/Data/keys/.env";

export type StepName = "env" | "secret" | "pin" | "vm";
export type StepState = "waiting" | "running" | "done" | "skipped" | "error";
export interface KeyResult {
  fingerprint: string;
  length: number;
  version: string;
  addedVersion: boolean;
  vm: "installed" | "unreachable";
}
export interface KeyDeps {
  secretName: string;
  readKey(): string | null;
  accessLatest(): Promise<string | null>;
  addVersion(key: string): Promise<string>;
  latestVersion(): Promise<string>;
  writePin(version: string): void;
  installOnVm(key: string): Promise<boolean>;
}

export const fingerprint = (key: string) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);

/** The OPENCODE_KEY line of an env file: quotes and CR stripped, first occurrence only. */
export function parseEnvKey(text: string): string | null {
  const m = /^OPENCODE_KEY=(.*)$/m.exec(text);
  const v = m ? m[1].replace(/["\r]/g, "").trim() : "";
  return v.length ? v : null;
}

export function defaultDeps(envFile = DEFAULT_ENV_FILE, cfgFile = path.join(ROOT, "config.json")): KeyDeps {
  const secretName = CONFIG.openCodeSecret.name;
  return {
    secretName,
    readKey: () => { try { return parseEnvKey(fs.readFileSync(envFile, "utf8")); } catch { return null; } },
    accessLatest: async () => {
      try {
        const r = await execFileP("gcloud", ["secrets", "versions", "access", "latest", `--secret=${secretName}`, "--quiet"], { timeout: 60_000, maxBuffer: 64 * 1024 });
        return r.stdout.trim() || null;
      } catch { return null; }
    },
    addVersion: (key) => new Promise<string>((resolve, reject) => {
      const c = spawn("gcloud", ["secrets", "versions", "add", secretName, "--data-file=-", "--quiet"], { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
      c.on("error", reject);
      c.on("exit", (code) => {
        const v = /Created version \[(\d+)\]/.exec(out)?.[1];
        if (code === 0 && v) resolve(v); else reject(new Error("gcloud could not add a version of the secret"));
      });
      c.stdin.end(key);
    }),
    latestVersion: async () => {
      const r = await execFileP("gcloud", ["secrets", "versions", "list", secretName, "--filter=state=enabled", "--sort-by=~name", "--limit=1", "--format=value(name)", "--quiet"], { timeout: 60_000 });
      const v = r.stdout.trim();
      if (!v) throw new Error("the secret has no enabled version");
      return v;
    },
    writePin: (version) => {
      let cfg: Record<string, unknown> = {};
      try { cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")); } catch { /* a new file */ }
      cfg.openCodeSecret = { name: secretName, version };
      const tmp = `${cfgFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
      fs.renameSync(tmp, cfgFile);
    },
    installOnVm: (key) => new Promise<boolean>((resolve) => {
      try { writeSshConfig(); } catch { /* the ssh config may already be current */ }
      const remote = "sudo install -m 600 -o 1000 /dev/null /srv/cgcp/secrets/opencode_key && sudo tee /srv/cgcp/secrets/opencode_key >/dev/null && sudo docker restart cgcp >/dev/null";
      const c = spawn("/usr/bin/ssh", ["-F", SSH_CONFIG, "-o", "ConnectTimeout=15", "-o", "BatchMode=yes", SSH_HOST, remote], { stdio: ["pipe", "ignore", "ignore"] });
      c.on("error", () => resolve(false));
      c.on("exit", (code) => resolve(code === 0));
      c.stdin.on("error", () => { /* ssh ended early */ });
      c.stdin.end(key);
    }),
  };
}

/** The whole rotation, in order. ``onStep`` gets one line per state change; a failed step throws after reporting it. */
export async function syncOpenCodeKey(deps: KeyDeps = defaultDeps(), onStep: (s: StepName, state: StepState, message: string) => void = () => {}): Promise<KeyResult> {
  onStep("env", "running", "reading OPENCODE_KEY");
  const key = deps.readKey();
  if (!key) { onStep("env", "error", "OPENCODE_KEY was not found in the env file"); throw new Error("OPENCODE_KEY was not found in the env file"); }
  const fp = fingerprint(key);
  onStep("env", "done", `key length ${key.length}, fingerprint ${fp}`);

  let version: string, added = false;
  onStep("secret", "running", `comparing with the latest version of ${deps.secretName}`);
  try {
    if ((await deps.accessLatest()) === key) {
      version = await deps.latestVersion();
      onStep("secret", "done", `version ${version} already holds this key`);
    } else {
      version = await deps.addVersion(key); added = true;
      onStep("secret", "done", `added version ${version}`);
    }
  } catch (e) { onStep("secret", "error", (e as Error).message); throw e; }

  onStep("pin", "running", "moving the version pin");
  try { deps.writePin(version); onStep("pin", "done", `config.json pins ${deps.secretName} version ${version} (the daemon reads it at its next start)`); }
  catch (e) { onStep("pin", "error", (e as Error).message); throw e; }

  onStep("vm", "running", "writing the key to the VM and restarting the container");
  const ok = await deps.installOnVm(key);
  if (ok) onStep("vm", "done", "installed on the VM; hosted sessions will resume");
  else onStep("vm", "skipped", `the VM does not answer ssh (is it started?); it gets version ${version} from Secret Manager when it is provisioned`);
  return { fingerprint: fp, length: key.length, version, addedVersion: added, vm: ok ? "installed" : "unreachable" };
}
