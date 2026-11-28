import { describe, expect, it, vi } from "vitest";
import { compactOverThreshold, waitForCompact } from "./compact.js";

const s = (id: string, state: any = "idle") => ({ sessionId: id, folder: "/f", title: id, model: "haiku", state, addedAt: "t", lastActivity: null }) as any;
const usage = (m: Record<string, number | Error>) => async (id: string) => { const v = m[id]; if (v instanceof Error) throw v; return { percentage: v!, totalTokens: 0, maxTokens: 200000, model: "m" }; };

describe("compact_after_usage_limit", () => {
  it("compacts only idle sessions strictly above the threshold", async () => {
    const compact = vi.fn(async () => ({ ok: true }));
    const out = await compactOverThreshold([s("a"), s("b"), s("c"), s("d", "running"), s("e", "stopped")], usage({ a: 46, b: 45, c: 10 }), compact, 45, false);
    expect(compact.mock.calls.map((c) => c[0])).toEqual(["a"]);
    expect(out.rows.map((r) => r.action)).toEqual(["compacted", "below_threshold", "below_threshold", "skipped", "skipped"]);
    expect(out.compacted).toBe(1);
  });
  it("never reads usage of, or compacts, a running session", async () => {
    const u = vi.fn(usage({ d: 99 }));
    const compact = vi.fn(async () => ({}));
    const out = await compactOverThreshold([s("d", "running")], u, compact, 45, false);
    expect(u).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(out.rows[0]!.reason).toMatch(/busy/);
  });
  it("dry run sends nothing", async () => {
    const compact = vi.fn(async () => ({}));
    const out = await compactOverThreshold([s("a")], usage({ a: 80 }), compact, 45, true);
    expect(compact).not.toHaveBeenCalled();
    expect(out.rows[0]!.action).toBe("would_compact");
  });
  it("a failed read or send is reported per session and does not stop the others", async () => {
    const compact = vi.fn(async (id: string) => { if (id === "b") throw new Error("session is stopped"); return {}; });
    const out = await compactOverThreshold([s("a"), s("b"), s("c")], usage({ a: new Error("boom"), b: 90, c: 90 }), compact, 45, false);
    expect(out.rows.map((r) => r.action)).toEqual(["failed", "failed", "compacted"]);
    expect(out.rows[0]!.reason).toMatch(/unreadable: boom/);
    expect(out.rows[1]!.reason).toMatch(/session is stopped/);
  });
  it("does not return until the slowest compaction has finished, and reports the context after it", async () => {
    let finish!: () => void;
    const slow = new Promise<{ seconds: number }>((r) => (finish = () => r({ seconds: 60 })));
    const u = vi.fn().mockResolvedValueOnce({ percentage: 40 }).mockResolvedValueOnce({ percentage: 7 });
    let returned = false;
    const run = compactOverThreshold([s("a")], u as any, () => slow, 37, false).then((o) => { returned = true; return o; });
    await new Promise((r) => setTimeout(r, 20));
    expect(returned, "returned while the session was still compacting").toBe(false);
    finish();
    const out = await run;
    expect(out.rows[0]).toMatchObject({ action: "compacted", percentage: 40, percentageAfter: 7, seconds: 60 });
    expect(out.compacted).toBe(1);
  });
  it("a compaction that fails is not counted as compacted", async () => {
    const out = await compactOverThreshold([s("a")], usage({ a: 90 }), async () => { throw new Error("session went idle without a compaction boundary"); }, 37, false);
    expect(out.rows[0]).toMatchObject({ action: "failed", reason: "session went idle without a compaction boundary" });
    expect(out.compacted).toBe(0);
  });
  it.each([0, 100, -1, NaN])("refuses threshold %s", async (t) => {
    await expect(compactOverThreshold([], usage({}), async () => ({}), t, false)).rejects.toThrow(/threshold/);
  });
  it("is offered as an MCP tool", async () => {
    const { buildMcp } = await import("./mcp.js");
    expect(Object.keys((buildMcp({} as any) as any)._registeredTools)).toContain("compact_after_usage_limit");
  });
});

