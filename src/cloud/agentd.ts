// agentd: runs on the VM, inside the container. One long-lived Agent SDK runner per hosted session, controlled over loopback HTTP,
// which the local daemon reaches through the SSH link. It resumes the real session from the mirrored ~/.claude/projects tree, so the
// session id, transcript and paths are the ones the session had on the local computer. There is no wait time and no forced stop.
import { retryConnect } from "./retry.js";
import { makeDebugLog } from "../shared/debuglog.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { nextAlert } from "../shared/alerts.js";
import { normalizeMessage } from "../shared/normalize.js";
import type { SessionAlert, BackgroundItem, BackgroundKind, BackgroundOutput, ClaudeModel, SessionState, TranscriptEvent } from "../shared/protocol.js";

// On the persistent disk, so it survives the VM stopping.
const dlog = makeDebugLog(path.join(os.homedir(), ".cgcp", "logs", "agentd.jsonl"));
const PORT = Number(process.env.CGCP_AGENTD_PORT ?? 18021);
import { gatewayUnread, makeReadGateHook } from "./readgate.js";
import { jailEnabled } from "./jail.js";
import { spawnViaLauncher } from "./launcher-client.js";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
const GATEWAY_PORT = Number(process.env.CGCP_GATEWAY_PORT ?? 18030);
const PROXY_PORT = Number(process.env.CGCP_PROXY_PORT ?? 18099);
const TOKEN = fs.readFileSync(process.env.CGCP_TOKEN_FILE ?? "/run/secrets/control_token", "utf8").trim();
const STATE_FILE = path.join(os.homedir(), ".cgcp", "agentd-sessions.json");
const MAX_EVENTS = 20_000;
const MAX_READ = 256 * 1024;
const HISTORY_BYTES = 32 * 1024 * 1024;

const slug = (folder: string) => folder.replace(/\/$/, "").replace(/[^A-Za-z0-9]/g, "-");
const now = () => new Date().toISOString();

/** Model names a session may use. The container's proxy decides the upstream from the name. */
const MODEL_IDS: Record<ClaudeModel, string> = { haiku: "haiku", sonnet: "sonnet", opus: "opus", "opencode-go": "opencode-go" };

interface Task {
  taskId: string;
  kind: BackgroundKind;
  description: string;
  status: BackgroundItem["status"];
  outputFile: string | null;
}

