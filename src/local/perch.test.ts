// Slim tests for Perch sessions: the ACP host (src/local/perch.ts) against a fake `perch acp` script, and the on-disk readers (src/local/perch-state.ts).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PerchHost, PerchRefused, perchCommand, redact, refuseFolder, type TurnResult } from "./perch.js";
import { perchItems, perchMcpNames, perchOutput, stopPerchTask, threadModel, toItem } from "./perch-state.js";
import { checkFolder } from "./sync.js";
import { MODEL_CHOICES, runtimeOf, type TranscriptEvent, type WatchedSession } from "../shared/protocol.js";

const home = "/home/u";
const none = () => false;

describe("folders", () => {
  it("allows a project folder and refuses keys, agent state, run/ secrets, the workflow database, the home folder and other homes", () => {
    expect(refuseFolder("/home/u/p", { home, exists: none })).toBeNull();
    for (const p of ["/etc", "/home/u", "/home/v/p", "/home/u/.ssh/x", "/home/u/.claude/skills", "/home/u/.perch", "/home/u/payments-app/run/x", "/home/u/w/inboxes/lcr/workflow-ui"]) {
      expect(refuseFolder(p, { home, exists: none }), p).not.toBeNull();
    }
    const paymentsRun = (p: string) => p === "/home/u/w/payments-app/run";
    expect(refuseFolder("/home/u/w", { home, exists: paymentsRun })).toMatch(/payments/i);
    expect(refuseFolder("/home/u/w/payments-app", { home, exists: paymentsRun })).toMatch(/payments/i);
    expect(refuseFolder("/home/u/w/inboxes", { home, workflow: ["/home/u/w/inboxes/lcr/workflow-ui"], exists: none })).toMatch(/workflow/);
    expect(refuseFolder("/home/u/w/claude-tmp", { home, workflow: ["/home/u/w/inboxes/lcr/workflow-ui"], exists: none })).toBeNull(); // red control: the neighbour is fine
  });
  it("the VM file sync also never mirrors the Perch login folder", () => {
    expect(checkFolder("/home/u/.perch", "/home/u")).toMatch(/never mirrored/);
    expect(checkFolder("/home/u/p", "/home/u")).toBeNull();
  });
});

describe("the model string", () => {
  it("perch-deepseek-flash is a model choice with the Perch runtime; every other string stays on the Claude runtime", () => {
    expect(MODEL_CHOICES).toContain("perch-deepseek-flash");
    expect(MODEL_CHOICES.filter((m) => runtimeOf(m) === "perch")).toEqual(["perch-deepseek-flash"]);
    expect(MODEL_CHOICES.filter((m) => runtimeOf(m) === "claude")).toEqual(["haiku", "sonnet", "opus", "opencode-go"]);
  });
  it("the binary is PERCH_BIN, else ~/.local/bin/perch, else PATH; a script is run by the daemon's own node; emails are hidden", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perch-bin-"));
    const script = path.join(tmp, "p.mjs");
    fs.writeFileSync(script, "// x");
    expect(perchCommand({ PERCH_BIN: script }, tmp)).toEqual({ cmd: process.execPath, prefix: [fs.realpathSync(script)] });
    expect(perchCommand({}, tmp, () => false)).toEqual({ cmd: "perch", prefix: [] });
    expect(redact("Signed in as someone@example.com ok")).toBe("Signed in as <account> ok");
  });
});

