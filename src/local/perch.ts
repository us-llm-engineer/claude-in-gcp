// Perch sessions. A watched session on a Perch model string (perch-deepseek-flash) does NOT run on the Claude binary: each prompt is one `perch acp` process on this computer (Perch's
// Agent Client Protocol server, JSON-RPC over stdio). The turn is streamed: message text, tool calls and tool output reach the transcript, and the Web UI, while Perch works, not when
// it finishes. The ACP session id is kept on the row (`thread`) and loaded again for the next turn, so the conversation continues; Perch files its background shells under that id.
// The daemon keeps the transcript (one JSONL file per session), serialises the turns of a session, and refuses folders Perch must never read (keys, Claude state, the payments app's run/
// secrets, the workflow database). Perch resolves its own login; nothing here reads or stores a credential. With an account group (perch-accounts.ts) each turn runs
// on one account's login folder (PERCH_CLI_AUTH_DIR) and moves to the next account when Perch reports a usage limit.

import { execFile, spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import readline from "node:readline";
import type { SessionState, TranscriptEvent, TranscriptPage, WatchedSession } from "../shared/protocol.js";
import { perchDir, threadModel } from "./perch-state.js";
import { authHit, classifyLimit, KIND_TEXT, stallHit, type AccountPool, type LimitHit, type PerchAccount } from "./perch-accounts.js";

const SECRET_DIRS = new Set([".ssh", ".claude", ".perch", ".perch-accounts", ".gnupg", ".aws"]);
const MAX_TEXT = 20_000;
const FLUSH_AT = 2_000;
const CANCEL_GRACE_MS = 3_000;
/** Perch's own /compact exists only in its interactive terminal: over ACP (and in `perch run`) the text reaches the model as a prompt (checked on perch 2.4.126).
 *  So the host compacts: it asks the idle session for this summary, closes the Perch thread, and opens the next prompt in a new session with the summary. */
export const COMPACT_PROMPT = "[Context compaction, from the session host] Your conversation is about to be replaced by a summary, to free the context window. Write that summary now, as your whole answer: the task and who asked for it; the rules and decisions you were given; the files and paths you read or wrote (output folder, checkpoint.md, report.md); what is done, with verdicts and counts; what is in progress; what is next; open questions. Do not start new work and do not call tools.";
const MAX_STDERR = 64 * 1024;
const MAX_EVENTS = 20_000;

/** Raised for input Perch must not run on (a refused folder, an empty prompt); the daemon answers it with a 400. */
export class PerchRefused extends Error {}

export interface FolderPolicy {
  home: string;
  exists?: (p: string) => boolean;
  /** Folders that hold a workflow database (never read or written by a Perch turn). A folder at or above one is refused. */
  workflow?: string[];
}

/** Why Perch may not work in `folder`, or null. Only strictly below the home folder; never keys or Claude/Perch state; never a folder that holds (or is) a `run/` secrets folder of the payments app or a workflow database. */
export function refuseFolder(folder: string, policy: FolderPolicy): string | null {
  const exists = policy.exists ?? ((p: string) => fs.existsSync(p));
  const f = path.resolve(folder);
  const home = path.resolve(policy.home);
  if (f !== home && !f.startsWith(home + path.sep)) return `Perch runs only below ${home}`;
  if (f === home) return "Perch does not run in the home folder itself; pick a project folder";
  const segments = f.slice(home.length + 1).split(path.sep);
  const secret = segments.find((s) => SECRET_DIRS.has(s));
  if (secret) return `Perch never runs in or under ${secret} (keys and agent state)`;
  if (f.includes(`${path.sep}.config${path.sep}gcloud`)) return "Perch never runs in the gcloud credentials folder";
  if (segments.includes("run")) return "Perch never runs inside a run/ folder (secrets)";
  if (segments.includes("workflow-ui")) return "Perch never runs in a workflow database folder";
  for (const wf of policy.workflow ?? []) {
    const w = path.resolve(wf);
    if (f === w || w.startsWith(f + path.sep)) return "Perch never runs at or above a workflow database folder";
  }
  if (path.basename(f) === "payments-app" && exists(path.join(f, "run"))) return "Perch never runs in the payments app folder: its run/ holds secrets";
  if (exists(path.join(f, "payments-app", "run"))) return "Perch never runs above the payments app folder: its run/ holds secrets";
  if (exists(path.join(f, "run"))) return "Perch never runs in a folder that has a run/ folder (secrets)";
  return null;
}

export const redact = (text: string) => text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<account>");

/** The binary to run: PERCH_BIN, else ~/.local/bin/perch (see bin/install-perch), else `perch` on PATH. A script file is run by the daemon's own node, so a service without nvm on its PATH still starts it. */
export function perchCommand(env: NodeJS.ProcessEnv, home: string, exists: (p: string) => boolean = fs.existsSync): { cmd: string; prefix: string[] } {
  const bin = env.PERCH_BIN ?? (exists(path.join(home, ".local/bin/perch")) ? path.join(home, ".local/bin/perch") : "perch");
  if (bin === "perch" || !exists(bin)) return { cmd: bin, prefix: [] };
  let real = bin;
  try { real = fs.realpathSync(bin); } catch { /* keep the given path */ }
  return /\.(mjs|js|cjs)$/.test(real) || startsWithNodeShebang(real) ? { cmd: process.execPath, prefix: [real] } : { cmd: real, prefix: [] };
}

function startsWithNodeShebang(file: string): boolean {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString("utf8").startsWith("#!") && buf.subarray(0, n).toString("utf8").split("\n")[0]!.includes("node");
  } catch { return false; }
}