/** A queue the SDK reads as its prompt stream: it stays open for the life of the session. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  push(m: SDKUserMessage) { this.items.push(m); this.wake?.(); }
  close() { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

type Sink = (ev: object) => void;
const sinks = new Set<Sink>();
const emit = (ev: object) => { for (const s of sinks) s(ev); };

export function kindOf(taskType: string | undefined, description = ""): BackgroundKind {
  const t = `${taskType ?? ""} ${description}`.toLowerCase();
  if (/monitor/.test(t)) return "monitor";
  if (/bash|shell/.test(t)) return "shell";
  if (/agent/.test(t)) return "agent";
  return "unknown";
}

class Runner {
  state: SessionState = "starting";
  /** True once query() was started with the read gate hook (Sheet 7, fail-closed): the daemon refuses to delegate to a session that does not report it. */
  readGate = false;
  error: string | undefined;
  alert: SessionAlert | undefined;
  events: TranscriptEvent[] = [];
  tasks = new Map<string, Task>();
  lastActivity: string | null = null;
  private seq = 0;
  /** Events are numbered per load of the history, so a reader must know when the numbering restarted. */
  epoch = randomUUID();
  private input = new InputQueue();
  private q: Query | null = null;

  constructor(readonly id: string, readonly cwd: string, public model: ClaudeModel) {}

  private nextSeq = () => ++this.seq;
  private get tasksDir() {
    const uid = process.getuid?.() ?? 1000;
    return path.join(os.tmpdir(), `claude-${uid}`, slug(this.cwd), this.id, "tasks");
  }

  private push(evs: TranscriptEvent[]) {
    if (!evs.length) return;
    this.events.push(...evs);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.lastActivity = evs[evs.length - 1].ts;
    emit({ type: "transcript", sessionId: this.id, events: evs, epoch: this.epoch });
  }

  private setState(s: SessionState, error?: string) {
    if (s !== this.state || error) dlog.write("state", { session: this.id.slice(0, 8), from: this.state, to: s, error });
    this.state = s;
    this.error = error;
    emit({ type: "session", session: this.summary() });
  }

  summary() {
    return { sessionId: this.id, cwd: this.cwd, model: this.model, state: this.state, error: this.error, alert: this.alert, lastActivity: this.lastActivity, readGate: this.readGate };
  }

  /** The earlier conversation, from the real transcript, so the UI shows the session as it was before it moved. */
  private loadHistory() {
    const file = path.join(os.homedir(), ".claude", "projects", slug(this.cwd), `${this.id}.jsonl`);
    if (!fs.existsSync(file)) throw new Error(`no transcript for session ${this.id} under ${slug(this.cwd)}`);
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - HISTORY_BYTES);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    let lines = buf.toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1); // the first line is cut
    const out: TranscriptEvent[] = [];
    let alert: SessionAlert | undefined;
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const o = JSON.parse(l);
        alert = nextAlert(alert, o, typeof o.timestamp === "string" ? o.timestamp : now());
        out.push(...normalizeMessage(o, this.nextSeq, typeof o.timestamp === "string" ? o.timestamp : now()));
      } catch { /* a torn line */ }
    }
    this.events = out.slice(-MAX_EVENTS);
    this.epoch = randomUUID();
    this.lastActivity = this.events.at(-1)?.ts ?? null;
    // Only a recent stop still matters: the shortest usage window is five hours. A retry ended when the process that made it did.
    this.alert = alert && !alert.retrying && Date.now() - Date.parse(alert.at) < 5 * 3600_000 ? alert : undefined;
  }

  private async mcpServers() {
    const r = await retryConnect(() => fetch(`http://127.0.0.1:${GATEWAY_PORT}/servers`, { headers: { "x-cgcp-token": TOKEN } }), { onRetry: (attempt) => { if (attempt === 1 || attempt % 20 === 0) dlog.write("gateway_wait", { session: this.id.slice(0, 8), attempt }); } });
    if (!r.ok) throw new Error(`the MCP gateway refused the server list (HTTP ${r.status})`);
    const names = (await r.json()) as string[];
    dlog.write("mcp_servers", { session: this.id.slice(0, 8), count: names.length });
    return Object.fromEntries(names.map((n) => [n, {
      type: "http" as const,
      url: `http://127.0.0.1:${GATEWAY_PORT}/mcp/${this.id}/${encodeURIComponent(n)}`,
      headers: { "x-cgcp-token": TOKEN },
    }]));
  }

  private readonly mcpCalls = new Map<string, { tool: string; at: number }>();

  async start() {
    dlog.write("runner_start", { session: this.id.slice(0, 8), model: this.model, cwd: this.cwd });
    this.loadHistory();
    const mcpServers = await this.mcpServers();
    this.q = query({
      prompt: this.input,
      options: {
        cwd: this.cwd,
        resume: this.id,
        model: MODEL_IDS[this.model],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        settingSources: ["user", "project", "local"],
        mcpServers,
        // The read gate (Sheet 7, rs-cloud-hook-installer): the same rule as hooks/read-gate.mjs, as a programmatic PreToolUse hook. The unread list comes from the local daemon through the gateway.
        hooks: { PreToolUse: [{ hooks: [makeReadGateHook(gatewayUnread(GATEWAY_PORT, TOKEN))] }] },
        // Peers are reached through the claude-in-gcp MCP tools, which the local shadow carries as native messages.
        disallowedTools: ["ListAgents", "SendMessage"],
        pathToClaudeCodeExecutable: process.env.CLAUDE_BIN,
        // The per-session jail (plan: delegation passes, option A; off unless CGCP_JAIL=1): the session's claude process is a container the VM host starts for THIS session only (cloud/launcher.py), reached over a socket.
        ...(jailEnabled() ? { spawnClaudeCodeProcess: (o: SpawnOptions) => spawnViaLauncher({ sessionId: this.id, token: TOKEN, onStderr: (d) => console.error(`[${this.id.slice(0, 8)}] ${d.trimEnd()}`) }, o) } : {}),
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${PROXY_PORT}`,
          ANTHROPIC_API_KEY: "cgcp-local-proxy", // the proxy replaces this; no credential is on the VM
        },
        stderr: (d) => console.error(`[${this.id.slice(0, 8)}] ${d.trimEnd()}`),
      },
    });
    this.readGate = true;
    this.setState("idle");
    void this.consume();
  }

  /** A failed MCP server (the SSH link or the local daemon restarted) is reconnected without anyone having to notice. */
  async healMcp() {
    if (!this.q || this.state === "stopped" || this.state === "error") return;
    const status = await this.q.mcpServerStatus().catch((e) => { dlog.write("mcp_status_failed", { session: this.id.slice(0, 8), error: String(e?.message ?? e) }); return []; });
    for (const s of status as any[]) {
      if (s.status !== "failed") continue;
      dlog.write("mcp_server_failed", { session: this.id.slice(0, 8), server: s.name, error: s.error });
      await (this.q as any).reconnectMcpServer(s.name).then(
        () => dlog.write("mcp_reconnected", { session: this.id.slice(0, 8), server: s.name }),
        (e: any) => dlog.write("mcp_reconnect_failed", { session: this.id.slice(0, 8), server: s.name, error: String(e?.message ?? e) }),
      );
    }
  }

  private async consume() {
    try {
      for await (const m of this.q as AsyncIterable<any>) this.onMessage(m);
      if (this.state !== "error") this.setState("stopped");
    } catch (e) {
      this.setState("error", String((e as Error).message ?? e));
    }
  }

  /** Names and outcomes of MCP tool calls only; never their arguments or results. */
  private logMcp(m: any) {
    const content = m.message?.content;
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (m.type === "assistant" && c.type === "tool_use" && String(c.name).startsWith("mcp__")) {
        this.mcpCalls.set(c.id, { tool: c.name, at: Date.now() });
        dlog.write("mcp_call", { session: this.id.slice(0, 8), tool: c.name, trace: c.id });
      } else if (m.type === "user" && c.type === "tool_result" && this.mcpCalls.has(c.tool_use_id)) {
        const call = this.mcpCalls.get(c.tool_use_id)!;
        this.mcpCalls.delete(c.tool_use_id);
        dlog.write("mcp_result", { session: this.id.slice(0, 8), tool: call.tool, trace: c.tool_use_id, ms: Date.now() - call.at, ok: !c.is_error });
      }
    }
  }

  /** The session's health after this message. A result or a limit event has no transcript line of its own, so it gets one here. */
  private applyAlert(m: any) {
    const next = nextAlert(this.alert, m, now());
    if (next === this.alert) return;
    if (next) dlog.write("session_alert", { session: this.id.slice(0, 8), kind: next.kind, message: next.message });
    else dlog.write("session_alert_cleared", { session: this.id.slice(0, 8), kind: this.alert?.kind });
    this.alert = next;
    if (next && (m.type === "result" || m.type === "rate_limit_event")) {
      this.push([{ seq: this.nextSeq(), ts: next.at, role: "system", text: next.message, isError: true, errorKind: next.kind }]);
    }
    emit({ type: "session", session: this.summary() });
  }

  private onMessage(m: any) {
    this.logMcp(m);
    this.applyAlert(m);
    if (m.type === "result") { this.setState("idle"); return; }
    if (m.type === "system" && m.subtype === "background_tasks_changed") { this.syncTasks(m.tasks ?? []); return; }
    if (m.type === "system" && m.subtype === "task_started") {
      this.tasks.set(m.task_id, { taskId: m.task_id, kind: kindOf(m.task_type ?? m.subagent_type, m.description), description: m.description ?? "", status: "running", outputFile: null });
      this.emitTasks();
      return;
    }
    if (m.type === "system" && m.subtype === "task_notification") {
      const t = this.tasks.get(m.task_id);
      if (t) { t.status = m.status; t.outputFile = m.output_file ?? t.outputFile; this.emitTasks(); }
      return;
    }
    if (m.type === "system" && /^(task_progress|task_updated|thinking_tokens|init|status|session_title_changed|informational)$/.test(m.subtype ?? "")) return;
    // A held peer message waits for a person; the session itself is free, so it must not look busy.
    if (m.type === "system" && m.subtype === "peer_message_hold") {
      this.push([{ seq: this.nextSeq(), ts: now(), role: "system", text: "A peer message was held: its sender's permission class was not accepted." }]);
      this.setState("idle");
      return;
    }
    this.push(normalizeMessage(m, this.nextSeq, now()));
  }

  private syncTasks(live: any[]) {
    const ids = new Set(live.map((t) => t.task_id));
    for (const t of live) {
      const old = this.tasks.get(t.task_id);
      this.tasks.set(t.task_id, { taskId: t.task_id, kind: kindOf(t.task_type ?? t.subagent_type, t.description), description: t.description ?? old?.description ?? "", status: "running", outputFile: old?.outputFile ?? null });
    }
    for (const t of this.tasks.values()) if (t.status === "running" && !ids.has(t.taskId)) t.status = "completed";
    this.emitTasks();
  }

  private emitTasks() { emit({ type: "background", sessionId: this.id, items: this.background() }); }

  private fileOf(t: Task) { return t.outputFile ?? path.join(this.tasksDir, `${t.taskId}.output`); }

  background(): BackgroundItem[] {
    // The task output files are the record; a file with no SDK event (a task from before the move) is still listed.
    let files: string[] = [];
    try { files = fs.readdirSync(this.tasksDir).filter((f) => f.endsWith(".output")); } catch { /* none yet */ }
    for (const f of files) {
      const taskId = f.slice(0, -".output".length);
      if (!this.tasks.has(taskId)) this.tasks.set(taskId, { taskId, kind: "unknown", description: taskId, status: "unknown", outputFile: null });
    }
    return [...this.tasks.values()].map((t) => {
      let sizeBytes = 0, updatedAt = now();
      try { const s = fs.statSync(this.fileOf(t)); sizeBytes = s.size; updatedAt = s.mtime.toISOString(); } catch { /* not written yet */ }
      return { taskId: t.taskId, kind: t.kind, description: t.description, status: t.status, sizeBytes, updatedAt };
    });
  }

  readBackground(taskId: string, offset: number): BackgroundOutput {
    this.background();
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`no background task ${taskId}`);
    let size = 0;
    try { size = fs.statSync(this.fileOf(t)).size; } catch { return { taskId, text: "", next: 0, eof: true }; }
    const from = Math.min(Math.max(0, offset), size);
    const len = Math.min(size - from, MAX_READ);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(this.fileOf(t), "r");
    fs.readSync(fd, buf, 0, len, from);
    fs.closeSync(fd);
    return { taskId, text: buf.toString("utf8"), next: from + len, eof: from + len >= size };
  }

  prompt(text: string, recordAs: "user" | "system" = "user", origin?: SDKUserMessage["origin"]) {
    if (this.state === "stopped" || this.state === "error") throw new Error(`session is ${this.state}`);
    this.input.push({ type: "user", session_id: this.id, parent_tool_use_id: null, message: { role: "user", content: text }, ...(origin ? { origin } : {}) });
    this.push([{ seq: this.nextSeq(), ts: now(), role: recordAs, text }]);
    this.setState("running");
  }

  async interrupt() { await this.q?.interrupt(); }
  async setModel(model: ClaudeModel) { await this.q?.setModel(MODEL_IDS[model]); this.model = model; this.setState(this.state); }
  async stopTask(taskId: string) { await this.q?.stopTask(taskId); }
  /** How full the context window is, from the last response's usage (no token-count calls). */
  async contextUsage() {
    if (!this.q || this.state === "stopped" || this.state === "error") throw new Error(`session is ${this.state}`);
    const u = await this.q.getContextUsage({ detail: "summary" });
    return { percentage: u.percentage, totalTokens: u.totalTokens, maxTokens: u.maxTokens, model: u.model };
  }
  async mcpStatus() { const s = (await this.q?.mcpServerStatus()) ?? []; return s.map((x: any) => ({ name: x.name, status: x.status })); }
  close() { this.input.close(); this.q?.close(); this.state = "stopped"; }
}

const runners = new Map<string, Runner>();

function persist() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const rows = [...runners.values()].map((r) => ({ id: r.id, cwd: r.cwd, model: r.model }));
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(rows), { mode: 0o600 });
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

async function startRunner(id: string, cwd: string, model: ClaudeModel) {
  const old = runners.get(id);
  if (old && old.state !== "stopped" && old.state !== "error") return old;
  const r = new Runner(id, cwd, model);
  runners.set(id, r);
  try { await r.start(); }
  catch (e) { r.state = "error"; r.error = String((e as Error).message ?? e); dlog.write("runner_start_failed", { session: id.slice(0, 8), error: r.error }); }
  persist();
  return r;
}

const send = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  if (req.headers["x-cgcp-token"] !== TOKEN) return send(res, 403, { error: "forbidden" });
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const p = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  if (m === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, sessions: runners.size });
  if (m === "GET" && url.pathname === "/debug") return send(res, 200, { lines: dlog.tail(Number(url.searchParams.get("lines") ?? 200)) });
  if (m === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const sink: Sink = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    sinks.add(sink);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => { sinks.delete(sink); clearInterval(ping); });
    return;
  }
  if (p[0] !== "sessions") return send(res, 404, { error: "not found" });
  if (m === "GET" && p.length === 1) return send(res, 200, [...runners.values()].map((r) => r.summary()));
  if (m === "POST" && p.length === 1) {
    const b = await readBody(req);
    const r = await startRunner(String(b.sessionId), String(b.cwd), b.model as ClaudeModel);
    return send(res, r.state === "error" ? 500 : 200, r.state === "error" ? { error: r.error } : r.summary());
  }
  const r = runners.get(p[1]);
  if (!r) return send(res, 404, { error: "session is not hosted" });
  const op = p[2];
  if (m === "DELETE" && p.length === 2) { r.close(); runners.delete(r.id); persist(); return send(res, 200, { ok: true }); }
  if (m === "GET" && op === "transcript") {
    const since = Number(url.searchParams.get("since") ?? 0);
    const before = url.searchParams.get("before");
    const limit = Number(url.searchParams.get("limit") ?? 0);
    const matching = before === null ? r.events.filter((e) => e.seq > since) : r.events.filter((e) => e.seq < Number(before));
    const events = limit > 0 ? matching.slice(-limit) : matching;
    const oldest = r.events[0]?.seq;
    return send(res, 200, { events, next: r.events.at(-1)?.seq ?? since, epoch: r.epoch, hasOlder: events[0] !== undefined && oldest !== undefined && events[0].seq > oldest });
  }
  if (m === "POST" && op === "prompt") { const b = await readBody(req); r.prompt(String(b.text), b.recordAs === "system" ? "system" : "user", b.origin); return send(res, 200, { ok: true }); }
  if (m === "POST" && op === "interrupt") { await r.interrupt(); return send(res, 200, { ok: true }); }
  if (m === "POST" && op === "model") {
    const b = await readBody(req);
    // Moving between OpenCode Go and a Claude model changes the backend, and a live conversation keeps the backend it started on (a /compact after
    // the switch still hit OpenCode's limit). So that switch restarts the runner on the same session id; a Claude-to-Claude switch stays live.
    if ((r.model === "opencode-go") !== (b.model === "opencode-go")) {
      const { id, cwd } = r; r.close(); runners.delete(id);
      const fresh = await startRunner(id, cwd, b.model);
      return send(res, 200, fresh.summary());
    }
    await r.setModel(b.model); persist(); return send(res, 200, r.summary());
  }
  if (m === "GET" && op === "context") return send(res, 200, await r.contextUsage());
  if (m === "GET" && op === "mcp") return send(res, 200, await r.mcpStatus());
  if (op === "background") {
    if (m === "GET" && p.length === 3) return send(res, 200, r.background());
    if (m === "GET" && p.length === 4) return send(res, 200, r.readBackground(p[3], Number(url.searchParams.get("offset") ?? 0)));
    if (m === "POST" && p[4] === "stop") { await r.stopTask(p[3]); return send(res, 200, { ok: true }); }
  }
  return send(res, 404, { error: "not found" });
}

export function main() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { if (!res.headersSent) send(res, 500, { error: String(e.message ?? e) }); else res.end(); });
  });
  server.listen(PORT, "127.0.0.1", () => console.error(`agentd on 127.0.0.1:${PORT}`));
  setInterval(() => { for (const r of runners.values()) void r.healMcp(); }, 60_000);
  // After a restart or a resize, sessions that were hosted come back by themselves.
  dlog.write("agentd_start", { pid: process.pid });
  try {
    for (const s of JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))) void startRunner(s.id, s.cwd, s.model);
  } catch { /* nothing hosted yet */ }
}

main();