/** A fake `perch acp`: JSON-RPC over stdio, driven by the prompt text. Every call is logged to FAKE_LOG. */
const FAKE = `
import fs from "node:fs";
import readline from "node:readline";
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const upd = (sessionId, update) => out({ method: "session/update", params: { sessionId, update } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let cancelled = false; let permReply = null;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "session/cancel") { cancelled = true; return; }
  if (m.id !== undefined && m.method === undefined) { permReply = m.result; return; }
  log({ method: m.method, sessionId: m.params?.sessionId, prompt: m.params?.prompt?.[0]?.text, auth: process.env.PERCH_CLI_AUTH_DIR });
  if (m.method === "initialize") return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  // Like Perch: one thread folder per signed-in account, one file per thread, written when a turn starts.
  const scope = () => process.env.PERCH_CLI_STATE_DIR + "/user-" + ((process.env.PERCH_CLI_AUTH_DIR ?? "").split("/").pop() || "default");
  if (m.method === "session/new") {
    const ids = process.env.FAKE_LOG + ".ids"; const n = (fs.existsSync(ids) ? Number(fs.readFileSync(ids, "utf8")) : 0) + 1; fs.writeFileSync(ids, String(n));
    return out({ id: m.id, result: { sessionId: "acp-" + n } });
  }
  if (m.method === "session/load") {
    if (process.env.FAKE_NOLOAD) return out({ id: m.id, error: { code: -32000, message: "unknown session for a@b.co" } });
    if (process.env.FAKE_STRICT_SCOPE && !fs.existsSync(scope() + "/" + m.params.sessionId + ".json")) return out({ id: m.id, error: { code: -32002, message: "Resource not found: " + m.params.sessionId } });
    upd(m.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "OLD user" } });
    upd(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD answer" } });
    return out({ id: m.id, result: {} });
  }
  if (m.method !== "session/prompt") return;
  const sid = m.params.sessionId; const t = m.params.prompt[0].text; const started = Date.now();
  if (process.env.PERCH_CLI_STATE_DIR) { fs.mkdirSync(scope(), { recursive: true }); fs.appendFileSync(scope() + "/" + sid + ".json", ""); fs.writeFileSync(scope() + "/" + sid + ".json", JSON.stringify({ threadId: sid, last: t })); }
  const limitedHere = (process.env.PERCH_CLI_AUTH_DIR ?? "").split(",").length && (process.env.FAKE_LIMITED ?? "").split(",").some((a) => a && (process.env.PERCH_CLI_AUTH_DIR ?? "").endsWith(a));
  if (t.endsWith("limit") && limitedHere) {
    upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steps still running are using the rest of your 5-hour limit. Try again when they finish." } });
    if (process.env.FAKE_HANG_AFTER_LIMIT) return; // never ends the turn
    return out({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (t.endsWith("hang") && limitedHere) return;
  if (t.endsWith("authfail") && limitedHere) return out({ id: m.id, error: { code: -32000, message: "Authentication required" } }); // says nothing, never answers
  if (t.endsWith("rpcquota") && limitedHere) return out({ id: m.id, error: { code: 429, message: "Starter 5-hour usage limit reached. It frees up in about 2 hours 10 minutes. Upgrade to Pro or wait for usage to free up." } });
  if (t === "talk") {
    upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Review: the gate refuses a turn over the usage limit; ".repeat(20) } });
    return out({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (t.startsWith("[Context compaction") && process.env.FAKE_FAIL_COMPACT) return out({ id: m.id, error: { code: -1, message: "model down" } });
  if (t === "fail") return out({ id: m.id, error: { code: -1, message: "boom for me@x.io" } });
  if (t === "slow") { for (let i = 0; i < 100 && !cancelled; i++) await wait(50); return out({ id: m.id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } }); }
  if (t === "stubborn") { await wait(5000); return out({ id: m.id, result: { stopReason: "end_turn" } }); }
  if (t === "perm") {
    out({ id: 900, method: "session/request_permission", params: { sessionId: sid, toolCall: { title: "rm -rf x" }, options: [{ optionId: "a", name: "Allow", kind: "allow_once" }] } });
    for (let i = 0; i < 40 && !permReply; i++) await wait(25);
    log({ permReply });
    return out({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (t === "tools") {
    upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I will run it." } });
    upd(sid, { sessionUpdate: "tool_call", toolCallId: "c1", title: "Shell command · echo hi", kind: "execute", status: "pending", rawInput: { command: "echo hi" } });
    upd(sid, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress" });
    await wait(500);
    upd(sid, { sessionUpdate: "tool_call_update", toolCallId: "c1", content: [{ type: "content", content: { type: "text", text: "hi\\n" } }] });
    upd(sid, { sessionUpdate: "tool_call", toolCallId: "c2", title: "Bad", kind: "execute", status: "pending", rawInput: {} });
    upd(sid, { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "failed" });
    upd(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden thought" } });
    upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Do" } });
    upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ne." } });
    return out({ id: m.id, result: { stopReason: "end_turn" } });
  }
  await wait(150);
  log({ span: [started, Date.now()] });
  upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer to " + t } });
  out({ id: m.id, result: { stopReason: "end_turn" } });
});
`;

