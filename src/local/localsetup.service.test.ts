// localSetup: the local half of every VM start ("The start_vm should run it ... integrate local set-up inside start_vm";
// LCR case 4: a daemon restart left the mutagen sessions paused, and start_vm's guard-gated wake skipped the resume).
import { describe, it, expect, vi, beforeEach } from "vitest";

const { calls, fail, rec, logged, lists } = vi.hoisted(() => {
  const calls: string[] = []; const fail = new Set<string>(); const logged: [string, any][] = [];
  const rec = (name: string) => async () => { calls.push(name); if (fail.has(name)) throw new Error(`${name} failed`); };
  const lists: any[][] = [];
  return { calls, fail, rec, logged, lists };
});
vi.mock("./sync.js", async (orig) => ({
  ...(await orig<typeof import("./sync.js")>()),
  ensureMutagenDaemon: rec("mutagen_daemon"),
  resumeAllSync: rec("resume"),
  syncHomeConfig: rec("home_config"),
  syncStatus: async () => { calls.push("status"); return { state: "ok", conflicts: 0, detail: "" }; },
  listSyncSessions: async () => (lists.length > 1 ? lists.shift()! : lists[0] ?? []),
  terminateSyncSessions: async (n: string[]) => { calls.push(`terminate:${n.join(",")}`); },
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFile: (cmd: string, args: string[], cb: () => void) => { calls.push(`${cmd} ${args.join(" ")}`); cb(); },
}));
vi.mock("./debug.js", () => ({ debug: { write: (k: string, v: any) => logged.push([k, v]), tail: () => [] } }));

import { Service } from "./service.js";
import { SyncGuard, syncReadiness } from "./sync.js";
const P = Service.prototype as any;
const fake = (idle = false) => {
  const g = new SyncGuard(); if (idle) { g.observe([{ lastError: "x" }]); g.observe([{ lastError: "x" }]); g.observe([{ lastError: "x" }]); }
  return { syncGuard: g, restoreSyncs: async () => { calls.push("projects"); if (fail.has("projects")) throw new Error("projects failed"); } };
};

beforeEach(() => { calls.length = 0; fail.clear(); logged.length = 0; lists.length = 0; });

describe("localSetup: the whole local half of a VM start", () => {
  it("runs every step in order: mutagen daemon, resume, home config, project syncs, shares, then reads the sync status", async () => {
    const s = await P.localSetup.call(fake(), "start_vm");
    expect(calls).toEqual(["mutagen_daemon", "resume", "home_config", "projects", "systemctl --user reset-failed cloud-shares.service", "systemctl --user start cloud-shares.service", "status"]);
    expect(s).toMatchObject({ state: "ok" });
    expect(logged.find(([k]) => k === "local_setup")?.[1]).toMatchObject({ reason: "start_vm", sync: "ok" });
  });
  it("resumes even when the in-memory guard is NOT idle (the case 4 restart: the guard was lost, the sessions stayed paused)", async () => {
    const f = fake(false); expect(f.syncGuard.idle).toBe(false);
    await P.localSetup.call(f, "daemon_start");
    expect(calls).toContain("resume");
  });
  it("wakes an idle guard, so its count starts over", async () => {
    const f = fake(true); expect(f.syncGuard.idle).toBe(true);
    await P.localSetup.call(f, "start_vm");
    expect(f.syncGuard.idle).toBe(false);
  });
  it("the wake gives the resumed sessions a grace window: failing checks right after the setup do not pause sync again (09:53 regression)", async () => {
    const f = fake(true); const t0 = Date.now();
    await P.localSetup.call(f, "start_vm");
    const connecting = [{ name: "s", status: "connecting" }];
    for (const dt of [20_000, 40_000, 60_000, 120_000]) expect(f.syncGuard.observe(connecting, t0 + dt)).toBe("none");
    expect(f.syncGuard.idle).toBe(false);
    const late = t0 + 6 * 60_000;   // after the grace the guard counts again: three failing checks pause
    f.syncGuard.observe(connecting, late); f.syncGuard.observe(connecting, late + 20_000);
    expect(f.syncGuard.observe(connecting, late + 40_000)).toBe("pause");
  });
  it("a failing step is logged and the later steps still run; localSetup never throws", async () => {
    fail.add("mutagen_daemon"); fail.add("projects");
    await expect(P.localSetup.call(fake(), "start_vm")).resolves.toBeTruthy();
    expect(calls).toEqual(expect.arrayContaining(["resume", "home_config", "systemctl --user start cloud-shares.service", "status"]));
    const errs = logged.filter(([k]) => k === "local_setup_error").map(([, v]) => v.step);
    expect(errs).toEqual(["mutagen_daemon", "projects"]);
  });
});

