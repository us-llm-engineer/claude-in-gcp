// watch_session returns only when the session is ready: uploaded, hosted, VM link up, and every MCP server of the session connected, claude-in-gcp included.
// The hand-off is the one place this tool kills something. These cases pin who may be stopped, when, and what happens if hosting then fails.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ procs: [] as any[], calls: [] as string[], seedFails: false, root: "", mcp: [] as any[], mcpCalls: 0, mcpThrows: false }));

vi.mock("./config.js", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cgcp-handoff-"));
  h.root = root;
  fs.mkdirSync(path.join(root, ".local/bin"), { recursive: true });
  fs.writeFileSync(path.join(root, ".local/bin/claude"), "");
  return {
    HOME: root, ROOT: root, RUN_DIR: path.join(root, "run"), controlToken: () => "t",
    CONFIG: { port: 1, vmName: "v", zone: "z", project: null, defaultCompute: "ec2-small", disk: { name: "d", sizeGb: 1, mountDir: "/m" }, agentdPort: 2, gatewayPort: 3, forwarderPort: 4, forwardTokenFile: "/x", blockedServers: [], syncScopes: {} },
  };
});
vi.mock("./gateway.js", () => ({ McpGateway: class { start() {} stop() {} } }));
vi.mock("./remote.js", () => ({ Link: class { start() {} stop() {} bounce() {} }, IapTunnel: class { start() {} stop() {} bounce() {} }, tunnelReady: async () => true, rsync: vi.fn(), SSH_HOST: "cgcp-vm", hotDeploy: vi.fn(), writeImageStamp: vi.fn(), provision: vi.fn(), ssh: vi.fn(), setVmIp: vi.fn(), waitForSsh: vi.fn(), writeSshConfig: vi.fn() }));
vi.mock("./peers.js", async (orig) => ({
  ...(await orig<any>()),
  localProcesses: () => h.procs,
  shutdownLocal: vi.fn(async (id: string) => { h.calls.push(`shutdown:${id}`); return 1; }),
}));
vi.mock("./sync.js", async (orig) => ({
  ...(await orig<any>()),
  seedSession: vi.fn(async () => { h.calls.push("seed"); if (h.seedFails) throw new Error("rsync failed"); }),
  syncProject: vi.fn(async () => { h.calls.push("sync"); }),
  syncHomeConfig: vi.fn(), syncStatus: vi.fn(async () => ({ state: "ok", conflicts: 0 })), stopProject: vi.fn(), pullSession: vi.fn(),
}));

import { ApiError, Service } from "./service.js";
import { projectSlug } from "./sessions.js";

const ID = "11111111-2222-3333-4444-555555555555";
let folder: string, svc: Service;

const UP = [{ name: "modal-gpu", status: "connected" }, { name: "claude-in-gcp", status: "connected" }];
const code = async (p: Promise<unknown>) => { try { await p; return 0; } catch (e) { return e instanceof ApiError ? e.status : -1; } };
const setLink = (l: "up" | "down") => { (svc as any).status_.link = l; };

beforeEach(() => {
  h.procs = []; h.calls = []; h.seedFails = false;
  folder = fs.mkdtempSync(path.join(h.root, "proj-"));
  const dir = path.join(h.root, ".claude/projects", projectSlug(folder));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), '{"type":"custom-title","customTitle":"T"}\n');
  fs.rmSync(path.join(h.root, "run/watched.json"), { force: true });
  h.mcp = [UP]; h.mcpCalls = 0; h.mcpThrows = false;
  vi.stubGlobal("fetch", vi.fn(async (url: any) => {
    if (String(url).includes("/mcp")) { h.mcpCalls++; if (h.mcpThrows) return new Response("boom", { status: 500 }); const v = h.mcp.length > 1 ? h.mcp.shift() : h.mcp[0]; return new Response(JSON.stringify(v), { status: 200 }); }
    h.calls.push("host"); return new Response("{}", { status: 200 });
  }));
  svc = new Service(); (svc as any).readyPollMs = 5; (svc as any).readyTimeoutMs = 5000;   // generous: only a test that expects a timeout shortens it
});


const short = () => { (svc as any).readyTimeoutMs = 60; };
const msg = async (p: Promise<unknown>) => { try { await p; return ""; } catch (e) { return e instanceof ApiError ? `${e.status} ${e.message}` : String(e); } };