export interface PerchStore {
  get(id: string): WatchedSession | undefined;
  patch(id: string, p: Partial<WatchedSession>): void;
}

/** What a turn that was asked for by a peer produced: the assistant text of the turn, or why it failed. Sent only when the prompt named a `replyTo`. */
export interface TurnResult { replyTo: string; text: string; error?: string }

export interface PerchHooks {
  onEvents(id: string, events: TranscriptEvent[]): void;
  onSession(id: string): void;
  onTurnDone?(id: string, result: TurnResult): void;
}

export interface PerchDeps {
  dir: string;
  home: string;
  store: PerchStore;
  hooks: PerchHooks;
  workflow?: string[];
  exists?: (p: string) => boolean;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
  timeoutMs?: number;
  /** Silence (no update from Perch, no tool running) after which a turn counts as stuck on a usage limit. Default 240 s. */
  stallMs?: number;
  /** The accounts to fail over between; without it every turn uses Perch's default login. */
  accounts?: AccountPool;
  /** How long a turn may take to stop after session/cancel before the process is killed. */
  cancelGraceMs?: number;
  now?: () => Date;
  /** Runs Perch's own /compact on a thread and returns the helper's one result line (tests replace it; default: bin/perch-compact.py). */
  compactRunner?: (a: { bin: string; authDir: string | null; cwd: string; thread: string }) => Promise<string>;
}

/** JSON-RPC 2.0 over a child's stdio, one JSON object per line (the Agent Client Protocol's transport). */
export class Rpc {
  private id = 0;
  private pending = new Map<number, { ok: (v: any) => void; err: (e: Error) => void }>();
  onNotification: (method: string, params: any) => void = () => undefined;
  onRequest: (method: string, params: any) => Promise<unknown> = async (m) => { throw new Error(`unsupported request ${m}`); };

  constructor(child: ChildProcess) {
    readline.createInterface({ input: child.stdout! }).on("line", (line) => this.line(line, child.stdin!));
    child.on("close", () => { for (const p of this.pending.values()) p.err(new Error("perch exited before it answered")); this.pending.clear(); });
  }

  private write(stdin: Writable, msg: object) { try { stdin.write(JSON.stringify(msg) + "\n"); } catch { /* the process is gone */ } }
  private line(line: string, stdin: Writable) {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && m.method === undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      return m.error ? p.err(new Error(String(m.error.message ?? JSON.stringify(m.error)))) : p.ok(m.result);
    }
    if (m.method && m.id !== undefined) {
      void this.onRequest(m.method, m.params).then((result) => this.write(stdin, { jsonrpc: "2.0", id: m.id, result }), (e) => this.write(stdin, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: String(e?.message ?? e) } }));
      return;
    }
    if (m.method) this.onNotification(m.method, m.params);
  }

  request(child: ChildProcess, method: string, params: object): Promise<any> {
    const id = ++this.id;
    return new Promise((ok, err) => { this.pending.set(id, { ok, err }); this.write(child.stdin!, { jsonrpc: "2.0", id, method, params }); });
  }

  notify(child: ChildProcess, method: string, params: object) { this.write(child.stdin!, { jsonrpc: "2.0", method, params }); }
}