function rig(extraEnv: Record<string, string> = {}, deps: Partial<ConstructorParameters<typeof PerchHost>[0]> = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perch-test-"));
  const homeDir = path.join(tmp, "home");
  const project = path.join(homeDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const bin = path.join(tmp, "perch.mjs");
  fs.writeFileSync(bin, FAKE);
  const log = path.join(tmp, "calls.log");
  fs.writeFileSync(log, "");
  const rows = new Map<string, WatchedSession>();
  const events: TranscriptEvent[] = [];
  const done: TurnResult[] = [];
  const host = new PerchHost({
    dir: path.join(tmp, "perch"), home: homeDir,
    store: { get: (id) => rows.get(id), patch: (id, p) => { rows.set(id, { ...rows.get(id)!, ...p }); } },
    hooks: { onEvents: (_id, evs) => events.push(...evs), onSession: () => undefined, onTurnDone: (_id, r) => { done.push(r); } },
    env: { ...process.env, PERCH_BIN: bin, FAKE_LOG: log, PERCH_CLI_SETTINGS_DIR: path.join(tmp, "perchhome"), PERCH_CLI_STATE_DIR: path.join(tmp, "threads"), ...extraEnv }, ...deps,
  });
  const row = host.create(project, "perch-deepseek-flash");
  rows.set(row.sessionId, row);
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const idle = async (id: string) => { for (let i = 0; i < 400 && rows.get(id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 25)); };
  return { host, row, id: row.sessionId, rows, events, done, calls, idle, project, tmp };
}

describe("a Perch turn over ACP", () => {
  it("streams: the assistant text and the tool call are in the transcript while the tool is still running", async () => {
    const r = rig();
    r.host.prompt(r.id, "tools");
    for (let i = 0; i < 200 && !r.events.some((e) => e.role === "tool_use"); i++) await new Promise((x) => setTimeout(x, 10)); // the fake holds the tool 500 ms before its output
    expect(r.rows.get(r.id)!.state).toBe("running");
    expect(r.events.map((e) => [e.role, e.toolName ?? e.text])).toEqual([["user", "tools"], ["assistant", "I will run it."], ["tool_use", "Shell command · echo hi"]]);
    await r.idle(r.id);
    expect(r.events.map((e) => e.role)).toEqual(["user", "assistant", "tool_use", "tool_result", "tool_use", "tool_result", "assistant"]);
  });
  it("maps tool output and failures with the call id, joins message chunks into one event, and hides thoughts", async () => {
    const r = rig();
    r.host.prompt(r.id, "tools");
    await r.idle(r.id);
    const [use, result, , failed, last] = r.events.slice(2);
    expect(use).toMatchObject({ role: "tool_use", toolUseId: "c1", toolInput: { command: "echo hi" } });
    expect(result).toMatchObject({ role: "tool_result", toolUseId: "c1", text: "hi\n" });
    expect(failed).toMatchObject({ role: "tool_result", toolUseId: "c2", isError: true });
    expect(last).toMatchObject({ role: "assistant", text: "Done." });
    expect(JSON.stringify(r.events)).not.toContain("hidden thought"); // red control: thoughts are not shown
  });
  it("continues the session by loading it, and the history Perch replays on load is not added to the transcript again", async () => {
    const r = rig();
    r.host.prompt(r.id, "first");
    await r.idle(r.id);
    expect(r.rows.get(r.id)!.thread).toBe("acp-1");
    r.host.prompt(r.id, "second");
    await r.idle(r.id);
    const methods = r.calls().filter((c) => c.method).map((c) => c.method);
    expect(methods).toEqual(["initialize", "session/new", "session/prompt", "initialize", "session/load", "session/prompt"]);
    expect(r.events.map((e) => [e.role, e.text])).toEqual([["user", "first"], ["assistant", "answer to first"], ["user", "second"], ["assistant", "answer to second"]]);
    expect(JSON.stringify(r.events)).not.toContain("OLD");
    expect(r.host.transcript(r.id, 3).events.map((e) => e.seq)).toEqual([4]);
  });
  it("a session Perch can no longer load starts a new one and says so, instead of failing", async () => {
    const r = rig({ FAKE_NOLOAD: "1" });
    r.rows.set(r.id, { ...r.row, thread: "gone" });
    r.host.prompt(r.id, "hello");
    await r.idle(r.id);
    expect(r.events.some((e) => e.role === "system" && /starts a new one/.test(e.text ?? ""))).toBe(true);
    expect(r.rows.get(r.id)).toMatchObject({ state: "idle", thread: "acp-1" });
    expect(r.events.at(-1)).toMatchObject({ role: "assistant", text: "answer to hello" });
  });
  it("a failing turn is an error row and event with the account hidden, never an answer, and the next prompt works", async () => {
    const r = rig();
    r.host.prompt(r.id, "fail");
    await r.idle(r.id);
    expect(r.rows.get(r.id)).toMatchObject({ state: "error" });
    expect(r.rows.get(r.id)!.error).toContain("<account>");
    expect(r.events.at(-1)).toMatchObject({ role: "system", isError: true });
    expect(r.events.some((e) => e.role === "assistant")).toBe(false);
    r.host.prompt(r.id, "ok");
    await r.idle(r.id);
    expect(r.rows.get(r.id)).toMatchObject({ state: "idle" });
  });
  it("two prompts run one after the other, never together", async () => {
    const r = rig();
    r.host.prompt(r.id, "a");
    r.host.prompt(r.id, "b");
    for (let i = 0; i < 400 && r.events.filter((e) => e.role === "assistant").length < 2; i++) await new Promise((x) => setTimeout(x, 25));
    const spans = r.calls().filter((c) => c.span).map((c) => c.span as number[]);
    expect(spans).toHaveLength(2);
    expect(spans[1]![0]).toBeGreaterThanOrEqual(spans[0]![1]!);
  });
  it("interrupt sends session/cancel and says so; with nothing running it reports false", async () => {
    const r = rig();
    expect(r.host.interrupt(r.id)).toBe(false);
    r.host.prompt(r.id, "slow");
    await new Promise((x) => setTimeout(x, 400));
    expect(r.host.interrupt(r.id)).toBe(true);
    await r.idle(r.id);
    expect(r.events.at(-1)).toMatchObject({ role: "system", text: "Interrupted." });
    expect(r.rows.get(r.id)!.state).toBe("idle");
  });
  it("a turn that ignores the cancel is killed after the grace period and still reads as interrupted, not as a failure", async () => {
    const r = rig({}, { cancelGraceMs: 200 });
    r.host.prompt(r.id, "stubborn");
    await new Promise((x) => setTimeout(x, 400));
    expect(r.host.interrupt(r.id)).toBe(true);
    await r.idle(r.id);
    expect(r.events.at(-1)).toMatchObject({ role: "system", text: "Interrupted." });
    expect(r.rows.get(r.id)).toMatchObject({ state: "idle" });
    expect(r.rows.get(r.id)!.error).toBeUndefined();
  });
  it("a prompt that names a peer hands that peer the turn's answer; failures and interrupts are reported too; a prompt without a peer sends nothing", async () => {
    const r = rig();
    r.host.prompt(r.id, "tools", "boss");
    await r.idle(r.id);
    expect(r.done).toEqual([{ replyTo: "boss", text: "I will run it.\n\nDone." }]);
    r.host.prompt(r.id, "plain");
    await r.idle(r.id);
    expect(r.done).toHaveLength(1); // red control: no replyTo, no reply
    r.host.prompt(r.id, "fail", "boss");
    await r.idle(r.id);
    expect(r.done[1]).toMatchObject({ replyTo: "boss", text: "", error: expect.stringContaining("<account>") });
    r.host.prompt(r.id, "slow", "boss");
    await new Promise((x) => setTimeout(x, 400));
    r.host.interrupt(r.id);
    await r.idle(r.id);
    expect(r.done[2]).toMatchObject({ replyTo: "boss", error: "the turn was interrupted" });
    // the next turn's reply holds only that turn's text
    r.host.prompt(r.id, "again", "boss");
    await r.idle(r.id);
    expect(r.done[3]).toEqual({ replyTo: "boss", text: "answer to again" });
  }, 30_000);
  it("two sessions in one folder get different names, so a peer can address either", () => {
    const r = rig();
    const other = r.host.create(r.project, "perch-deepseek-flash");
    expect(other.title).not.toBe(r.row.title);
    expect(other.title.startsWith("Perch proj ")).toBe(true);
  });
  it("denies a permission request, says so, and the turn still ends", async () => {
    const r = rig();
    r.host.prompt(r.id, "perm");
    await r.idle(r.id);
    expect(r.calls().find((c) => c.permReply)!.permReply).toEqual({ outcome: { outcome: "cancelled" } });
    expect(r.events.find((e) => e.role === "system")!.text).toMatch(/denies permission requests/);
    expect(r.rows.get(r.id)!.state).toBe("idle");
  });
  it("warns when the thread did not run on DeepSeek, and stays quiet when it did", async () => {
    const r = rig();
    const put = (modelId: string, label: string) => {
      const dir = path.join(r.tmp, "perchhome", "threads", "u1");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "acp-1.json"), JSON.stringify({ contextSnapshot: { modelId, modelLabel: label } }));
    };
    put("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash");
    r.host.prompt(r.id, "a");
    await r.idle(r.id);
    expect(r.events.some((e) => e.role === "system")).toBe(false);
    put("Qwen/Qwen3.6-35B-A3B", "Standard");
    r.host.prompt(r.id, "b");
    await r.idle(r.id);
    expect(r.events.at(-1)).toMatchObject({ role: "system" });
    expect(r.events.at(-1)!.text).toMatch(/Standard, not DeepSeek/);
    expect(threadModel(path.join(r.tmp, "perchhome"), "../x")).toBeNull();
  });
  it("refuses a bad prompt and a refused folder before anything is written or run, and forget removes the transcript", async () => {
    const r = rig();
    expect(() => r.host.prompt(r.id, "  ")).toThrow(PerchRefused);
    r.rows.set(r.id, { ...r.row, folder: path.join(path.dirname(r.project), ".ssh") });
    expect(() => r.host.prompt(r.id, "hello")).toThrow(/keys/);
    expect(r.events).toHaveLength(0);
    expect(r.calls()).toHaveLength(0);
    expect(() => r.host.create("/etc", "perch-deepseek-flash")).toThrow(PerchRefused);
    r.rows.set(r.id, r.row);
    r.host.prompt(r.id, "x");
    await r.idle(r.id);
    r.host.forget(r.id);
    expect(r.host.transcript(r.id, 0).events).toHaveLength(0);
  });
});

