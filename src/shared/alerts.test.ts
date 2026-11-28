import { describe, expect, it } from "vitest";
import { classifyError, nextAlert } from "./alerts.js";
import { normalizeMessage } from "./normalize.js";

const T = "2026-11-09T00:00:00.000Z";
const LIMIT = "You've hit your 5-hour limit · resets 8:30am (Asia/Bangkok)";
const limitMsg = { type: "assistant", error: "rate_limit", isApiErrorMessage: true, message: { content: [{ type: "text", text: LIMIT }] } };
const okMsg = { type: "assistant", message: { content: [{ type: "text", text: "done" }] } };
const retry = (status: number | null, error = "server_error") => ({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1500, error_status: status, error });

describe("classifyError", () => {
  it("names a spent limit, a lost connection and any other API failure", () => {
    expect(classifyError("rate_limit", LIMIT)).toBe("usage_limit");
    expect(classifyError("billing_error", "")).toBe("usage_limit");
    expect(classifyError("unknown", "TypeError: fetch failed")).toBe("connection_error");
    expect(classifyError("server_error", "", 502)).toBe("connection_error");
    expect(classifyError("server_error", "", null)).toBe("connection_error");
    expect(classifyError("overloaded", "Overloaded", 529)).toBe("api_error");
    expect(classifyError("server_error", "Internal", 500)).toBe("api_error");
  });
});

describe("nextAlert", () => {
  it("raises a usage limit with the exact text, and a later answer clears it", () => {
    const a = nextAlert(undefined, limitMsg, T);
    expect(a).toEqual({ kind: "usage_limit", at: T, message: LIMIT });
    expect(nextAlert(a, okMsg, T)).toBeUndefined();
  });
  it("keeps the alert through messages that say nothing about health", () => {
    const a = nextAlert(undefined, limitMsg, T);
    for (const m of [{ type: "user", message: { content: "next" } }, { type: "system", subtype: "task_started" }, null, "x"]) expect(nextAlert(a, m, T)).toBe(a);
  });
  it("reads the transcript's api_error lines as the three separate kinds", () => {
    const line = (status: number, message: string) => ({ type: "system", subtype: "api_error", level: "error", retryAttempt: 3, maxRetries: 10, retryInMs: 2175, error: { status, message } });
    const usage = nextAlert(undefined, line(429, '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"r"}'), T)!;
    expect(usage.kind).toBe("usage_limit");
    expect(usage.message).toBe("This request would exceed your account's rate limit. Please try again later. · retry 3/10 in 3s");
    const conn = nextAlert(undefined, line(502, '502 {"type":"error","error":{"type":"api_error","message":"the model route is unavailable: <urlopen error [Errno 111] Connection refused>"}}'), T)!;
    expect(conn.kind).toBe("connection_error");
    expect(conn.message).toContain("the model route is unavailable");
    expect(nextAlert(undefined, line(502, '502 {"type":"error","error":{"type":"api_error","message":"upstream failure: fetch failed"}}'), T)!.kind).toBe("connection_error");
    expect(nextAlert(undefined, line(500, '500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}'), T)).toMatchObject({ kind: "api_error", message: "Internal server error · retry 3/10 in 3s" });
    expect(nextAlert(undefined, { type: "system", subtype: "api_error", retryAttempt: 1, maxRetries: 10, error: { message: "" } }, T)).toMatchObject({ kind: "connection_error", message: "No response from the API · retry 1/10" });
    const [ev] = normalizeMessage(line(429, "429 x"), () => 1, T);
    expect(ev).toMatchObject({ role: "system", errorKind: "usage_limit", isError: true });
    expect(ev?.text).not.toBe("api_error");
  });
  it("ends a retry when the turn ends", () => {
    const r = nextAlert(undefined, retry(500), T);
    expect(nextAlert(r, { type: "result", is_error: false, result: "ok" }, T)).toBeUndefined();
  });
  it("marks retries as retrying, and a 429 retry is not a spent limit", () => {
    const conn = nextAlert(undefined, retry(null), T)!;
    expect(conn).toMatchObject({ kind: "connection_error", retrying: true });
    expect(conn.message).toContain("retry 2/10");
    expect(nextAlert(undefined, retry(429, "rate_limit"), T)).toMatchObject({ kind: "usage_limit", retrying: true });
    expect(nextAlert(undefined, retry(529, "overloaded"), T)).toMatchObject({ kind: "api_error", retrying: true });
  });
  it("reads the limit event: rejected raises with the reset time, allowed clears only usage alerts", () => {
    const ev = (status: string) => ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType: "five_hour", resetsAt: 1794200000, utilization: 0.91 } });
    const hit = nextAlert(undefined, ev("rejected"), T)!;
    expect(hit).toMatchObject({ kind: "usage_limit", resetsAt: new Date(1794200000000).toISOString() });
    expect(nextAlert(undefined, ev("allowed_warning"), T)).toMatchObject({ kind: "usage_warning", message: "Close to the 5-hour limit (91% used)" });
    expect(nextAlert(hit, ev("allowed_warning"), T)).toBe(hit);
    expect(nextAlert(hit, ev("allowed"), T)).toBeUndefined();
    const api = { kind: "api_error" as const, at: T, message: "x" };
    expect(nextAlert(api, ev("allowed"), T)).toBe(api);
  });
  it("reads a failed result, but an interrupted turn with no text is not an error", () => {
    expect(nextAlert(undefined, { type: "result", is_error: true, subtype: "error_during_execution", errors: ["TypeError: fetch failed"] }, T)).toMatchObject({ kind: "connection_error" });
    expect(nextAlert(undefined, { type: "result", is_error: true, subtype: "error_during_execution", errors: [] }, T)).toBeUndefined();
    expect(nextAlert(undefined, { type: "result", is_error: false, result: "fine" }, T)).toBeUndefined();
    const a = nextAlert(undefined, limitMsg, T);
    expect(nextAlert(a, { type: "result", is_error: true, subtype: "success", result: LIMIT }, "later")).toBe(a);
  });
});

