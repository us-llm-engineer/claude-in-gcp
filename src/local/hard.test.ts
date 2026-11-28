// Hard tests for the boundaries that can do real damage. Personal tool, so small: every case here guards against a specific way of hurting the user.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ fakeQueries: [] as any[], home: "" }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (arg: any) => {
    const hooks = arg.options.hooks;
    let wakeStream: (() => void) | null = null;
    let ended = false;
    const out: any[] = [];
    const q: any = {
      hooks, options: arg.options, prompts: [] as any[], closed: false,
      close() { q.closed = true; ended = true; wakeStream?.(); },
      emit(m: any) { out.push(m); wakeStream?.(); },
      [Symbol.asyncIterator]: async function* () {
        for (;;) {
          while (out.length) yield out.shift();
          if (ended) return;
          await new Promise<void>((r) => (wakeStream = r));
          wakeStream = null;
        }
      },
      async fire(event: string, input: any) { return hooks[event][0].hooks[0](input); },
    };
    (async () => { for await (const m of arg.prompt) q.prompts.push(m); })();
    h.fakeQueries.push(q);
    return q;
  },
}));

import { localProcesses, shutdownLocal, type LocalProcess } from "./peers.js";
import { McpGateway } from "./gateway.js";
import { checkResolved, findServiceAccountFiles } from "./sync.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const statStart = (pid: number) => { const t = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return t.slice(t.lastIndexOf(")") + 2).split(" ")[19]; };
const alive = (pid: number) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return s.slice(s.lastIndexOf(")") + 2)[0] !== "Z"; } catch { return false; } };

const kids: ChildProcess[] = [];
function child(args = ["-e", "setInterval(()=>{},1000)"]) { const c = spawn(process.execPath, args, { stdio: "ignore" }); kids.push(c); return c; }
const stubborn = ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"];
afterAll(() => { for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } } });

async function waitForStart(pid: number) { for (let i = 0; i < 100; i++) { try { return statStart(pid); } catch { await tick(10); } } throw new Error("no process"); }
const proc = (pid: number, procStart: string, sessionId: string): LocalProcess => ({ pid, procStart, sessionId, name: "n", status: "idle", cwd: null });

describe("forced local shutdown hits only the exact process", () => {
  it("stops the session's process and leaves a bystander running", async () => {
    const target = child(); const bystander = child();
    const list = [proc(target.pid!, await waitForStart(target.pid!), "s-target"), proc(bystander.pid!, await waitForStart(bystander.pid!), "s-other")];
    await expect(shutdownLocal("s-target", { list: () => list })).resolves.toBe(1);
    await tick(50);
    expect(alive(target.pid!), "target should be gone").toBe(false);
    expect(alive(bystander.pid!), "bystander must survive").toBe(true);
  });
  it("never signals a reused pid whose start time differs", async () => {
    const innocent = child();
    await waitForStart(innocent.pid!);
    await shutdownLocal("s", { graceMs: 50, list: () => [proc(innocent.pid!, "1", "s")] });
    await tick(50);
    expect(alive(innocent.pid!), "a process that merely reused the pid was killed").toBe(true);
  });
  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const c = child(stubborn);
    const start = await waitForStart(c.pid!);
    await tick(300); // let it install the handler
    await shutdownLocal("s", { graceMs: 200, list: () => [proc(c.pid!, start, "s")] });
    for (let i = 0; i < 40 && alive(c.pid!); i++) await tick(50); // SIGKILL is sure but not instant on a busy machine
    expect(alive(c.pid!), "a process ignoring SIGTERM survived").toBe(false);
  });
  it("does nothing for an unknown session", async () => {
    const c = child();
    const s = await waitForStart(c.pid!);
    await expect(shutdownLocal("nope", { list: () => [proc(c.pid!, s, "s")] })).resolves.toBe(0);
    expect(alive(c.pid!)).toBe(true);
  });
});