describe("Perch's background shells, MCP servers and model, read from its folder", () => {
  function perchHome(tasks: object[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perch-home-"));
    fs.mkdirSync(path.join(dir, "background-output"));
    fs.writeFileSync(path.join(dir, "background-tasks.json"), JSON.stringify({ version: 1, tasks }));
    return dir;
  }
  const task = (dir: string, over: object = {}) => ({ taskId: "bg-1", command: "sleep 9", cwd: "/x", status: "running", pid: 99999999, startedAt: "2026-11-10T07:00:00Z", completedAt: null, exitCode: null, outputPath: path.join(dir, "background-output", "bg-1.log"), threadId: "acp-1", waitRequested: false, ...over });

  it("lists only this session's tasks, with Perch's statuses mapped, and a waited-for shell shown as a monitor", () => {
    const dir = perchHome([]);
    fs.writeFileSync(path.join(dir, "background-tasks.json"), JSON.stringify({ version: 1, tasks: [
      task(dir, { pid: process.pid }), task(dir, { taskId: "bg-2", status: "done", exitCode: 0 }), task(dir, { taskId: "bg-3", status: "done", exitCode: 2 }), task(dir, { taskId: "bg-4", status: "killed" }),
      task(dir, { taskId: "bg-5", waitRequested: true, pid: process.pid }), task(dir, { taskId: "other", threadId: "acp-2" }) ] }));
    const items = perchItems(dir, "acp-1");
    expect(items.map((i) => [i.taskId, i.kind, i.status])).toEqual([["bg-1", "shell", "running"], ["bg-2", "shell", "completed"], ["bg-3", "shell", "failed"], ["bg-4", "shell", "stopped"], ["bg-5", "monitor", "running"]]);
    expect(perchItems(dir, undefined)).toEqual([]);
    expect(perchItems(path.join(dir, "missing"), "acp-1")).toEqual([]);
  });
  it("a task Perch still calls running whose process is gone is shown as unknown, not as running for ever", () => {
    const t = { taskId: "bg-1", command: "x", status: "running", pid: 4242 };
    expect(toItem(t, () => true).status).toBe("running");
    expect(toItem(t, () => false).status).toBe("unknown");
    expect(toItem({ ...t, status: "done", exitCode: 0 }, () => false).status).toBe("completed"); // red control: a finished task is not touched by the pid check
  });
  it("reads the live output from an offset, to the end; and never a file outside its output folder", () => {
    const dir = perchHome([]);
    fs.writeFileSync(path.join(dir, "background-output", "bg-1.log"), "tick 1\ntick 2\n");
    fs.writeFileSync(path.join(dir, "background-tasks.json"), JSON.stringify({ tasks: [task(dir)] }));
    expect(perchOutput(dir, "acp-1", "bg-1", 0)).toMatchObject({ text: "tick 1\ntick 2\n", next: 14, eof: false }); // still running: more may come
    expect(perchOutput(dir, "acp-1", "bg-1", 7)).toMatchObject({ text: "tick 2\n", next: 14 });
    fs.writeFileSync(path.join(dir, "background-tasks.json"), JSON.stringify({ tasks: [task(dir, { status: "done", exitCode: 0 })] }));
    expect(perchOutput(dir, "acp-1", "bg-1", 7).eof).toBe(true);
    expect(() => perchOutput(dir, "acp-2", "bg-1", 0)).toThrow(/no background task/); // another session's id
    fs.writeFileSync(path.join(dir, "background-tasks.json"), JSON.stringify({ tasks: [task(dir, { outputPath: "/etc/passwd" })] }));
    expect(() => perchOutput(dir, "acp-1", "bg-1", 0)).toThrow(/outside/);
  });
  it("stops a running task of this session only: not another session's, not a finished one, not a pid that is not the task's", () => {
    const sent: [number, string][] = [];
    const kill = (pid: number, sig: NodeJS.Signals) => { sent.push([pid, sig]); };
    const dir = perchHome([]);
    const put = (over: object) => fs.writeFileSync(path.join(dir, "background-tasks.json"), JSON.stringify({ tasks: [task(dir, over)] }));
    put({ pid: process.pid, cwd: process.cwd() });
    stopPerchTask(dir, "acp-1", "bg-1", kill);
    expect(sent).toHaveLength(1);
    expect(Math.abs(sent[0]![0])).toBe(process.pid);
    expect(sent[0]![1]).toBe("SIGTERM");
    expect(() => stopPerchTask(dir, "acp-2", "bg-1", kill)).toThrow(/no background task/);
    put({ status: "done", pid: process.pid, cwd: process.cwd() });
    expect(() => stopPerchTask(dir, "acp-1", "bg-1", kill)).toThrow(/not running/);
    put({ pid: process.pid, cwd: "/somewhere/else" });
    expect(() => stopPerchTask(dir, "acp-1", "bg-1", kill)).toThrow(/not the task any more/);
    put({ pid: 99999999, cwd: "/x" });
    expect(() => stopPerchTask(dir, "acp-1", "bg-1", kill)).toThrow(/already ended/);
    expect(sent).toHaveLength(1); // nothing else was signalled
  });
  it("lists Perch's MCP servers from its global and the folder's config as local, by name only", () => {
    const dir = perchHome([]);
    fs.writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ servers: { playwright: { type: "stdio", command: "npx", env: { KEY: "secret" } } } }));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "perch-folder-"));
    fs.mkdirSync(path.join(folder, ".perch"));
    fs.writeFileSync(path.join(folder, ".perch", "mcp.json"), JSON.stringify({ servers: { mine: { type: "stdio", command: "node" } } }));
    const names = perchMcpNames(dir, folder);
    expect(names.map((n) => n.name)).toEqual(["playwright", "mine"]);
    expect(names[0]!.status).toMatch(/global, runs locally/);
    expect(JSON.stringify(names)).not.toContain("secret");
    expect(perchMcpNames(path.join(dir, "none"), "/nonexistent")).toEqual([]);
  });
});

