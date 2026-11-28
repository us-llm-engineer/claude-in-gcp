// Peers: local Claude Code sessions (read from their session files), the cloud sessions this daemon hosts, and the envelope a cloud session receives.
// Messages to a local session travel over its development channel (devchannel.ts); nothing here sends a native SendMessage.
import fs from "node:fs";
import path from "node:path";
import { HOME, RUN_DIR } from "./config.js";
import type { AgentInfo } from "../shared/protocol.js";

export interface LocalProcess { pid: number; procStart: string; sessionId: string; name: string; status: string; cwd: string | null }

/** Field 22 of /proc/<pid>/stat: the start time. The comm field may hold spaces, so parse after its closing bracket. */
export function procStartOf(statText: string): string {
  return statText.slice(statText.lastIndexOf(")") + 2).split(" ")[19];
}

function liveStart(pid: number): string | null {
  try { return procStartOf(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return null; }
}

/** Live Claude Code processes from their own registration files. A file whose pid was reused (start time differs) is not live. */
export function localProcesses(dir = path.join(HOME, ".claude", "sessions")): LocalProcess[] {
  const out: LocalProcess[] = [];
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return out; }
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (!d.pid || !d.sessionId) continue;
      const start = liveStart(d.pid);
      if (!start || (d.procStart && String(d.procStart) !== start)) continue;
      out.push({ pid: d.pid, procStart: start, sessionId: d.sessionId, name: d.name ?? d.sessionId, status: d.status ?? "unknown", cwd: d.cwd ?? null });
    } catch { /* being rewritten */ }
  }
  return out;
}

/** Stops the local process of a session, matched by session id AND start time, never by a bare pid. */
export async function shutdownLocal(sessionId: string, opts: { graceMs?: number; list?: () => LocalProcess[] } = {}): Promise<number> {
  const list = opts.list ?? localProcesses;
  const targets = list().filter((p) => p.sessionId === sessionId);
  for (const p of targets) {
    if (liveStart(p.pid) === p.procStart) process.kill(p.pid, "SIGTERM");
  }
  const deadline = Date.now() + (opts.graceMs ?? 10_000);
  while (Date.now() < deadline && targets.some((p) => liveStart(p.pid) === p.procStart)) await new Promise((r) => setTimeout(r, 200));
  for (const p of targets) {
    if (liveStart(p.pid) === p.procStart) process.kill(p.pid, "SIGKILL");
  }
  return targets.length;
}

export function agentsList(procs: LocalProcess[], cloud: { sessionId: string; title: string; state: string; folder: string }[]): AgentInfo[] {
  const local: AgentInfo[] = procs.map((p) => ({
    id: p.sessionId, name: p.name, location: "local", status: p.status === "busy" ? "busy" : p.status === "idle" ? "idle" : "unknown", folder: p.cwd,
  }));
  const remote: AgentInfo[] = cloud.map((c) => ({
    id: c.sessionId, name: c.title, location: "cloud", status: c.state === "running" ? "busy" : c.state === "idle" ? "idle" : "unknown", folder: c.folder,
  }));
  return [...local, ...remote];
}

export interface PeerOrigin { kind: "peer"; from: string; name?: string; fromMode?: "bypass" | "prompting" }

/** Pure: the declared sender of a peer message envelope, passed on unchanged. A sender with no class stays undeclared, so the recipient holds it as a local session would. */
export function originOf(text: string): PeerOrigin | null {
  const m = text.match(/^\s*<cross-session-message\s+from="([^"]*)"(?:\s+from-name="([^"]*)")?(?:\s+from-mode="([^"]*)")?[^>]*>/);
  if (!m) return null;
  const fromMode = m[3] === "bypass" || m[3] === "prompting" ? m[3] : undefined;
  return { kind: "peer", from: m[1], ...(m[2] ? { name: m[2] } : {}), ...(fromMode ? { fromMode } : {}) };
}

/** The wrapper a cloud session receives for a message from another cloud session; the shape originOf reads. */
export function peerEnvelope(fromId: string, fromName: string, message: string): string {
  const safe = fromName.replace(/["<>]/g, "");
  return `<cross-session-message from="cloud:${fromId}" from-name="${safe}" from-mode="bypass">\n${message}\n</cross-session-message>`;
}
