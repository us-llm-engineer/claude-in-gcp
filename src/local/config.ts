// Local daemon settings. Overridable through config.json next to package.json; secrets are never stored here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const HOME = os.homedir();
export const RUN_DIR = path.join(ROOT, "run");

export interface Config {
  port: number;
  vmName: string;
  zone: string;
  project: string | null;
  defaultCompute: string;
  disk: { name: string; sizeGb: number; mountDir: string };
  /** On the VM, loopback. Reached through the SSH link. */
  agentdPort: number;
  gatewayPort: number;
  /** The existing forwarder (claude-science-mcp) on this computer. */
  forwarderPort: number;
  forwardTokenFile: string;
  /** MCP servers hidden from cloud sessions, by name. */
  blockedServers: string[];
  /** Secret Manager secret holding the OpenCode Go key, at a pinned version (rotate by adding a version and bumping this). */
  openCodeSecret: { name: string; version: string };
  /** Folder -> the absolute paths that really sync for it. For a session started in a very large parent folder; the folder itself is only created on the VM. */
  syncScopes: Record<string, string[]>;
}

const DEFAULTS: Config = {
  port: 18020,
  vmName: "claude-in-gcp-1",
  zone: "us-central1-a",
  project: null,
  defaultCompute: "ec2-medium",
  disk: { name: "claude-in-gcp-disk", sizeGb: 100, mountDir: "/mnt/cgcp" },
  agentdPort: 18021,
  gatewayPort: 18030,
  forwarderPort: 8098,
  forwardTokenFile: path.join(HOME, ".claude/mcp-servers/claude-science-mcp/.forward-token"),
  blockedServers: ["claude-in-gcp", "claude-science-mcp", "claude-science-channel", "overleaf-editor", "messaging-nlm", "messaging-gemini", "messaging-science"],
  syncScopes: {},
  openCodeSecret: { name: "cgcp-opencode-key", version: "1" },
};

export function loadConfig(file = path.join(ROOT, "config.json")): Config {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...DEFAULTS, ...j, disk: { ...DEFAULTS.disk, ...(j.disk ?? {}) } };
  } catch {
    return DEFAULTS;
  }
}

export const CONFIG = loadConfig();

/** The shared secret between this daemon and agentd. Created on first use, mode 0600, never logged. */
export function controlToken(file = path.join(RUN_DIR, "control-token")): string {
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t) return t;
  } catch {
    /* first run */
  }
  const t = cryptoHex();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, t + "\n", { mode: 0o600 });
  return t;
}

function cryptoHex(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}
