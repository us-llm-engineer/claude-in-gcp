// The daemon's side of the git gate switch: only a REST call (a human, the Web UI) turns the gate on or off; the 20 s sweep pushes; an MCP tool never touches it.
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Service } from "./service.js";

const P = Service.prototype as any;
const fakeGate = () => ({ enable: vi.fn(), disable: vi.fn(), tick: vi.fn(async () => ({ action: "pushed" })), settle: vi.fn(async () => {}), status: vi.fn(() => ({ enabled: true, pushed: true })) });

describe("switching the gate", () => {
  it("on: enables, pushes at once, waits for the git config rewrite and returns the status with the tick's outcome", async () => {
    const g = fakeGate(), f = { gate: g }; const r = await P.gateSet.call(f, true);
    expect(g.enable).toHaveBeenCalledOnce(); expect(g.disable).not.toHaveBeenCalled(); expect(g.tick).toHaveBeenCalledOnce(); expect(g.settle).toHaveBeenCalled(); expect(r).toMatchObject({ enabled: true, tick: { action: "pushed" } });
  });
  it("off: disables and waits for the rewrite, without pushing anything", async () => {
    const g = fakeGate(), f = { gate: g }; await P.gateSet.call(f, false); expect(g.disable).toHaveBeenCalledOnce(); expect(g.enable).not.toHaveBeenCalled(); expect(g.tick).not.toHaveBeenCalled(); expect(g.settle).toHaveBeenCalled();
  });
  it("status passes the gate's status through", () => { const g = fakeGate(); expect(P.gateStatus.call({ gate: g })).toEqual({ enabled: true, pushed: true }); });
  it("the sweep tick never throws, even when the gate does", async () => {
    const g = fakeGate(); g.tick.mockRejectedValue(new Error("boom")); await expect(P.gateTick.call({ gate: g })).resolves.toBeUndefined();
  });
});

describe("nothing an agent can call reaches the switch", () => {
  const src = (f: string) => fs.readFileSync(path.join(import.meta.dirname, f), "utf8");
  it("no MCP tool, gateway tool or session prompt path mentions the gate; the REST routes do", () => {
    for (const f of ["mcp.ts", "gateway.ts", "comm.ts"]) expect(src(f), f).not.toMatch(/gateSet|git-gate|gitgate/i);
    expect(src("main.ts")).toMatch(/\/api\/git-gate\/enable/); expect(src("main.ts")).toMatch(/\/api\/git-gate\/disable/);
  });
  it("the sweep timer calls gateTick, and the gate is built with the VM-link check, the REST-only switch and the container folder under the home", () => {
    const s = src("service.ts"); expect(s).toMatch(/setInterval\(\(\) => void this\.gateTick\(\), 20_000\)/); expect(s).toMatch(/containerDir: path\.posix\.join\(HOME, "\.cgcp", "git-gate"\)/); expect(s).toMatch(/linkUp: \(\) => this\.status_\.link === "up"/);
  });
});
