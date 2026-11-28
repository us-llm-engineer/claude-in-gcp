// The hand-off is the one place this tool kills something. These cases pin who may be stopped, when, and what happens if hosting then fails.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ procs: [] as any[], calls: [] as string[], seedFails: false, root: "" }));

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

const code = async (p: Promise<unknown>) => { try { await p; return 0; } catch (e) { return e instanceof ApiError ? e.status : -1; } };
const setLink = (l: "up" | "down") => { (svc as any).status_.link = l; };

beforeEach(() => {
  h.procs = []; h.calls = []; h.seedFails = false;
  folder = fs.mkdtempSync(path.join(h.root, "proj-"));
  const dir = path.join(h.root, ".claude/projects", projectSlug(folder));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), '{"type":"custom-title","customTitle":"T"}\n');
  fs.rmSync(path.join(h.root, "run/watched.json"), { force: true });
  svc = new Service();
  vi.stubGlobal("fetch", vi.fn(async (url: any) => {
    if (String(url).includes("/mcp")) return new Response(JSON.stringify([{ name: "claude-in-gcp", status: "connected" }]), { status: 200 });   // the readiness wait of watch
    h.calls.push("host"); return new Response("{}", { status: 200 });
  }));
});

const running = () => { h.procs = [{ pid: 7, procStart: "1", sessionId: ID, name: "T", status: "busy", cwd: folder }]; };

describe("adding a session", () => {
  it("a running session without confirmation is refused and left alone", async () => {
    running(); setLink("up");
    expect(await code(svc.watch(ID, folder))).toBe(409);
    expect(h.calls).toEqual([]);
    expect(svc.list()).toEqual([]);
  });
  it("even with confirmation, a session is never stopped when the VM is not connected", async () => {
    running(); setLink("down");
    expect(await code(svc.watch(ID, folder, "haiku", true))).toBe(503);
    expect(h.calls).toEqual([]);
    expect(svc.list()).toEqual([]);
  });
  it("right after a daemon restart the VM link needs seconds: watch waits for it (live finding 2026-11-14: it failed in 1 s with 'not connected' while the link came up moments later) and then moves the session", async () => {
    setLink("down"); (svc as any).linkWaitMs = 3000; (svc as any).linkPollMs = 20;
    setTimeout(() => setLink("up"), 100);
    const t0 = Date.now(); const s = await svc.watch(ID, folder);
    expect(s.state).toBe("idle"); expect(Date.now() - t0).toBeGreaterThanOrEqual(90); expect(h.calls).toContain("host");
  });
  it("the link wait is bounded: a link that never comes up still refuses with 503, nothing moved or stopped", async () => {
    running(); setLink("down"); (svc as any).linkWaitMs = 150; (svc as any).linkPollMs = 20;
    const t0 = Date.now();
    expect(await code(svc.watch(ID, folder, "haiku", true))).toBe(503);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140); expect(h.calls).toEqual([]); expect(svc.list()).toEqual([]);
  });
  it("confirmed and connected: stops first, then copies, then hosts", async () => {
    running(); setLink("up");
    const s = await svc.watch(ID, folder, "haiku", true);
    expect(h.calls).toEqual([`shutdown:${ID}`, "seed", "sync", "host"]);
    expect(s.state).toBe("idle");
  });
  it("a session that is not running is moved without any shutdown", async () => {
    setLink("up");
    await svc.watch(ID, folder);
    expect(h.calls.some((c) => c.startsWith("shutdown"))).toBe(false);
  });
  it("adding twice does not stop anything or start a second copy", async () => {
    setLink("up");
    await svc.watch(ID, folder);
    h.calls.length = 0;
    running();
    await svc.watch(ID, folder, "haiku", true);
    expect(h.calls).toEqual([]);
  });
  it("if hosting fails after the stop, the session is recorded as failed and not lost", async () => {
    running(); setLink("up"); h.seedFails = true;
    expect(await code(svc.watch(ID, folder, "haiku", true))).toBe(502);
    expect(svc.list()).toMatchObject([{ sessionId: ID, state: "error", error: "rsync failed" }]);
  });
  it.each([["../x"], ["not-a-uuid"], [""]])("refuses the session id %j before touching anything", async (bad) => {
    setLink("up");
    expect(await code(svc.watch(bad, folder, "haiku", true))).toBe(400);
    expect(h.calls).toEqual([]);
  });
  it("a failed move can be repeated: it runs again, and search offers it again", async () => {
    setLink("up");
    h.seedFails = true;
    expect(await code(svc.watch(ID, folder))).toBe(502);
    expect(svc.search(folder).sessions.find((x: any) => x.sessionId === ID)?.watched).toBe(false);
    h.seedFails = false;
    h.calls.length = 0;
    const row = await svc.watch(ID, folder);
    expect(row.state).toBe("idle");
    expect(h.calls).toEqual(expect.arrayContaining(["seed", "sync", "host"]));
    expect(svc.list().filter((x: any) => x.sessionId === ID).length).toBe(1);
  });
  it("refuses a folder outside home before touching anything", async () => {
    running(); setLink("up");
    expect(await code(svc.watch(ID, os.tmpdir(), "haiku", true))).toBe(400);
    expect(h.calls).toEqual([]);
  });
  it("refuses a session that is not in that folder", async () => {
    setLink("up");
    expect(await code(svc.watch("99999999-2222-3333-4444-555555555555", folder))).toBe(404);
    expect(h.calls).toEqual([]);
  });
});