interface Live {
  events: TranscriptEvent[];
  seq: number;
  chain: Promise<void>;
  child: ChildProcess | null;
  cancel: (() => void) | null;
  interrupted: boolean;
  /** The assistant text of the running turn, kept for the reply to a peer. */
  said: string[];
}

/** What one turn has seen so far: the assistant text not yet written to the transcript, and a usage limit Perch announced. */
interface Pending { text: string; limit?: LimitHit; stopping?: boolean }

type Attempt =
  | { kind: "ok"; sessionId?: string }
  | { kind: "limit"; hit: LimitHit; sessionId?: string }
  | { kind: "failed"; msg: string }
  | { kind: "interrupted" };

const text = (c: any): string => (c && c.type === "text" && typeof c.text === "string" ? c.text : "");

export class PerchHost {
  private live = new Map<string, Live>();
  constructor(private readonly d: PerchDeps) {}

  private now() { return (this.d.now?.() ?? new Date()).toISOString(); }
  private file(id: string) { return path.join(this.d.dir, `${id}.jsonl`); }
  private policy(): FolderPolicy { return { home: this.d.home, exists: this.d.exists, workflow: this.d.workflow }; }

  /** A new session row (not yet stored): the caller upserts it in the registry. */
  create(folder: string, model: WatchedSession["model"]): WatchedSession {
    const why = refuseFolder(folder, this.policy());
    if (why) throw new PerchRefused(why);
    const sessionId = `perch-${randomUUID()}`;
    // The title is the session's name among the agents (ListAgents, SendMessage), so it carries a few characters of the id to stay unique.
    return { sessionId, folder: path.resolve(folder), title: `Perch ${path.basename(folder)} ${sessionId.slice(6, 10)}`, model, state: "idle", addedAt: this.now(), lastActivity: null };
  }

  private load(id: string): Live {
    let l = this.live.get(id);
    if (l) return l;
    const events: TranscriptEvent[] = [];
    try {
      for (const line of fs.readFileSync(this.file(id), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line) as TranscriptEvent); } catch { /* a torn last line */ }
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    l = { events, seq: events.at(-1)?.seq ?? 0, chain: Promise.resolve(), child: null, cancel: null, interrupted: false, said: [] };
    this.live.set(id, l);
    return l;
  }

  private add(id: string, l: Live, role: TranscriptEvent["role"], body: string, extra: Partial<TranscriptEvent> = {}): void {
    const ev: TranscriptEvent = { seq: ++l.seq, ts: this.now(), role, text: body.length > MAX_TEXT ? body.slice(0, MAX_TEXT) + "\n[cut]" : body, ...extra };
    l.events.push(ev);
    if (role === "assistant") l.said.push(ev.text ?? "");
    if (l.events.length > MAX_EVENTS) l.events.splice(0, l.events.length - MAX_EVENTS);
    fs.mkdirSync(this.d.dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.file(id), JSON.stringify(ev) + "\n", { mode: 0o600 });
    this.d.hooks.onEvents(id, [ev]);
  }

  private setState(id: string, state: SessionState, error?: string) {
    this.d.store.patch(id, { state, error, lastActivity: this.now() });
    this.d.hooks.onSession(id);
  }

  /** Accepts one prompt. The user's line is in the transcript at once; the turn runs after the earlier turns of this session. Throws PerchRefused for a refused folder or an empty prompt, before anything is written. */
  prompt(id: string, body: string, replyTo?: string): void {
    const row = this.d.store.get(id);
    if (!row) throw new PerchRefused(`no Perch session ${id}`);
    const why = refuseFolder(row.folder, this.policy());
    if (why) throw new PerchRefused(why);
    if (body.trim() === "") throw new PerchRefused("the prompt is empty");
    const l = this.load(id);
    this.add(id, l, "user", body);
    this.setState(id, "running");
    l.chain = l.chain.then(() => this.turn(id, l, body, replyTo)).catch(() => undefined);
  }