describe("the transcript", () => {
  let n = 0;
  const norm = (m: unknown) => normalizeMessage(m, () => ++n, T);
  it("shows an API error as a notice, not as something Claude said", () => {
    const [e] = norm(limitMsg);
    expect(e).toMatchObject({ role: "system", text: LIMIT, errorKind: "usage_limit", isError: true });
  });
  it("reads a line from the JSONL history the same way", () => {
    const [e] = norm({ ...limitMsg, error: undefined });
    expect(e.errorKind).toBe("usage_limit");
  });
  it("words a retry for a person, never the bare subtype", () => {
    const [e] = norm(retry(502));
    expect(e).toMatchObject({ role: "system", errorKind: "connection_error" });
    expect(e.text).toContain("The API answered 502");
  });
  it("leaves a normal answer alone", () => {
    const [e] = norm(okMsg);
    expect(e.role).toBe("assistant");
    expect(e.errorKind).toBeUndefined();
  });
});

describe("a cleared alert reaches the local registry (found live 2026-11-09)", () => {
  it("a session summary without an alert clears the stored one", async () => {
    const { sessionPatch } = await import("../local/service.js");
    const stored = { sessionId: "s", alert: { kind: "usage_limit", message: "429", at: "t" } } as any;
    const fromCloud = JSON.parse(JSON.stringify({ sessionId: "s", state: "running", model: "opencode-go", lastActivity: "t2", alert: undefined }));
    const merged = JSON.parse(JSON.stringify({ ...stored, ...sessionPatch(fromCloud) }));
    expect(merged.alert).toBeUndefined();
    expect(merged.model).toBe("opencode-go");
  });
  it("a live alert is copied", async () => {
    const { sessionPatch } = await import("../local/service.js");
    const a = { kind: "api_error", message: "500", at: "t" };
    expect(sessionPatch({ state: "idle", model: "haiku", lastActivity: null, alert: a as any }).alert).toEqual(a);
  });
});
