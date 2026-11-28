import { describe, expect, it } from "vitest";

// Retry cap: three consecutive failing checks pause everything; a wake starts over.
import { failingSessions, needsResume, SyncGuard, SYNC_MAX_FAILED_CHECKS } from "./sync.js";

// LCR case 4 (2026-11-14): after a daemon restart the in-memory guard is not idle, but mutagen still has the sessions paused; a wake must resume them.
describe("a wake resumes paused sync whatever the in-memory guard says", () => {
  const pausedList = [{ name: "a", paused: true }, { name: "b", paused: false }];
  const runningList = [{ name: "a", paused: false }];
  it("resumes when mutagen reports a paused session, even with the guard not idle (restart case)", () => {
    expect(needsResume(false, pausedList)).toBe(true);
  });
  it("resumes when the guard itself paused sync, even if the listing is empty", () => {
    expect(needsResume(true, [])).toBe(true);
  });
  it("does nothing when nothing is paused and the guard is not idle", () => {
    expect(needsResume(false, runningList)).toBe(false);
    expect(needsResume(false, [])).toBe(false);
    expect(needsResume(false, null as any)).toBe(false);
  });
});

// A stopped VM is not a failure: a guard reset starts the count over and keeps idle as it was.
describe("the guard reset while the VM is down", () => {
  const connecting = [{ name: "a", status: "connecting-beta", paused: false }];
  it("reset clears the count without un-pausing the guard", () => {
    const g = new SyncGuard();
    g.observe(connecting); g.observe(connecting);
    g.reset();
    expect(g.failed).toBe(0);
    expect(g.observe(connecting)).toBe("none");
    expect(g.idle).toBe(false);
  });
});
describe("the sync retry cap", () => {
  const connecting = [{ name: "a", status: "connecting-beta", paused: false }];
  const healthy = [{ name: "a", status: "watching", paused: false }];
  const paused = [{ name: "a", status: "disconnected", paused: true, lastError: "x" }];
  it("counts only unpaused sessions that fail to connect", () => {
    expect(failingSessions(connecting)).toEqual(["a"]);
    expect(failingSessions([{ name: "b", status: "watching", paused: false, lastError: "ssh: exit 255" }])).toEqual(["b"]);
    expect(failingSessions(healthy)).toEqual([]);
    expect(failingSessions(paused)).toEqual([]);
    expect(failingSessions(null as any)).toEqual([]);
  });
  it("pauses on exactly the third consecutive failing check, once", () => {
    const g = new SyncGuard();
    expect(SYNC_MAX_FAILED_CHECKS).toBe(3);
    expect([g.observe(connecting), g.observe(connecting), g.observe(connecting)]).toEqual(["none", "none", "pause"]);
    expect(g.idle).toBe(true);
    expect(g.observe(connecting)).toBe("none");
  });
  it("a healthy check in between resets the count", () => {
    const g = new SyncGuard();
    g.observe(connecting); g.observe(connecting); g.observe(healthy);
    expect([g.observe(connecting), g.observe(connecting)]).toEqual(["none", "none"]);
    expect(g.observe(connecting)).toBe("pause");
  });
  it("a wake ends the idle and allows three more tries", () => {
    const g = new SyncGuard();
    g.observe(connecting); g.observe(connecting); g.observe(connecting);
    g.wake();
    expect(g.idle).toBe(false);
    expect([g.observe(connecting), g.observe(connecting), g.observe(connecting)]).toEqual(["none", "none", "pause"]);
  });
});

// a stopped VM must not leave sessions retrying forever.
import { shouldPauseForStoppedVm, WATCH_ARGS } from "./sync.js";
describe("sessions are paused while the VM is down", () => {
  const live = [{ name: "a", paused: false }, { name: "b", paused: true }];
  const allPaused = [{ name: "a", paused: true }];
  it.each(["stopped", "absent"])("pauses unpaused sessions when the VM is %s", (st) => {
    expect(shouldPauseForStoppedVm(st, live)).toBe(true);
  });
  it.each(["running", "starting", "unknown"])("never pauses on VM state %s (a start in progress or a failed describe is not 'down')", (st) => {
    expect(shouldPauseForStoppedVm(st, live)).toBe(false);
  });
  it("does nothing when everything is already paused or the list is empty or broken", () => {
    expect(shouldPauseForStoppedVm("stopped", allPaused)).toBe(false);
    expect(shouldPauseForStoppedVm("stopped", [])).toBe(false);
    expect(shouldPauseForStoppedVm("stopped", null as any)).toBe(false);
  });
  it("a session with no paused field counts as unpaused (mutagen omits false in some templates)", () => {
    expect(shouldPauseForStoppedVm("stopped", [{ name: "x" }])).toBe(true);
  });
  it("new sessions rescan the local side every 60 s, not mutagen's 10 s default", () => {
    expect(WATCH_ARGS).toEqual(["--watch-polling-interval-alpha=60"]);
  });
});

import { needsWatchUpgrade } from "./sync.js";
describe("sessions made before the 60 s rescan are recreated on the next set-up", () => {
  it("a session on mutagen's default (field omitted) is upgraded", () => {
    expect(needsWatchUpgrade({ alpha: { watch: {} } })).toBe(true);
    expect(needsWatchUpgrade({ alpha: {} })).toBe(true);
    expect(needsWatchUpgrade({})).toBe(true);
  });
  it("a session with another interval is upgraded; one with 60 s is left alone", () => {
    expect(needsWatchUpgrade({ alpha: { watch: { pollingInterval: 10 } } })).toBe(true);
    expect(needsWatchUpgrade({ alpha: { watch: { pollingInterval: 60 } } })).toBe(false);
  });
  it("only the local (alpha) side decides: a 60 s beta does not hide a 10 s alpha", () => {
    expect(needsWatchUpgrade({ alpha: { watch: {} }, beta: { watch: { pollingInterval: 60 } } })).toBe(true);
  });
});