import { AccountPool, classifyLimit, loadGroup, parseDuration } from "./perch-accounts.js";

describe("Perch usage limits", () => {
  const now = new Date("2026-11-10T10:00:00Z");
  it("recognises Perch's own limit sentences, with the reset time when Perch gives one", () => {
    expect(classifyLimit("Steps still running are using the rest of your 5-hour limit. Try again when they finish.", now)).toMatchObject({ kind: "five_hour", until: "2026-11-10T15:00:00.000Z" });
    expect(classifyLimit("Starter weekly usage limit reached. It resets in about 3 days. Upgrade to Pro or wait for usage to free up.", now)).toMatchObject({ kind: "weekly", until: "2026-11-13T10:00:00.000Z" });
    expect(classifyLimit("Roost fair-use limit reached for now. It frees up in about 2 hours 10 minutes. You can keep working on a pinned model in the meantime.", now)!.until).toBe("2026-11-10T12:10:00.000Z");
    expect(classifyLimit("Pick a plan to start using Perch: open https://x, sign in with this account, and choose Starter (free) or Pro. Then try again.", now)!.kind).toBe("plan");
    expect(classifyLimit("This account needs a plan before Perch can answer. Run perch in a terminal to choose one, or choose at https://chat.perchai.app", now)!.kind).toBe("plan");
    expect(parseDuration("It frees up in about 45 minutes.")).toBe(45 * 60_000);
  });
  it("red controls: ordinary text, and a long review that only mentions a usage limit, are not limits", () => {
    expect(classifyLimit("Done. 13 passed.", now)).toBeNull();
    expect(classifyLimit("The gate refuses a turn over the usage limit; ".repeat(20), now)).toBeNull();
    expect(classifyLimit("", now)).toBeNull();
  });
});