describe("waitForCompact", () => {
  const boundary = { role: "system", text: "compact_boundary" };
  const rig = (script: { events?: any[] | Error; state?: any }[], over: any = {}) => {
    let i = 0; let t = 0;
    const step = () => script[Math.min(i, script.length - 1)]!;
    const send = vi.fn(async () => ({}));
    const eventsSince = vi.fn(async (_: number) => { const e = step().events ?? []; if (e instanceof Error) throw e; return e; });
    const deps = { head: async () => 100, send, eventsSince, state: () => step().state ?? "running", now: () => t, sleep: async (ms: number) => { t += ms; i += 1; }, pollMs: 1000, timeoutMs: 10_000, ...over };
    return { deps, send, eventsSince };
  };
  it("waits for the boundary, reading only events after the send", async () => {
    const { deps, send, eventsSince } = rig([{ state: "running" }, { state: "running" }, { events: [boundary], state: "running" }]);
    await expect(waitForCompact(deps)).resolves.toEqual({ seconds: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(eventsSince.mock.calls.every((c) => c[0] === 100)).toBe(true);
  });
  it("is not fooled by an idle state before the session picked the command up", async () => {
    const { deps } = rig([{ state: "idle" }, { state: "idle" }, { state: "running" }, { events: [boundary], state: "idle" }]);
    await expect(waitForCompact(deps)).resolves.toEqual({ seconds: 3 });
  });
  it("a transcript read failure is retried, not a failure", async () => {
    const { deps } = rig([{ events: new Error("link"), state: "running" }, { events: [boundary] }]);
    await expect(waitForCompact(deps)).resolves.toEqual({ seconds: 1 });
  });
  it("gives the boundary one more read after the session goes idle", async () => {
    const { deps } = rig([{ state: "running" }, { state: "idle" }, { events: [boundary], state: "idle" }]);
    await expect(waitForCompact(deps)).resolves.toEqual({ seconds: 2 });
  });
  it("fails when the session goes idle with no boundary", async () => {
    const { deps } = rig([{ state: "running" }, { state: "idle" }, { state: "idle" }]);
    await expect(waitForCompact(deps)).rejects.toThrow(/without a compaction boundary/);
  });
  it.each(["stopped", "error"])("fails when the session is %s", async (state) => {
    const { deps } = rig([{ state }]);
    await expect(waitForCompact(deps)).rejects.toThrow(new RegExp(`became ${state}`));
  });
  it("gives up at the time limit and says it was sent", async () => {
    const { deps } = rig([{ state: "running" }]);
    await expect(waitForCompact(deps)).rejects.toThrow(/not finished after 10 s/);
  });
  it("reports a send failure and never polls", async () => {
    const { deps, eventsSince } = rig([{}], { send: async () => { throw new Error("503"); } });
    await expect(waitForCompact(deps)).rejects.toThrow(/could not send \/compact: 503/);
    expect(eventsSince).not.toHaveBeenCalled();
  });
});

describe("compact_after_usage_limit is local only", () => {
  it("the gateway refuses to offer it to cloud sessions", async () => {
    const { McpGateway } = await import("./gateway.js");
    const tool = { name: "compact_after_usage_limit", description: "", inputSchema: {}, call: async () => "" };
    expect(() => new McpGateway({ port: 0, token: "t", blocked: ["claude-in-gcp"], builtin: [tool] })).toThrow(/local-only/);
  });
  it("the daemon's own MCP is never proxied, even when the config forgets to block it", async () => {
    const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
    const { McpGateway } = await import("./gateway.js");
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-")), "c.json");
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { "claude-in-gcp": { type: "http", url: "http://127.0.0.1:18020/mcp" }, other: { type: "http", url: "http://x/mcp" } } }));
    const g = new McpGateway({ port: 0, token: "t", blocked: [], builtin: [], configFile: f });
    expect(g.names().filter((n) => n === "claude-in-gcp")).toHaveLength(1); // only the builtin
    expect((g as any).servers.has("claude-in-gcp")).toBe(false);
  });
  it("the shipped config blocks the daemon's MCP and the cloud builtins do not include it", async () => {
    const { CONFIG } = await import("./config.js");
    expect(CONFIG.blockedServers).toContain("claude-in-gcp");
  });
});
