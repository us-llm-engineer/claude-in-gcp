// Delivery to a LOCAL Claude Code session through its development channel (claude-science-channel), never as a native SendMessage.
// The receiver is found from the files Claude Code and the bridge keep: the session list (pid, command line) and the receiver files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CHANNEL_SERVER = "claude-science-channel";

export interface ChannelEnv { configDir: string; runtimeDir: string; cmdline: (pid: number) => string[] | null }

export function defaultChannelEnv(env: NodeJS.ProcessEnv = process.env): ChannelEnv {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return {
    configDir: env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    runtimeDir: env.CS_CHANNEL_RUNTIME_DIR || path.join("/tmp", `codex-opencode-bridge-${uid}`),
    cmdline: (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); } catch { return null; } },
  };
}

const readJson = (f: string): Record<string, unknown> | null => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>; } catch { return null; } };

/** Where to push for a session right now; every refusal says why. */
export function resolveReceiver(sessionId: string, env: ChannelEnv = defaultChannelEnv()): { url: string; token: string } | { problem: string } {
  let names: string[];
  try { names = fs.readdirSync(path.join(env.configDir, "sessions")); } catch { return { problem: "the Claude Code session list cannot be read" }; }
  const live = names.filter((n) => n.endsWith(".json")).map((n) => readJson(path.join(env.configDir, "sessions", n)))
    .filter((e): e is Record<string, unknown> => e?.sessionId === sessionId && typeof e.pid === "number" && env.cmdline(e.pid as number) !== null)
    .sort((a, b) => Number(b.startedAt ?? 0) - Number(a.startedAt ?? 0));
  const pid = live[0]?.pid as number | undefined;
  if (pid === undefined) return { problem: "that Claude Code session is not running" };
  if (!(env.cmdline(pid) ?? []).some((a) => a.split(/[\s,=]+/).includes(`server:${CHANNEL_SERVER}`))) return { problem: `that session was not started with --dangerously-load-development-channels server:${CHANNEL_SERVER}` };
  let files: string[];
  try { files = fs.readdirSync(env.runtimeDir); } catch { return { problem: "no channel receiver has registered yet" }; }
  const best = files.filter((n) => n.startsWith(`claude-channel-${pid}-`) && n.endsWith(".json")).map((n) => readJson(path.join(env.runtimeDir, n)))
    .filter((e): e is Record<string, unknown> => e?.server === CHANNEL_SERVER && e.claudePid === pid && env.cmdline(e.bridgePid as number) !== null)
    .sort((a, b) => Number(b.bridgePid) - Number(a.bridgePid))[0];
  if (!best || typeof best.serverUrl !== "string" || typeof best.token !== "string") return { problem: `no ${CHANNEL_SERVER} receiver is running in that session` };
  return { url: best.serverUrl, token: best.token };
}

/** Pushes one peer message into the session's channel. */
export async function pushToSession(sessionId: string, from: string, text: string, env: ChannelEnv = defaultChannelEnv(), fetchImpl: typeof fetch = fetch): Promise<{ delivered: boolean; detail?: string }> {
  const t = resolveReceiver(sessionId, env);
  if ("problem" in t) return { delivered: false, detail: t.problem };
  try {
    const res = await fetchImpl(new URL("/claude/channel", t.url), {
      method: "POST", headers: { "content-type": "application/json", "x-bridge-token": t.token },
      body: JSON.stringify({ content: `Message from ${from}:\n${text}`, meta: { from, kind: "peer-message" } }), signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? { delivered: true } : { delivered: false, detail: `the channel refused the message (HTTP ${res.status})` };
  } catch { return { delivered: false, detail: "the channel receiver could not be reached" }; }
}