describe("the account group file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perch-group-"));
  const write = (o: unknown) => { const f = path.join(tmp, "g.json"); fs.writeFileSync(f, JSON.stringify(o)); return f; };
  it("expands ~ and keeps the order; a missing file is no group", () => {
    const g = loadGroup(write({ group: "group_1", accounts: [{ label: "g1-1", email: "a@x.io", authDir: "~/.perch" }, { label: "g1-2", email: "b@x.io", authDir: "~/.perch-accounts/g/g1-2" }] }), "/home/u")!;
    expect(g.accounts.map((a) => [a.label, a.authDir])).toEqual([["g1-1", "/home/u/.perch"], ["g1-2", "/home/u/.perch-accounts/g/g1-2"]]);
    expect(loadGroup(path.join(tmp, "none.json"), "/home/u")).toBeNull();
  });
  it("refuses a bad address, a repeated label, and a login folder outside the home folder", () => {
    expect(() => loadGroup(write({ accounts: [{ label: "a", email: "nope", authDir: "~/x" }] }), "/home/u")).toThrow(/email/);
    expect(() => loadGroup(write({ accounts: [{ label: "a", email: "a@x.io", authDir: "~/x" }, { label: "a", email: "b@x.io", authDir: "~/y" }] }), "/home/u")).toThrow(/twice/);
    expect(() => loadGroup(write({ accounts: [{ label: "a", email: "a@x.io", authDir: "/etc/x" }] }), "/home/u")).toThrow(/below the home/);
  });
});

/** A host with an account group of three: a1 (signed in), a2 (not signed in unless asked), a3 (signed in). FAKE_LIMITED names the accounts that are over their limit. */
function poolRig(limited: string, extra: Record<string, string> = {}, opts: { signIn?: string[]; stallMs?: number; noGroup?: boolean } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perch-pool-"));
  const homeDir = path.join(tmp, "home");
  const signIn = opts.signIn ?? ["a1", "a3"];
  for (const a of ["a1", "a2", "a3"]) {
    fs.mkdirSync(path.join(homeDir, ".perch-accounts", a), { recursive: true });
    if (signIn.includes(a)) fs.writeFileSync(path.join(homeDir, ".perch-accounts", a, "cli-auth-session.json"), "{}");
  }
  const groupFile = path.join(tmp, "group_1.accounts.json");
  if (!opts.noGroup) fs.writeFileSync(groupFile, JSON.stringify({ group: "group_1", accounts: ["a1", "a2", "a3"].map((a) => ({ label: a, email: `${a}@example.com`, authDir: `~/.perch-accounts/${a}` })) }));
  const pool = new AccountPool({ groupFile, stateFile: path.join(tmp, "pool.json"), home: homeDir });
  const r = rig({ FAKE_LIMITED: limited, ...extra }, { accounts: pool, ...(opts.stallMs ? { stallMs: opts.stallMs } : {}) });
  return { ...r, pool, homeDir };
}

