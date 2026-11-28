// start_vm returns the sync state of the readiness wait it just ran (LCR 2026-11-14: it returned sync "down" after the
// sessions had reconnected). Cold starts and VMs that were already running both go through localSetup and waitSyncReady.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { logged } = vi.hoisted(() => ({ logged: [] as [string, any][] }));
vi.mock("./debug.js", () => ({ debug: { write: (k: string, v: any) => logged.push([k, v]), tail: () => [] } }));

import { Service, ApiError } from "./service.js";
import { summaryFromReadiness, type SyncReadiness } from "./sync.js";
const P = Service.prototype as any;

const ready = (conflicts = 0): SyncReadiness => ({ ready: true, total: 30, waiting: [], halted: [], stale: [], conflicts });
const notReady: SyncReadiness = { ready: false, total: 30, waiting: ["a", "b"], halted: [], stale: [], conflicts: 0 };

// A stand-in Service: the VM and the sync steps are recorders; the status starts with the stale "down" that the poll loop left behind.
function fake(opts: { start: "created" | "started" | "resized" | "unchanged"; state: string; wait: SyncReadiness }) {
  const calls: string[] = [];
  const self: any = {
    calls,
    claudeRows: () => [],
    isPerch: () => false,
    provisioned: true,
    status_: { vm: { state: "stopped", compute: null, name: "v", zone: "z" }, link: "down", sync: { state: "down", conflicts: 0, detail: "beta polling error" } },
    vm: {
      start: async () => { calls.push("vm.start"); return opts.start; },
      describe: async () => { calls.push("vm.describe"); return { state: opts.state, compute: "ec2-medium", ip: "10.0.0.1" }; },
    },
    ensureProvisioned: async () => { calls.push("ensureProvisioned"); },
    localSetup: async (reason: string) => { calls.push(`localSetup:${reason}`); return { state: "ok", conflicts: 0 }; },
    waitSyncReady: async () => { calls.push("waitSyncReady"); return opts.wait; },
    link: { bounce: () => calls.push("link.bounce"), start: () => calls.push("link.start") },
  };
  return self;
}

beforeEach(() => { logged.length = 0; });

describe("start_vm: the sync it returns is the readiness the wait just reached", () => {
  it("VM already running after the start call: still runs localSetup and the readiness wait, and returns the ready state, not the stale down", async () => {
    const f = fake({ start: "unchanged", state: "running", wait: ready() });
    const st = await P.startVmNow.call(f, "ec2-medium", false);
    expect(f.calls).toEqual(["vm.start", "vm.describe", "ensureProvisioned", "localSetup:start_vm", "waitSyncReady", "link.bounce", "link.start"]);
    expect(st.sync).toEqual({ state: "ok", conflicts: 0, detail: "" });
  });
  it("cold start (a VM created by this call): marks the daemon unprovisioned, then goes through localSetup and the wait before returning", async () => {
    const f = fake({ start: "created", state: "running", wait: ready() });
    await P.startVmNow.call(f, "ec2-medium", false);
    expect(f.provisioned).toBe(false);
    expect(f.calls.indexOf("localSetup:start_vm")).toBeLessThan(f.calls.indexOf("waitSyncReady"));
  });
  it("a plain restart of an existing VM keeps the provisioned state, and still runs the wait", async () => {
    const f = fake({ start: "started", state: "running", wait: ready() });
    await P.startVmNow.call(f, "ec2-medium", false);
    expect(f.provisioned).toBe(true);
    expect(f.calls).toContain("waitSyncReady");
  });
  it("ready with conflicts is reported as conflicts, with the count", async () => {
    const f = fake({ start: "unchanged", state: "running", wait: ready(2) });
    const st = await P.startVmNow.call(f, "ec2-medium", false);
    expect(st.sync).toMatchObject({ state: "conflicts", conflicts: 2 });
  });
  it("not ready after the wait: throws 504 and the returned sync is down, naming the waiting sessions", async () => {
    const f = fake({ start: "unchanged", state: "running", wait: notReady });
    const err = await P.startVmNow.call(f, "ec2-medium", false).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(504);
    expect(f.status_.sync).toMatchObject({ state: "down" });
    expect(f.status_.sync.detail).toMatch(/2 of 30 sessions/);
  });
  it("the returned sync never comes from before the wait: the stale down is overwritten on success", async () => {
    const f = fake({ start: "unchanged", state: "running", wait: ready() });
    expect(f.status_.sync.state).toBe("down");
    const st = await P.startVmNow.call(f, "ec2-medium", false);
    expect(st.sync.state).not.toBe("down");
  });
});

describe("summaryFromReadiness (pure)", () => {
  it("empty list is not ready: down with a clear detail, not ok", () => {
    expect(summaryFromReadiness({ ready: false, total: 0, waiting: [], halted: [], stale: [], conflicts: 0 })).toMatchObject({ state: "down", detail: "not ready" });
  });
  it("halted sessions make it down and say so", () => {
    expect(summaryFromReadiness({ ready: false, total: 3, waiting: [], halted: ["x"], stale: [], conflicts: 0 }).detail).toBe("1 halted");
  });
  it("ready with zero conflicts is ok", () => {
    expect(summaryFromReadiness(ready(0))).toEqual({ state: "ok", conflicts: 0, detail: "" });
  });
});