const ok = (name: string, extra: any = {}) => ({ name, status: "watching", paused: false, alpha: { connected: true, path: `/local/${name}` }, beta: { connected: true }, successfulCycles: 1, ...extra });
const exists = (p: string) => !p.includes("gone");

describe("syncReadiness: is the file sync set up (start_vm returns only then)", () => {
  it("all connected, not paused, one cycle done: ready", () => { expect(syncReadiness([ok("a"), ok("b")], exists)).toMatchObject({ ready: true, total: 2, waiting: [], halted: [], stale: [] }); });
  it("a session still connecting (one side not connected) or with no finished cycle is waiting", () => {
    const r = syncReadiness([ok("a"), ok("b", { beta: { connected: false } }), ok("c", { successfulCycles: 0 })], exists);
    expect(r.ready).toBe(false); expect(r.waiting).toEqual(["b", "c"]);
  });
  it("paused or erroring is not ready", () => { expect(syncReadiness([ok("a", { paused: true }), ok("b", { lastError: "x" })], exists).waiting).toEqual(["a", "b"]); });
  it("halted with the local root gone is stale (listed apart) and does not block", () => {
    const r = syncReadiness([ok("a"), ok("dead", { status: "halted-on-root-deletion", alpha: { connected: true, path: "/local/gone/memory" } })], exists);
    expect(r).toMatchObject({ ready: true, stale: ["dead"], halted: [] });
  });
  it("halted with the local root present needs a person: not ready", () => {
    const r = syncReadiness([ok("h", { status: "halted-on-root-emptied" })], exists);
    expect(r).toMatchObject({ ready: false, halted: ["h"], stale: [] });
  });
  it("conflicts are counted but do not block", () => { expect(syncReadiness([ok("a", { conflicts: [{}, {}] })], exists)).toMatchObject({ ready: true, conflicts: 2 }); });
  it("an unreadable list is not ready", () => { expect(syncReadiness(null as any).ready).toBe(false); });
});

describe("waitSyncReady: start_vm waits for the sync", () => {
  it("terminates stale sessions once, then returns ready when every session has connected", async () => {
    lists.push([ok("a", { beta: { connected: false } }), ok("dead", { status: "halted-on-root-deletion", alpha: { path: "/nonexistent/gone" } })], [ok("a")]);
    const r = await P.waitSyncReady.call({}, 5_000, 1);
    expect(r.ready).toBe(true); expect(calls).toContain("terminate:dead");
    expect(logged.find(([k]) => k === "sync_ready")?.[1]).toMatchObject({ ready: true });
  });
  it("gives up at the timeout and returns not ready (start_vm then fails loudly)", async () => {
    lists.push([ok("a", { beta: { connected: false } })]);
    const r = await P.waitSyncReady.call({}, 30, 5);
    expect(r).toMatchObject({ ready: false, waiting: ["a"] });
  });
  it("resumes once more when a session is paused", async () => {
    lists.push([ok("a", { paused: true })], [ok("a")]);
    const r = await P.waitSyncReady.call({}, 5_000, 1);
    expect(r.ready).toBe(true); expect(calls).toContain("resume");
  });
});
