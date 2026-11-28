import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isFailure, makeDebugLog, parseWhen, queryLog, sectionOf, type LogLine } from "./debuglog.js";
import { relayFailureDetail } from "../local/peers.js";
import { traceOf } from "../local/gateway.js";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-log-"));
const l = (s: number, event: string, f: Record<string, unknown> = {}): LogLine => ({ ts: new Date(Date.UTC(2026, 10, 9, 1, 0, s)).toISOString(), event, ...f });

describe("sections", () => {
  it.each([["link", "link"], ["vm_start", "link"], ["sync_restored", "link"], ["agentd_start", "link"], ["gateway_call", "gateway"], ["gateway_connect_failed", "gateway"], ["relay", "relay"], ["state", "session"], ["session_alert", "session"], ["runner_start", "session"], ["move_stage", "move"], ["mcp_result", "mcp"], ["mcp_tool", "mcp"], ["whatever", "other"]])("%s belongs to %s", (e, s) => expect(sectionOf(e)).toBe(s));

  it("a noisy section rotating does not evict another section's history", () => {
    const f = path.join(dir(), "d.jsonl");
    const log = makeDebugLog(f, 200);
    log.write("relay", { session: "aaaaaaaa", to: "x" });
    for (let i = 0; i < 200; i++) log.write("gateway_connect_failed", { server: "s", error: "e".repeat(50) });
    expect(fs.readFileSync(path.join(path.dirname(f), "d.relay.jsonl"), "utf8")).toContain('"to":"x"');
    expect(log.tail(5000).some((x) => x.includes('"relay"'))).toBe(true);
  });

  it("tail merges sections, rotated files and the old single file in time order", () => {
    const d = dir();
    const f = path.join(d, "d.jsonl");
    const row = (s: number, e: string) => JSON.stringify({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString(), event: e });
    fs.writeFileSync(f, `${row(3, "old")}\n`);
    fs.writeFileSync(path.join(d, "d.link.jsonl.1"), `${row(1, "link")}\n`);
    fs.writeFileSync(path.join(d, "d.relay.jsonl"), `${row(2, "relay")}\n`);
    expect(makeDebugLog(f).tail(10).map((x) => JSON.parse(x).event)).toEqual(["link", "relay", "old"]);
    expect(makeDebugLog(f).tail(1).map((x) => JSON.parse(x).event)).toEqual(["old"]);
  });

  it("still scrubs a credential in the section files", () => {
    const f = path.join(dir(), "d.jsonl");
    const log = makeDebugLog(f);
    log.write("relay", { token: "abc", detail: "Bearer abcdefgh" });
    const text = log.tail(1)[0]!;
    expect(text).not.toContain("abc\"");
    expect(text).not.toContain("abcdefgh");
  });
});

describe("queryLog", () => {
  const names = (id: string) => ({ aaaaaaaa: "adjust-coder-7" } as Record<string, string>)[id];
  const lines = [
    l(1, "state", { session: "aaaaaaaa", from: "idle", to: "running" }),
    l(2, "state", { session: "bbbbbbbb", from: "idle", to: "running" }),
    l(3, "relay", { session: "aaaaaaaa", to: "lcr", delivered: false, detail: "limit", trace: "t1" }),
    l(4, "mcp_result", { session: "aaaaaaaa", tool: "send_message", ok: true, trace: "t1" }),
    l(5, "link", { from: "up", to: "down" }),
    l(6, "gateway_call", { session: "bbbbbbbb", server: "kaggle", tool: "search", ok: false, error: "boom" }),
  ];

  it("a full id and an 8-character id select the same session, and names are shown", () => {
    const short = queryLog(lines, { session: "aaaaaaaa" }, names);
    expect(short.lines.map((x) => x.ts)).toEqual(queryLog(lines, { session: "aaaaaaaa-0983-46b8" }, names).lines.map((x) => x.ts));
    expect(short.lines).toHaveLength(3);
    expect(short.lines.every((x) => x.name === "adjust-coder-7")).toBe(true);
  });

  it("filters each field on its own", () => {
    expect(queryLog(lines, { section: ["relay"] }).lines.map((x) => x.event)).toEqual(["relay"]);
    expect(queryLog(lines, { section: ["relay", "link"] }).lines).toHaveLength(2);
    expect(queryLog(lines, { event: "gateway" }).lines).toHaveLength(1);
    expect(queryLog(lines, { server: "kaggle" }).lines).toHaveLength(1);
    expect(queryLog(lines, { tool: "send" }).lines).toHaveLength(1);
    expect(queryLog(lines, { text: "BOOM" }).lines).toHaveLength(1);
    expect(queryLog(lines, { trace: "t1" }).lines.map((x) => x.event)).toEqual(["relay", "mcp_result"]);
  });

  it("errors_only keeps refusals, failed calls and a lost link, not successes or a link coming up", () => {
    const up = l(7, "link", { from: "down", to: "up" });
    expect(queryLog([...lines, up], { errorsOnly: true }).lines.map((x) => x.event)).toEqual(["relay", "link", "gateway_call"]);
    expect(isFailure(l(8, "session_alert_cleared", {}))).toBe(false);
  });

  it("since and until are inclusive; relative times count back from now; a bad time is refused", () => {
    expect(queryLog(lines, { since: lines[1]!.ts, until: lines[2]!.ts }).lines).toHaveLength(2);
    expect(parseWhen("15m", Date.UTC(2026, 0, 1, 1, 0, 0))).toBe("2026-01-01T00:45:00.000Z");
    expect(() => parseWhen("soon")).toThrow(/ISO/);
  });

  it("keeps the newest rows, says how many were left out, counts per section", () => {
    const r = queryLog(lines, { lines: 2 });
    expect(r.lines.map((x) => x.event)).toEqual(["link", "gateway_call"]);
    expect(r.omitted).toBe(4);
    expect(r.bySection).toMatchObject({ session: 2, relay: 1, mcp: 1, link: 1, gateway: 1 });
  });

  it("returns rows in time order even when sources arrive out of order", () => {
    expect(queryLog([lines[2]!, lines[0]!], {}).lines.map((x) => x.event)).toEqual(["state", "relay"]);
  });
});