describe("watch_session waits for the session's MCP servers", () => {
  it("servers pending or failed at first, connected on the third look: it returns only then, and the session is idle", async () => {
    setLink("up");
    h.mcp = [[{ name: "claude-in-gcp", status: "pending" }], [{ name: "claude-in-gcp", status: "failed" }], UP];
    const s = await svc.watch(ID, folder);
    expect(h.mcpCalls).toBe(3); expect(s.state).toBe("idle");
  });
  it("one server that never connects: 504 naming the server and its status; the session stays watched (nothing is moved twice)", async () => {
    short(); setLink("up");
    h.mcp = [[{ name: "claude-in-gcp", status: "connected" }, { name: "kaggle", status: "failed" }]];
    expect(await msg(svc.watch(ID, folder))).toMatch(/^504 .*kaggle failed/s);
    expect(svc.list()).toMatchObject([{ sessionId: ID, state: "idle" }]);
  });
  it("claude-in-gcp itself missing from the list, or an empty list: not ready", async () => {
    short(); setLink("up");
    h.mcp = [[{ name: "modal-gpu", status: "connected" }]];
    expect(await msg(svc.watch(ID, folder))).toMatch(/^504 .*claude-in-gcp is not listed/s);
    h.mcp = [[]];
    expect(await msg(svc.watch(ID, folder))).toMatch(/^504 /);
  });
  it("claude-in-gcp present but not connected: not ready and named", async () => {
    short(); setLink("up"); h.mcp = [[{ name: "claude-in-gcp", status: "connecting" }]];
    expect(await msg(svc.watch(ID, folder))).toMatch(/^504 .*claude-in-gcp connecting/s);
  });
  it("the MCP status cannot be read at all: not ready, and the reason says so", async () => {
    short(); setLink("up"); h.mcpThrows = true;
    expect(await msg(svc.watch(ID, folder))).toMatch(/^504 .*MCP status could not be read/s);
  });
  it("calling watch again on the watched session waits again and moves nothing: it becomes ready once the servers connect", async () => {
    setLink("up"); h.mcp = [[{ name: "claude-in-gcp", status: "pending" }]]; short();
    await msg(svc.watch(ID, folder)); h.calls.length = 0;
    (svc as any).readyTimeoutMs = 5000; h.mcp = [UP];
    const s = await svc.watch(ID, folder);
    expect(s.state).toBe("idle"); expect(h.calls).toEqual([]);
  });
  it("with the VM link down, an already watched session is returned as before, without asking the MCP status", async () => {
    setLink("up"); await svc.watch(ID, folder); h.mcpCalls = 0; setLink("down");
    await svc.watch(ID, folder); expect(h.mcpCalls).toBe(0);
  });
  it("a move that fails is still a 502 and asks no MCP status", async () => {
    setLink("up"); h.seedFails = true;
    expect(await msg(svc.watch(ID, folder, "haiku", true))).toMatch(/^502 /); expect(h.mcpCalls).toBe(0);
  });
  it("the MCP status is asked only after the session is hosted (upload and host come first)", async () => {
    setLink("up"); const order: string[] = [];
    h.mcp = [UP];
    const f = (globalThis as any).fetch;
    (globalThis as any).fetch = vi.fn(async (u: any, o: any) => { order.push(String(u).includes("/mcp") ? "mcp" : "host"); return f(u, o); });
    await svc.watch(ID, folder);
    expect(order[0]).toBe("host"); expect(order.at(-1)).toBe("mcp");
  });
});

describe("watch_session lets a freshly restarted daemon settle first (live finding 2026-11-14: sessions watched within about two minutes of a restart were told their tools were disconnected)", () => {
  const settle = (ms: number, upFor: number) => { (svc as any).settleMs = ms; (svc as any).startedAt = Date.now() - upFor; };
  it("a daemon up for less than settleMs makes watch wait out the rest before it reports ready (and the answer is still the session)", async () => {
    setLink("up"); settle(300, 0);
    const t0 = Date.now(); const s = await svc.watch(ID, folder);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280); expect(s.state).toBe("idle");
  });
  it("a daemon that has been up long enough adds no delay", async () => {
    setLink("up"); settle(300, 10_000);
    const t0 = Date.now(); await svc.watch(ID, folder); expect(Date.now() - t0).toBeLessThan(250);
  });
  it("settleMs 0 disables it; a repeated call on a watched session also waits only the remainder", async () => {
    setLink("up"); settle(0, 0); const t0 = Date.now(); await svc.watch(ID, folder); expect(Date.now() - t0).toBeLessThan(250);
    settle(200, 0); const t1 = Date.now(); await svc.watch(ID, folder); expect(Date.now() - t1).toBeGreaterThanOrEqual(150);
  });
  it("the settle wait is spent after the upload and hosting and before the MCP check, so a failing move is still a fast 502", async () => {
    setLink("up"); h.seedFails = true; settle(5_000, 0);
    const t0 = Date.now(); expect(await msg(svc.watch(ID, folder, "haiku", true))).toMatch(/^502 /); expect(Date.now() - t0).toBeLessThan(1500);
  });
});