  /** Writes the gathered assistant text as one message, and notes it when the message is Perch saying the account hit a usage limit. */
  private flush(id: string, l: Live, pend: Pending): void {
    const t = pend.text.trim();
    pend.text = "";
    if (!t) return;
    this.add(id, l, "assistant", t);
    pend.limit ??= classifyLimit(t) ?? undefined;
  }

  /** One streamed update of a turn into the transcript. Text is gathered until a tool call or the end, so a message is one event, not one per word; thoughts and plans are not shown. */
  private onUpdate(id: string, l: Live, pend: Pending, u: any): void {
    const flush = () => this.flush(id, l, pend);
    switch (u?.sessionUpdate) {
      case "agent_message_chunk":
        pend.text += text(u.content);
        if (pend.text.length >= FLUSH_AT) flush();
        return;
      case "tool_call":
        flush();
        this.add(id, l, "tool_use", "", { toolName: String(u.title ?? u.kind ?? "tool"), toolInput: u.rawInput, toolUseId: String(u.toolCallId ?? "") });
        return;
      case "tool_call_update": {
        const out = (Array.isArray(u.content) ? u.content : []).map((c: any) => text(c?.content) || (typeof c?.text === "string" ? c.text : "")).join("");
        if (out === "" && u.status !== "failed") return;
        this.add(id, l, "tool_result", out || "failed", { toolUseId: String(u.toolCallId ?? ""), ...(u.status === "failed" ? { isError: true } : {}) });
        return;
      }
      default:
    }
  }

  private carryFile(id: string) { return path.join(this.d.dir, `${id}.compacted.txt`); }

  /** ~/.perch/threads (or PERCH_CLI_STATE_DIR): Perch keeps one folder per signed-in account and one JSON file per thread, with the whole
   *  conversation it sends to the model. A thread is resumable under an account when its file is in that account's folder. */
  private threadsRoot(): string {
    const env = this.d.env ?? process.env;
    return env.PERCH_CLI_STATE_DIR?.trim() || path.join(this.d.home, ".perch", "threads");
  }