describe("folding repeats", () => {
  const fail = (s: number, server: string, error = "Unauthorized") => l(s, "gateway_connect_failed", { server, error, ms: s });

  it("folds repeats, keeping first, last and count, and interleaved servers fold separately", () => {
    const r = queryLog([fail(1, "hf"), fail(2, "alpha"), fail(3, "hf"), fail(4, "alpha"), fail(5, "hf")], {});
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatchObject({ server: "hf", count: 3, ts: fail(1, "x").ts, last: fail(5, "x").ts });
    expect(r.lines[1]).toMatchObject({ server: "alpha", count: 2 });
    expect(r.matched).toBe(5);
  });

  it("a different error is its own row", () => {
    expect(queryLog([fail(1, "hf"), fail(2, "hf", "timeout"), fail(3, "hf")], {}).lines.map((x) => x.error)).toEqual(["Unauthorized", "timeout", "Unauthorized"]);
  });

  it("a recovery ends the run, so a later failure is shown again", () => {
    const r = queryLog([fail(1, "hf"), fail(2, "hf"), l(3, "gateway_call", { server: "hf", ok: true }), fail(4, "hf")], {});
    expect(r.lines.map((x) => x.event)).toEqual(["gateway_connect_failed", "gateway_call", "gateway_connect_failed"]);
    expect(r.lines[0]!.count).toBe(2);
  });

  it("numbers alone do not make a retry a new error, but the final error does", () => {
    const a = (s: number, message: string) => l(s, "session_alert", { session: "aaaaaaaa", kind: "usage_limit", message });
    const r = queryLog([a(1, "429 retry 1/10 in 1s"), a(2, "429 retry 2/10 in 2s"), a(3, "API Error: rejected")], {});
    expect(r.lines.map((x) => x.count)).toEqual([2, undefined]);
  });

  it("never folds across sources or ordinary events; collapse false shows every line", () => {
    expect(queryLog([{ ...fail(1, "hf"), src: "local" }, { ...fail(2, "hf"), src: "cloud" }], {}).lines).toHaveLength(2);
    const calls = [l(1, "mcp_call", { session: "a", tool: "x" }), l(2, "mcp_call", { session: "a", tool: "x" })];
    expect(queryLog(calls, {}).lines).toHaveLength(2);
    expect(queryLog([fail(1, "hf"), fail(2, "hf")], { collapse: false }).lines).toHaveLength(2);
  });

  it("folding does not change the input rows", () => {
    const input = [fail(1, "hf"), fail(2, "hf")];
    queryLog(input, {});
    expect(input[0]!.count).toBeUndefined();
  });
});

describe("relay reasons and trace ids", () => {
  it("reports the model's refusal, not a generic line", () => {
    expect(relayFailureDetail({ result: "You've hit your 5-hour limit" })).toContain("5-hour limit");
    expect(relayFailureDetail({ errors: ["a", "b"] })).toContain("a; b");
    expect(relayFailureDetail({ result: "  " })).toBe("the relay turn ended without calling SendMessage");
    expect(relayFailureDetail({ result: "x".repeat(900) }).length).toBeLessThanOrEqual(300);
  });

  it("reads the sender's tool-use id and tolerates its absence", () => {
    expect(traceOf({ _meta: { "claudecode/toolUseId": "toolu_1" } })).toBe("toolu_1");
    expect(traceOf({})).toBeUndefined();
    expect(traceOf({ _meta: { "claudecode/toolUseId": 3 } })).toBeUndefined();
  });
});
