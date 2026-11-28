// What Perch keeps on disk, read for the Web UI: its background shells (the registry plus each task's live output file), the MCP servers it is configured with, and the model a thread
// really ran on. Perch's own folder is ~/.perch (or PERCH_CLI_SETTINGS_DIR). Everything here is read-only except stopTask, which signals one process of one session.

import fs from "node:fs";
import path from "node:path";
import type { BackgroundItem, BackgroundOutput } from "../shared/protocol.js";

const MAX_READ = 256 * 1024;

export const perchDir = (env: NodeJS.ProcessEnv, home: string) => env.PERCH_CLI_SETTINGS_DIR?.trim() || path.join(home, ".perch");

export interface PerchTask {
  taskId: string;
  command: string;
  cwd?: string;
  status: string;
  pid?: number;
  startedAt?: string;
  completedAt?: string | null;
  exitCode?: number | null;
  outputPath?: string;
  threadId?: string;
  waitRequested?: boolean;
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/** The tasks of one Perch session (its ACP session id is the registry's threadId). A missing or unreadable registry is an empty list. */
export function perchTasks(dir: string, threadId: string | undefined): PerchTask[] {
  if (!threadId) return [];
  const raw = readJson(path.join(dir, "background-tasks.json")) as { tasks?: unknown } | null;
  const all = Array.isArray(raw?.tasks) ? raw!.tasks : raw?.tasks && typeof raw.tasks === "object" ? Object.values(raw.tasks as object) : [];
  return (all as PerchTask[]).filter((t) => t && typeof t.taskId === "string" && t.threadId === threadId);
}

/** Perch's status names onto the UI's. A shell a turn asked to wait for (wait_for_background_task) is shown as a monitor: it is Perch's counterpart of one. */
export function toItem(t: PerchTask, alive: (pid: number) => boolean = (pid) => fs.existsSync(`/proc/${pid}`)): BackgroundItem {
  const s = t.status;
  // Perch's registry says "running" until its own process notes the end; a pid that is gone means that note never came (a reboot, a kill), so the state is not known.
  const status: BackgroundItem["status"] =
    s === "running" ? (t.pid && !alive(t.pid) ? "unknown" : "running")
    : s === "done" ? (t.exitCode === 0 || t.exitCode == null ? "completed" : "failed")
    : s === "failed" ? "failed"
    : ["killed", "cancelled", "stopped"].includes(s) ? "stopped"
    : "unknown";
  let size = 0;
  try { if (t.outputPath) size = fs.statSync(t.outputPath).size; } catch { /* no output yet */ }
  return { taskId: t.taskId, kind: t.waitRequested && status === "running" ? "monitor" : "shell", description: t.command ?? "", status, sizeBytes: size, updatedAt: t.completedAt ?? t.startedAt ?? new Date(0).toISOString() };
}

export const perchItems = (dir: string, threadId: string | undefined): BackgroundItem[] => perchTasks(dir, threadId).map((t) => toItem(t));

/** Output of one task from `offset`, at most 256 KiB. The file must lie inside Perch's background-output folder: a registry entry can never make this read another file. */
export function perchOutput(dir: string, threadId: string | undefined, taskId: string, offset: number): BackgroundOutput {
  const t = perchTasks(dir, threadId).find((x) => x.taskId === taskId);
  if (!t) throw new Error(`no background task ${taskId} in this session`);
  const root = fs.realpathSync(path.join(dir, "background-output"));
  let file: string;
  try { file = fs.realpathSync(t.outputPath ?? ""); } catch { return { taskId, text: "", next: offset, eof: t.status !== "running" }; }
  if (!file.startsWith(root + path.sep)) throw new Error("the task's output file is outside Perch's background-output folder");
  const size = fs.statSync(file).size;
  const start = Math.max(0, Math.min(offset, size));
  const len = Math.min(MAX_READ, size - start);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return { taskId, text: buf.toString("utf8"), next: start + len, eof: t.status !== "running" && start + len >= size };
  } finally { fs.closeSync(fd); }
}

/** Stops a running task of this session: SIGTERM to its process group (Perch starts it as a group leader) or to the process. Refused for another session's task, for a task not running, and when the pid is not the task's any more (its cwd differs). */
export function stopPerchTask(dir: string, threadId: string | undefined, taskId: string, kill: (pid: number, sig: NodeJS.Signals) => void = process.kill): void {
  const t = perchTasks(dir, threadId).find((x) => x.taskId === taskId);
  if (!t) throw new Error(`no background task ${taskId} in this session`);
  if (t.status !== "running" || !t.pid) throw new Error("that task is not running");
  try { if (t.cwd && fs.readlinkSync(`/proc/${t.pid}/cwd`) !== t.cwd) throw new Error("the process with that pid is not the task any more"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error("the task's process has already ended"); throw e; }
  let pgid = t.pid;
  try { pgid = Number(fs.readFileSync(`/proc/${t.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[2]); } catch { /* signal the pid */ }
  try { kill(pgid === t.pid ? -t.pid : t.pid, "SIGTERM"); } catch { kill(t.pid, "SIGTERM"); }
}

/** Names of the MCP servers Perch loads for a folder: its global config and the folder's own .perch/mcp.json. They run on this computer, so no routing back is involved. */
export function perchMcpNames(dir: string, folder: string): { name: string; status: string }[] {
  const out: { name: string; status: string }[] = [];
  for (const [file, where] of [[path.join(dir, "mcp.json"), "global"], [path.join(folder, ".perch", "mcp.json"), "folder"]] as const) {
    const servers = (readJson(file) as { servers?: Record<string, unknown> } | null)?.servers;
    if (servers && typeof servers === "object") for (const name of Object.keys(servers)) out.push({ name, status: `configured (${where}, runs locally)` });
  }
  return out;
}

/** How full a Perch thread's context window is, from its thread file (Perch's own `contextPercentage`), or null when there is no thread file yet. */
export function threadContext(dir: string, sessionId: string | undefined): { percentage: number; tokens: number; limit: number } | null {
  if (!sessionId || !/^[A-Za-z0-9._-]{1,80}$/.test(sessionId)) return null;
  try {
    for (const u of fs.readdirSync(path.join(dir, "threads"))) {
      const d = readJson(path.join(dir, "threads", u, `${sessionId}.json`)) as { contextSnapshot?: { contextPercentage?: number; threadContextTokens?: number; contextLimitTokens?: number } } | null;
      const c = d?.contextSnapshot;
      if (!c) continue;
      const tokens = Number(c.threadContextTokens ?? 0), limit = Number(c.contextLimitTokens ?? 0);
      const percentage = Number.isFinite(c.contextPercentage) ? Number(c.contextPercentage) : limit > 0 ? Math.round((tokens / limit) * 100) : NaN;
      if (Number.isFinite(percentage)) return { percentage, tokens, limit };
    }
  } catch { /* no threads folder */ }
  return null;
}

/** The model a Perch session's thread last ran on, from its thread file, or null. */
export function threadModel(dir: string, sessionId: string): { id: string; label: string } | null {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(sessionId)) return null;
  try {
    for (const u of fs.readdirSync(path.join(dir, "threads"))) {
      const d = readJson(path.join(dir, "threads", u, `${sessionId}.json`)) as { contextSnapshot?: { modelId?: string; modelLabel?: string } } | null;
      if (d?.contextSnapshot?.modelId) return { id: d.contextSnapshot.modelId, label: d.contextSnapshot.modelLabel ?? d.contextSnapshot.modelId };
    }
  } catch { /* no threads folder */ }
  return null;
}