describe("registration files cannot name a process falsely", () => {
  it("ignores dead pids, reused pids and torn files, and keeps a real one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-reg-"));
    const c = child();
    const start = await waitForStart(c.pid!);
    fs.writeFileSync(path.join(dir, "real.json"), JSON.stringify({ pid: c.pid, procStart: start, sessionId: "real", status: "idle" }));
    fs.writeFileSync(path.join(dir, "reused.json"), JSON.stringify({ pid: c.pid, procStart: "1", sessionId: "reused" }));
    fs.writeFileSync(path.join(dir, "dead.json"), JSON.stringify({ pid: 4194000, procStart: "1", sessionId: "dead" }));
    fs.writeFileSync(path.join(dir, "torn.json"), "{");
    expect(localProcesses(dir).map((p) => p.sessionId)).toEqual(["real"]);
  });
});

describe("nothing leaves the machine that must not", () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-home-")));
  it("refuses a symlink below home that leads somewhere forbidden", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-outside-"));
    fs.symlinkSync(outside, path.join(home, "innocent"));
    expect(checkResolved(path.join(home, "innocent"), home)).toMatch(/only folders below/);
    fs.mkdirSync(path.join(home, "ok"));
    expect(checkResolved(path.join(home, "ok"), home)).toBeNull();
  });
  it("refuses a folder that does not exist", () => expect(checkResolved(path.join(home, "missing"), home)).toMatch(/does not exist/));
  it("finds service-account keys by content whatever they are called", () => {
    const f = path.join(home, "proj");
    fs.mkdirSync(path.join(f, "a/b"), { recursive: true });
    fs.mkdirSync(path.join(f, "node_modules"));
    fs.writeFileSync(path.join(f, "a/b/deploy.json"), '{"type": "service_account", "x": 1}');
    fs.writeFileSync(path.join(f, "k.json"), '{"private_key": "--"}');
    fs.writeFileSync(path.join(f, "plain.json"), '{"name": "pkg"}');
    fs.writeFileSync(path.join(f, "node_modules/x.json"), '{"private_key": ""}');
    expect(findServiceAccountFiles(f).sort()).toEqual(["/a/b/deploy.json", "/k.json"]);
  });
});

describe("the MCP gateway", () => {
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-gw-")), "c.json");
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }));
  const builtin = [{ name: "who", description: "d", inputSchema: { type: "object", properties: {} }, call: async (caller: string) => `caller=${caller}` }];
  let port = 19340;
  const gw = (p: number) => new McpGateway({ port: p, token: "secret-token", blocked: [], builtin, configFile: cfg });
  beforeEach(() => { port++; });

  it("refuses a missing or wrong token, even of the right length", async () => {
    const g = gw(port); await g.start();
    for (const headers of [{}, { "x-cgcp-token": "wrong" }, { "x-cgcp-token": "secret-tokeN" }] as Record<string, string>[]) {
      const r = await fetch(`http://127.0.0.1:${port}/servers`, { headers });
      expect(r.status).toBe(403);
    }
    await g.stop();
  });
  it("keeps working for a connected client when the gateway restarts (found by a live run)", async () => {
    let g = gw(port); await g.start();
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/session-1/claude-in-gcp`), { requestInit: { headers: { "x-cgcp-token": "secret-token" } } }));
    expect(((await client.callTool({ name: "who", arguments: {} })) as any).content[0].text).toBe("caller=session-1");
    await g.stop();
    g = gw(port); await g.start();
    // The first request may hit the dead keep-alive socket; what must not happen is the session staying broken.
    await client.callTool({ name: "who", arguments: {} }).catch(() => {});
    expect(((await client.callTool({ name: "who", arguments: {} })) as any).content[0].text, "the restart orphaned the client").toBe("caller=session-1");
    await client.close();
    await g.stop();
  });
  it("identifies the caller from its own URL", async () => {
    const g = gw(port); await g.start();
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/other/claude-in-gcp`), { requestInit: { headers: { "x-cgcp-token": "secret-token" } } }));
    expect(((await c.callTool({ name: "who", arguments: {} })) as any).content[0].text).toBe("caller=other");
    await c.close(); await g.stop();
  });
  it("refuses an unknown server", async () => {
    const g = gw(port); await g.start();
    const r = await fetch(`http://127.0.0.1:${port}/mcp/s/nope`, { method: "POST", headers: { "x-cgcp-token": "secret-token", "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(404);
    await g.stop();
  });
});