describe("failover between Perch accounts", () => {
  it("a limit sentence moves the SAME session to the next signed-in account (thread file moved, history kept); the limited account is marked", async () => {
    const r = poolRig("a1", { FAKE_STRICT_SCOPE: "1" });
    r.host.prompt(r.id, "do the limit", "peer-x");
    await r.idle(r.id);
    const sys = r.events.filter((e) => e.role === "system").map((e) => e.text);
    expect(sys[0]).toMatch(/Usage limit hit on Perch account a1 \(5-hour usage limit: "Steps still running/);
    expect(sys[1]).toMatch(/Failing over: this turn continues on Perch account a3, in the same Perch session/); // a2 is not signed in, so it is passed over
    expect(sys[2]).toMatch(/This Perch session moved to account a3; it is the same conversation, with its whole history/);
    expect(r.events.at(-1)!.text).toMatch(/^answer to \[Note from the session host: Perch account a1 hit its 5-hour usage limit, so this same conversation now continues on account a3/);
    const prompts = r.calls().filter((c) => c.method === "session/prompt" && !String(c.prompt).startsWith("Session host check"));
    expect(prompts.map((c) => path.basename(c.auth))).toEqual(["a1", "a3"]);
    expect(prompts.map((c) => c.sessionId)).toEqual(["acp-1", "acp-1"]); // one Perch session throughout
    expect(r.calls().filter((c) => c.method === "session/load").map((c) => [c.sessionId, path.basename(c.auth)])).toEqual([["acp-1", "a3"]]);
    expect(r.rows.get(r.id)).toMatchObject({ state: "idle", thread: "acp-1" });
    expect(r.pool.ownerOf("acp-1")).toBe("a3");
    expect(r.pool.scopeOf("a3")).toBe("user-a3");
    expect(fs.existsSync(path.join(r.tmp, "threads", "user-a3", "acp-1.json"))).toBe(true);
    expect(r.pool.rows().find((x) => x.label === "a1")).toMatchObject({ kind: "five_hour", signedIn: true });
    expect(r.done).toEqual([expect.objectContaining({ replyTo: "peer-x" })]);
    expect(r.done[0]!.error).toBeUndefined();
    expect(JSON.stringify(r.events)).not.toMatch(/@example\.com/); // addresses never reach the transcript
  });
  it("the next prompt starts on the first usable account, not on the limited one", async () => {
    const r = poolRig("a1");
    r.host.prompt(r.id, "do the limit");
    await r.idle(r.id);
    r.host.prompt(r.id, "next");
    await r.idle(r.id);
    const prompts = r.calls().filter((c) => c.method === "session/prompt");
    // a3's thread folder is learned once, by one throwaway check turn; after that the session's own prompts stay on a3 (it now owns the thread)
    expect(prompts.filter((c) => String(c.prompt).startsWith("Session host check")).map((c) => path.basename(c.auth))).toEqual(["a3"]);
    expect(prompts.filter((c) => !String(c.prompt).startsWith("Session host check")).map((c) => path.basename(c.auth))).toEqual(["a1", "a3", "a3"]);
    expect(r.events.at(-1)!.text).toBe("answer to next");
  });
  it("a limit sentence followed by silence does not wait for the time-out", async () => {
    const r = poolRig("a1", { FAKE_HANG_AFTER_LIMIT: "1" }, { stallMs: 60_000 });
    const t0 = Date.now();
    r.host.prompt(r.id, "do the limit");
    await r.idle(r.id);
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(r.events.at(-1)!.text).toMatch(/^answer to \[Note/);
  });
  it("silence with no tool running counts as a suspected limit and fails over", async () => {
    const r = poolRig("a1", {}, { stallMs: 300 });
    r.host.prompt(r.id, "please hang");
    await r.idle(r.id);
    const sys = r.events.filter((e) => e.role === "system").map((e) => e.text);
    expect(sys[0]).toMatch(/Usage limit hit on Perch account a1 \(no answer \(suspected usage limit\)\)/);
    expect(r.events.at(-1)!.text).toMatch(/^answer to \[Note/);
  });
  it("a limit Perch returns as an error is read with its reset time", async () => {
    const r = poolRig("a1");
    r.host.prompt(r.id, "rpcquota");
    await r.idle(r.id);
    expect(r.pool.rows()[0]).toMatchObject({ label: "a1", kind: "five_hour" });
    expect(Date.parse(r.pool.rows()[0]!.limitedUntil!) - Date.now()).toBeGreaterThan(2 * 3_600_000);
    expect(Date.parse(r.pool.rows()[0]!.limitedUntil!) - Date.now()).toBeLessThan(2.2 * 3_600_000);
  });
  it("when every account is limited or signed out, the turn fails with a clear usage-limit message that names labels only", async () => {
    const r = poolRig("a1,a3");
    r.host.prompt(r.id, "do the limit", "peer-x");
    await r.idle(r.id);
    const row = r.rows.get(r.id)!;
    expect(row.state).toBe("error");
    expect(row.error).toBe("usage limit hit on every Perch account");
    const last = r.events.at(-1)!.text!;
    expect(last).toMatch(/Perch turn failed: usage limit hit on a3, and no usable Perch account in group_1 \(limited: a1 \(5-hour usage limit\), a3 \(5-hour usage limit\).*not signed in: a2/);
    expect(r.done[0]!.error).toMatch(/usage limit/);
    r.host.prompt(r.id, "again");
    await r.idle(r.id);
    expect(r.calls().filter((c) => c.method === "session/prompt" && !String(c.prompt).startsWith("Session host check"))).toHaveLength(2); // nothing is started while every account is limited
    expect(r.events.at(-1)!.text).toMatch(/Perch turn failed: usage limit: no usable Perch account/);
  });
  it("without a group file a limit is still reported as a usage limit, never as a time-out", async () => {
    const r = poolRig("", {}, { noGroup: true });
    const r2 = rig({ FAKE_LIMITED: "x", PERCH_CLI_AUTH_DIR: "/x" });
    r2.host.prompt(r2.id, "do the limit");
    await r2.idle(r2.id);
    expect(r2.rows.get(r2.id)!.error).toBe("usage limit hit (5-hour usage limit)");
    expect(r.pool.group()).toBeNull();
  });
  it("red control: a long review that discusses a usage limit is an ordinary answer", async () => {
    const r = poolRig("a1");
    r.host.prompt(r.id, "talk");
    await r.idle(r.id);
    expect(r.events.filter((e) => e.role === "system")).toEqual([]);
    expect(r.pool.rows().every((x) => x.kind === null)).toBe(true);
  });
  it("Perch never runs in the account login folders, and the VM sync never mirrors them", () => {
    expect(refuseFolder("/home/u/.perch-accounts/group_1/g1-2", { home, exists: none })).toMatch(/perch-accounts/);
    expect(checkFolder("/home/u/.perch-accounts/group_1", "/home/u")).toMatch(/never mirrored/);
  });
});

import { threadContext } from "./perch-state.js";
import { compactOverThreshold } from "./compact.js";

describe("Perch compaction (host side)", () => {
  it("reads Perch's own context percentage of a thread; no thread file is null", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perch-ctx-"));
    fs.mkdirSync(path.join(dir, "threads", "user-1"), { recursive: true });
    fs.writeFileSync(path.join(dir, "threads", "user-1", "acp-1.json"), JSON.stringify({ contextSnapshot: { contextPercentage: 42, threadContextTokens: 430_000, contextLimitTokens: 1_028_576 } }));
    expect(threadContext(dir, "acp-1")).toEqual({ percentage: 42, tokens: 430_000, limit: 1_028_576 });
    expect(threadContext(dir, "acp-2")).toBeNull();
    expect(threadContext(dir, "../x")).toBeNull();
  });
  it("runs Perch's own /compact on the same thread: the thread id stays, the next prompt resumes it, no summary prompt is sent", async () => {
    const seen: { thread: string; cwd: string }[] = [];
    const r = rig({}, { compactRunner: async (a) => { seen.push({ thread: a.thread, cwd: a.cwd }); return "COMPACTED 106"; } });
    r.host.prompt(r.id, "first");
    await r.idle(r.id);
    const out = await r.host.compact(r.id);
    expect(out.summarized).toBe(106);
    expect(seen).toEqual([{ thread: "acp-1", cwd: r.project }]);
    expect(r.rows.get(r.id)).toMatchObject({ state: "idle", thread: "acp-1" });
    expect(r.events.at(-1)!.text).toMatch(/^Perch compacted 106 older messages into a summary; the thread and its id are unchanged/);
    r.host.prompt(r.id, "next");
    await r.idle(r.id);
    const prompts = r.calls().filter((c) => c.method === "session/prompt").map((c) => c.prompt as string);
    expect(prompts).toEqual(["first", "next"]); // nothing asked the model to summarise itself
    expect(r.calls().filter((c) => c.method === "session/load").map((c) => c.sessionId)).toEqual(["acp-1"]);
    expect(r.calls().filter((c) => c.method === "session/new")).toHaveLength(1);
  });
  it("refuses a running session and a session with no thread; a helper that did not compact leaves the thread and throws", async () => {
    const r = rig({}, { compactRunner: async () => "NOTHING" });
    await expect(r.host.compact(r.id)).rejects.toThrow(/no Perch thread/);
    r.host.prompt(r.id, "slow");
    await new Promise((x) => setTimeout(x, 100));
    await expect(r.host.compact(r.id)).rejects.toThrow(/running/);
    await r.idle(r.id);
    expect((await r.host.compact(r.id)).summarized).toBe(0); // nothing old enough: not an error
    for (const line of ["BUSY", "FAILED compaction failed", "TIMEOUT compact"]) {
      const f = rig({}, { compactRunner: async () => line });
      f.host.prompt(f.id, "first");
      await f.idle(f.id);
      await expect(f.host.compact(f.id)).rejects.toThrow(new RegExp(line.split(" ")[0]!));
      expect(f.rows.get(f.id)).toMatchObject({ state: "idle", thread: "acp-1" });
    }
  }, 20_000);
  it("the tool compacts only Perch sessions above the threshold and reports the rest", async () => {
    const rows = [{ sessionId: "p1", title: "Perch a", state: "idle" }, { sessionId: "p2", title: "Perch b", state: "idle" }, { sessionId: "p3", title: "Perch c", state: "running" }] as WatchedSession[];
    const pct: Record<string, number> = { p1: 50, p2: 12 };
    const done: string[] = [];
    const out = await compactOverThreshold(rows, async (id) => ({ percentage: pct[id]!, totalTokens: 0, maxTokens: 1, model: "perch" }), async (id) => { done.push(id); pct[id] = 0; return { seconds: 1 }; }, 37, false);
    expect(done).toEqual(["p1"]);
    expect(out.rows.map((x) => x.action)).toEqual(["compacted", "below_threshold", "skipped"]);
  });
});

describe("a signed-out account", () => {
  it("an auth refusal moves the turn to the next account and marks the account signed out", async () => {
    const r = poolRig("a1");
    r.host.prompt(r.id, "authfail");
    await r.idle(r.id);
    expect(r.events.find((e) => e.role === "system")!.text).toMatch(/Perch account a1 is signed out: Perch refused its login \("Authentication required"\)/);
    expect(r.events.at(-1)!.text).toMatch(/^answer to \[Note/);
    expect(r.pool.rows()[0]).toMatchObject({ label: "a1", kind: "auth" });
  });
});

describe("queued prompts", () => {
  it("the session reads running while a queued second turn runs, not idle", async () => {
    const r = rig();
    const seen: string[] = [];
    r.host.prompt(r.id, "first");
    r.host.prompt(r.id, "slow");
    for (let i = 0; i < 200 && !r.calls().some((c) => c.prompt === "slow"); i++) await new Promise((x) => setTimeout(x, 20));
    seen.push(r.rows.get(r.id)!.state);
    expect(seen).toEqual(["running"]);
    r.host.interrupt(r.id);
    await r.idle(r.id);
  }, 20_000);
});