  /** The account folders that hold this thread's file, newest copy first. */
  private threadFolders(thread: string): string[] {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(thread)) return [];
    const root = this.threadsRoot();
    let dirs: string[] = [];
    try { dirs = fs.readdirSync(root); } catch { return []; }
    return dirs
      .map((d) => { try { return { d, t: fs.statSync(path.join(root, d, `${thread}.json`)).mtimeMs }; } catch { return null; } })
      .filter((x): x is { d: string; t: number } => !!x)
      .sort((x, y) => y.t - x.t)
      .map((x) => x.d);
  }

  /** Learn an account's thread folder from a thread it just saved. */
  private learnScope(acct: PerchAccount, thread: string) {
    const f = this.threadFolders(thread)[0];
    if (f) this.d.accounts?.setScope(acct.label, f);
  }

  /** An account that never ran a turn has no known folder. One tiny throwaway turn makes Perch save a thread there; its file is deleted. */
  private async discoverScope(acct: PerchAccount, cwd: string): Promise<string | null> {
    const known = this.d.accounts?.scopeOf(acct.label);
    if (known) return known;
    const env = { ...(this.d.env ?? process.env), PERCH_CLI_AUTH_DIR: acct.authDir };
    const { cmd, prefix } = perchCommand(env, this.d.home, this.d.exists);
    const child = (this.d.spawn ?? nodeSpawn)(cmd, [...prefix, "acp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const rpc = new Rpc(child);
    rpc.onRequest = async () => ({ outcome: { outcome: "cancelled" } });
    const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
    let thread: string | null = null;
    try {
      await rpc.request(child, "initialize", { protocolVersion: 1, clientCapabilities: {} });
      thread = String((await rpc.request(child, "session/new", { cwd, mcpServers: [] })).sessionId);
      await rpc.request(child, "session/prompt", { sessionId: thread, prompt: [{ type: "text", text: "Session host check: reply with the single word OK and call no tools." }] });
    } catch { /* a limit or a failure: the folder stays unknown */ }
    clearTimeout(timer);
    try { child.stdin?.end(); } catch { /* closed */ }
    setTimeout(() => child.kill("SIGTERM"), 2_000).unref();
    if (!thread) return null;
    const f = this.threadFolders(thread)[0] ?? null;
    if (f) {
      this.d.accounts?.setScope(acct.label, f);
      fs.rmSync(path.join(this.threadsRoot(), f, `${thread}.json`), { force: true });
    }
    return f;
  }

  /** Move a thread to another account: copy its newest file into that account's folder (the original stays), and record the new owner.
   *  The same Perch session then continues there with its whole history. False when it cannot be done. */
  private async moveThread(id: string, l: Live, thread: string, acct: PerchAccount, cwd: string): Promise<boolean> {
    const src = this.threadFolders(thread)[0];
    if (!src) return false;
    const dst = await this.discoverScope(acct, cwd);
    if (!dst) return false;
    if (src !== dst) {
      const root = this.threadsRoot();
      fs.mkdirSync(path.join(root, dst), { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(root, src, `${thread}.json`), path.join(root, dst, `${thread}.json`));
    }
    this.d.accounts?.own(thread, acct.label);
    this.add(id, l, "system", `This Perch session moved to account ${acct.label}; it is the same conversation, with its whole history.`);
    return true;
  }

  /** Compaction of an idle session with Perch's own /compact (bin/perch-compact.py drives Perch's terminal on the exact thread).
   *  The thread keeps its id: Perch summarises its older messages in place. Resolves when Perch has reported the result. */
  async compact(id: string): Promise<{ seconds: number; summarized: number }> {
    const row = this.d.store.get(id);
    if (!row) throw new PerchRefused(`no Perch session ${id}`);
    if (row.state !== "idle") throw new PerchRefused(`the session is ${row.state}; only an idle session is compacted`);
    if (!row.thread) throw new PerchRefused("nothing to compact: the session has no Perch thread yet");
    const thread = row.thread;
    const t0 = Date.now();
    const l = this.load(id);
    const pool = this.d.accounts;
    let acct: PerchAccount | null = null;
    if (pool?.group()) {
      const p = pool.pick(new Set(), pool.ownerOf(thread));
      if (!p.ok) throw new PerchRefused(`no Perch account can run the compaction: ${p.reason}`);
      acct = p.account;
      if (pool.ownerOf(thread) !== acct.label && !(await this.moveThread(id, l, thread, acct, row.folder)))
        throw new PerchRefused(`the thread could not be moved to account ${acct.label}`);
    }
    const env = this.d.env ?? process.env;
    const bin = env.PERCH_BIN ?? (fs.existsSync(path.join(this.d.home, ".local/bin/perch")) ? path.join(this.d.home, ".local/bin/perch") : "perch");
    const helper = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "bin", "perch-compact.py");
    this.setState(id, "running");
    this.add(id, l, "system", "Compacting with Perch's own /compact (the same thread; older messages are summarised in place).");
    const run = this.d.compactRunner ?? ((a) => new Promise<string>((res) => execFile("python3", ["-I", helper, a.bin, a.authDir ?? "-", a.cwd, a.thread], { timeout: 420_000 },
      (err, stdout) => res((stdout || "").trim().split("\n").pop() || (err ? `FAILED ${String(err.message).slice(0, 120)}` : "FAILED no output")))));
    const out = await run({ bin, authDir: acct?.authDir ?? null, cwd: row.folder, thread });
    this.setState(id, "idle");
    const m = /^COMPACTED (\d+)/.exec(out);
    if (m) {
      this.add(id, l, "system", `Perch compacted ${m[1]} older messages into a summary; the thread and its id are unchanged.`);
      return { seconds: Math.round((Date.now() - t0) / 1000), summarized: Number(m[1]) };
    }
    if (out === "NOTHING") {
      this.add(id, l, "system", "Perch had nothing old enough to compact yet (it keeps the most recent part of the conversation as it is).");
      return { seconds: Math.round((Date.now() - t0) / 1000), summarized: 0 };
    }
    if (out === "LIMIT" && acct) pool!.markLimited(acct.label, { kind: "five_hour", message: "usage limit during /compact", until: new Date(Date.now() + 3_600_000).toISOString() } as LimitHit);
    this.add(id, l, "system", `Compaction did not run: ${out}`, { isError: true });
    throw new Error(`compaction did not run: ${out}`);
  }

  /** One prompt, end to end. With an account group, the turn runs on the first usable account; when Perch says that account hit a usage limit (or goes silent
   *  with no tool running, the usual sign of one), the account is marked limited and the turn runs again on the next account, in a new Perch session that is
   *  told what happened. Without a group, a limit is still reported as a limit, never as a bare time-out. */
  private async turn(id: string, l: Live, body: string, replyTo?: string): Promise<void> {
    if (!this.d.store.get(id)) return;
    // A queued prompt starts only when the earlier turn ended (and set the state to idle): mark the session running again now.
    if (this.d.store.get(id)!.state !== "running") this.setState(id, "running");
    l.interrupted = false;
    l.said = [];
    const reply = (error?: string) => { if (replyTo) this.d.hooks.onTurnDone?.(id, { replyTo, text: l.said.join("\n\n").slice(0, 6000), ...(error ? { error } : {}) }); };
    const fail = (msg: string, state = msg) => { this.add(id, l, "system", `Perch turn failed: ${msg}`, { isError: true }); this.setState(id, "error", state); reply(msg); };
    const pool = this.d.accounts;
    let group = false;
    try { group = !!pool?.group(); } catch (e) { this.add(id, l, "system", `The Perch account group file is unusable (${(e as Error).message}); this turn uses Perch's default login.`, { isError: true }); }
    const tried = new Set<string>();
    let carried: string | null = null;
    try { carried = fs.readFileSync(this.carryFile(id), "utf8"); } catch { /* not compacted */ }
    let prefix = carried ? `[Note from the session host: this conversation was compacted to free the context window. You are a new Perch session; this is the summary you wrote of the earlier one:\n${carried}\n]\n\n` : "";
    for (;;) {
      let acct: PerchAccount | null = null;
      if (group) {
        const p = pool!.pick(tried, pool!.ownerOf(this.d.store.get(id)?.thread));
        if (!p.ok) return fail(`usage limit: ${p.reason}`, "usage limit hit on every Perch account");
        acct = p.account;
        tried.add(acct.label);
      }
      const row = this.d.store.get(id);
      if (!row) return;
      let text = prefix + body;
      if (acct && row.thread && pool!.ownerOf(row.thread) !== acct.label) {
        // Perch resumes a thread only from the signed-in account's folder: move the thread there, so the SAME session continues.
        if (!(await this.moveThread(id, l, row.thread, acct, row.folder))) {
          this.add(id, l, "system", `The thread could not be moved to Perch account ${acct.label}; this turn starts a new session with a handoff note.`, { isError: true });
          this.d.store.patch(id, { thread: undefined });
          if (!prefix) text = this.handoff(l, `this conversation moved to Perch account ${acct.label}`) + body;
        }
      }
      const r = await this.attempt(id, l, text, acct);
      if (r.kind === "interrupted") { this.add(id, l, "system", "Interrupted.", { isError: true }); this.setState(id, "idle"); return reply("the turn was interrupted"); }
      if (r.kind === "failed") return fail(r.msg);
      if (r.kind === "limit") {
        const what = `${KIND_TEXT[r.hit.kind]}${r.hit.kind === "stall" ? "" : `: "${r.hit.message}"`}`;
        if (!acct) return fail(`usage limit hit (${what}). Sign in more accounts in the group file to fail over.`, `usage limit hit (${KIND_TEXT[r.hit.kind]})`);
        pool!.markLimited(acct.label, r.hit);
        this.add(id, l, "system", r.hit.kind === "auth"
          ? `Perch account ${acct.label} is signed out: Perch refused its login ("${r.hit.message}"). Sign it in again with bin/perch-login-account ${acct.label}.`
          : `Usage limit hit on Perch account ${acct.label} (${what}). It should be usable again about ${r.hit.until}.`, { isError: true });
        const next = pool!.pick(tried);
        if (!next.ok) return fail(`usage limit hit on ${acct.label}, and ${next.reason}`, "usage limit hit on every Perch account");
        this.add(id, l, "system", `Failing over: this turn continues on Perch account ${next.account.label}, in the same Perch session.`);
        // Keep the thread: the next attempt moves it to the next account (moveThread). The message is sent again with a note, because
        // the cut-off turn may already have started on it.
        prefix = `[Note from the session host: Perch account ${acct.label} ${r.hit.kind === "auth" ? "was signed out" : `hit its ${KIND_TEXT[r.hit.kind]}`}, so this same conversation now continues on account ${next.account.label}. If you already started on the message below, continue from where you stopped; do not redo finished steps.]\n\n`;
        continue;
      }
      if (carried) fs.rmSync(this.carryFile(id), { force: true });
      if (acct && r.sessionId) { this.learnScope(acct, r.sessionId); this.d.accounts?.own(r.sessionId, acct.label); }
      const ran = r.sessionId ? threadModel(perchDir(this.d.env ?? process.env, this.d.home), r.sessionId) : null;
      if (ran && !/deepseek/i.test(ran.id)) this.add(id, l, "system", `This turn ran on ${ran.label}, not DeepSeek V4.1 Flash: pick the model in Perch's own settings (/model).`);
      this.setState(id, "idle");
      return reply();
    }
  }

  /** The note that opens a Perch session started on another account: it has none of the earlier conversation, so it gets the reason and the last things said. */
  private handoff(l: Live, why: string): string {
    const recent = l.events.filter((e) => e.role === "assistant" && !classifyLimit(e.text ?? "")).slice(-4).map((e) => e.text ?? "").join("\n\n").slice(-2000);
    return `[Note from the session host: ${why}. You are a fresh Perch session and do not have the earlier conversation. Before you continue, read what was already written on disk (the task's checkpoint.md and report.md, if it has them) and do not redo finished steps. The last messages of the earlier session were:\n${recent || "(none)"}\n]\n\n`;
  }

  /** One `perch acp` process for one prompt, on one account (or Perch's default login). */
  private async attempt(id: string, l: Live, body: string, acct: PerchAccount | null): Promise<Attempt> {
    const row = this.d.store.get(id)!;
    const env = acct ? { ...(this.d.env ?? process.env), PERCH_CLI_AUTH_DIR: acct.authDir } : (this.d.env ?? process.env);
    const { cmd, prefix } = perchCommand(env, this.d.home, this.d.exists);
    const pend: Pending = { text: "" };
    let child: ChildProcess;
    try {
      child = (this.d.spawn ?? nodeSpawn)(cmd, [...prefix, "acp"], { cwd: row.folder, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) { return { kind: "failed", msg: `cannot start perch: ${redact(String((e as Error).message))}` }; }
    l.child = child;
    let stderr = "";
    child.stderr?.on("data", (b: Buffer) => { if (stderr.length < MAX_STDERR) stderr += b.toString("utf8"); });
    const rpc = new Rpc(child);
    let replaying = false;
    let sessionId = row.thread;
    let timedOut = false;
    let stalled = false;
    let last = Date.now();
    const open = new Map<string, string>();
    const stop = () => { if (sessionId) rpc.notify(child, "session/cancel", { sessionId }); setTimeout(() => child.kill("SIGTERM"), this.d.cancelGraceMs ?? CANCEL_GRACE_MS).unref(); };
    rpc.onNotification = (method, p) => {
      if (method !== "session/update" || replaying) return;
      last = Date.now();
      const u = p?.update;
      if (u?.sessionUpdate === "tool_call") open.set(String(u.toolCallId ?? ""), String(u.title ?? u.kind ?? "tool"));
      if (u?.sessionUpdate === "tool_call_update" && (u.status === "completed" || u.status === "failed" || (Array.isArray(u.content) && u.content.length))) open.delete(String(u.toolCallId ?? ""));
      this.onUpdate(id, l, pend, u);
      if (!pend.limit && /[.!]\s*$/.test(pend.text) && classifyLimit(pend.text)) this.flush(id, l, pend); // a limit sentence is often the whole message, with no end of turn after it
      if (pend.limit && !pend.stopping) { pend.stopping = true; stop(); } // Perch has said it cannot go on: do not wait for the time-out
    };
    rpc.onRequest = async (method, p) => {
      if (method !== "session/request_permission") throw new Error(`unsupported request ${method}`);
      this.add(id, l, "system", `Perch asked permission for "${String(p?.toolCall?.title ?? "an action")}"; the daemon denies permission requests, so it did not run.`, { isError: true });
      return { outcome: { outcome: "cancelled" } };
    };
    l.cancel = stop;
    const timeoutMs = this.d.timeoutMs ?? 900_000;
    const stallMs = this.d.stallMs ?? 240_000;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    const watch = setInterval(() => { if (!stalled && open.size === 0 && Date.now() - last >= stallMs) { stalled = true; stop(); } }, Math.max(20, Math.min(5_000, stallMs / 4)));
    let failure: string | undefined;
    let stopReason: string | undefined;
    try {
      await rpc.request(child, "initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (sessionId) {
        replaying = true; // loading a session replays its history as updates: those are already in the transcript
        try { await rpc.request(child, "session/load", { sessionId, cwd: row.folder, mcpServers: [] }); }
        catch { this.add(id, l, "system", "Perch could not resume its earlier session; this turn starts a new one."); sessionId = undefined; }
        replaying = false;
        last = Date.now();
      }
      if (!sessionId) {
        sessionId = String((await rpc.request(child, "session/new", { cwd: row.folder, mcpServers: [] })).sessionId);
        this.d.store.patch(id, { thread: sessionId });
        if (acct) this.d.accounts?.own(sessionId, acct.label);
      }
      stopReason = (await rpc.request(child, "session/prompt", { sessionId, prompt: [{ type: "text", text: body }] }))?.stopReason;
    } catch (e) {
      failure = String((e as Error).message ?? e) + (stderr.trim() ? ` (${stderr.trim().slice(-200)})` : "");
    }
    clearTimeout(timer);
    clearInterval(watch);
    if (pend.text.trim()) this.flush(id, l, pend);
    l.child = null;
    l.cancel = null;
    try { child.stdin?.end(); } catch { /* closed */ }
    setTimeout(() => child.kill("SIGTERM"), 2_000).unref(); // a clean exit first; background shells it started are not in its group
    const silent = Math.round((Date.now() - last) / 1000);
    if (pend.limit) return { kind: "limit", hit: pend.limit, sessionId };
    const said = failure !== undefined && !timedOut ? classifyLimit(failure.replace(/ \(.*\)$/s, "")) : null;
    if (said) return { kind: "limit", hit: said, sessionId };
    const auth = failure !== undefined && !timedOut && acct ? authHit(failure) : null;
    if (auth) return { kind: "limit", hit: auth, sessionId };
    if (stalled) return { kind: "limit", hit: stallHit(silent), sessionId };
    if (timedOut && open.size === 0 && silent * 1000 >= Math.min(stallMs, 120_000)) return { kind: "limit", hit: stallHit(silent), sessionId };
    if (l.interrupted || stopReason === "cancelled") return { kind: "interrupted" };
    if (timedOut) {
      const tool = [...open.values()].at(-1);
      return { kind: "failed", msg: redact(`no answer within ${Math.round(timeoutMs / 1000)} s (the last update came ${silent} s before the time-out${tool ? `; a tool was still running: ${tool}` : ""})`) };
    }
    if (failure !== undefined) return { kind: "failed", msg: redact(failure) };
    if (stopReason !== undefined && stopReason !== "end_turn") return { kind: "failed", msg: `Perch stopped: ${stopReason}` };
    return { kind: "ok", sessionId };
  }

  /** A line in the transcript that is not Perch's own: the daemon reporting something (a reply that could not be delivered). */
  note(id: string, body: string, isError = false): void {
    if (this.d.store.get(id)) this.add(id, this.load(id), "system", body, isError ? { isError: true } : {});
  }

  /** Stops the running turn of a session (its queued prompts still run). False when nothing was running. */
  interrupt(id: string): boolean {
    const l = this.live.get(id);
    if (!l?.child || !l.cancel) return false;
    l.interrupted = true;
    l.cancel();
    return true;
  }

  transcript(id: string, since: number, before?: number, limit?: number): TranscriptPage {
    const all = this.load(id).events;
    const cap = limit && limit > 0 ? limit : 200;
    let events: TranscriptEvent[];
    if (before !== undefined) events = all.filter((e) => e.seq < before).slice(-cap);
    else if (since === 0) events = all.slice(-cap);
    else events = all.filter((e) => e.seq > since);
    const first = events[0]?.seq ?? Infinity;
    return { events, next: all.at(-1)?.seq ?? since, epoch: "perch", hasOlder: all.length > 0 && first > (all[0]?.seq ?? 1) };
  }

  /** Drops a session: its running turn is stopped and its transcript file removed. */
  forget(id: string): void {
    this.interrupt(id);
    this.live.delete(id);
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(this.carryFile(id), { force: true });
  }
}
