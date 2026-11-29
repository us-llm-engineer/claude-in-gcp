import { describe, expect, it } from "vitest";
import { groupEvents, parsePeerMessages, toolDescription } from "./transcriptView";
import type { TranscriptEvent } from "./contract";

const call = (seq: number, toolUseId?: string): TranscriptEvent => ({ seq, ts: "t", role: "tool_use", toolName: "Bash", ...(toolUseId ? { toolUseId } : {}) });
const result = (seq: number, toolUseId?: string): TranscriptEvent => ({ seq, ts: "t", role: "tool_result", text: `r${seq}`, ...(toolUseId ? { toolUseId } : {}) });
const shape = (events: TranscriptEvent[]) => groupEvents(events).map((i) => (i.kind === "tool" ? [i.call.seq, i.result?.seq ?? null] : i.event.seq));

describe("tool description", () => {
  it("prefers the call's own description over its command", () => expect(toolDescription({ command: "ls -la", description: "List files" })).toBe("List files"));
  it("falls back to the main argument", () => {
    expect(toolDescription({ file_path: "/a/b.py", limit: 3 })).toBe("/a/b.py");
    expect(toolDescription({ pattern: "foo" })).toBe("foo");
    expect(toolDescription({ custom: "value" })).toBe("value");
  });
  it("is one line and bounded", () => {
    expect(toolDescription({ command: "a\n  b" })).toBe("a b");
    expect(toolDescription({ command: "x".repeat(500) })!.length).toBe(200);
  });
  it.each([[null], [undefined], ["str"], [[1]], [{}], [{ n: 1 }], [{ description: "   " }]])("has none for %j", (v) => expect(toolDescription(v)).toBeNull());
});

describe("results nest under their calls", () => {
  it("pairs in order without ids", () => expect(shape([call(1), result(2), call(3), result(4)])).toEqual([[1, 2], [3, 4]]));
  it("parallel calls without ids: oldest waiting call first", () => expect(shape([call(1), call(2), result(3), result(4)])).toEqual([[1, 3], [2, 4]]));
  it("parallel calls with ids, results out of order", () => expect(shape([call(1, "a"), call(2, "b"), result(3, "b"), result(4, "a")])).toEqual([[1, 4], [2, 3]]));
  it("a call still running has no result", () => expect(shape([call(1)])).toEqual([[1, null]]));
  it("a result with no call stays visible, as when history starts mid-turn", () => expect(shape([result(1)])).toEqual([1]));
  it("a result whose id matches nothing is not given to another call", () => expect(shape([call(1, "a"), result(2, "zzz")])).toEqual([[1, null], 2]));
  it("never loses or repeats an event", () => {
    const ev = [call(1), { seq: 2, ts: "t", role: "assistant" as const, text: "x" }, result(3), result(4), call(5)];
    const seen = groupEvents(ev).flatMap((i) => (i.kind === "tool" ? [i.call.seq, ...(i.result ? [i.result.seq] : [])] : [i.event.seq]));
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("peer messages", () => {
  const wrap = (body: string, a = 'from="uds:/run/x.sock" from-name="reviewer (3)" from-mode="bypass"') => `<cross-session-message ${a}>\n${body}\n</cross-session-message>`;
  it("takes the sender name and body, leaving no tag behind", () => {
    const p = parsePeerMessages(wrap("do the work"))!;
    expect(p.messages).toEqual([{ from: "reviewer (3)", body: "do the work" }]);
    expect(p.rest).toBe("");
  });
  it("keeps real text next to the message", () => expect(parsePeerMessages(`${wrap("x")}\nplease also look`)!.rest).toBe("please also look"));
  it("handles several messages, and a body holding markup", () => {
    const p = parsePeerMessages(wrap("a <b>c</b>") + wrap("d"))!;
    expect(p.messages.map((m) => m.body)).toEqual(["a <b>c</b>", "d"]);
  });
  it("falls back when the name is missing or empty", () => {
    expect(parsePeerMessages(wrap("x", 'from="cloud:abc"'))!.messages[0]!.from).toBe("cloud:abc");
    expect(parsePeerMessages(wrap("x", 'from-name="" from="cloud:abc"'))!.messages[0]!.from).toBe("cloud:abc");
    expect(parsePeerMessages(wrap("x", ""))!.messages[0]!.from).toBe("another session");
  });
  it("shows an unterminated message rather than the raw tag", () => expect(parsePeerMessages('<cross-session-message from-name="p">cut off')!.messages[0]!.body).toBe("cut off"));
  it("shows a development-channel message as a peer message, without the tag or the name line", () => {
    const t = '<channel source="peer-channel" from="coder-three" kind="peer-message">\nMessage from coder-three:\nBOTH SHAS: a1b2c3d\n</channel>';
    const p = parsePeerMessages(t)!;
    expect(p.messages).toEqual([{ from: "coder-three", body: "BOTH SHAS: a1b2c3d" }]);
    expect(p.rest).toBe("");
  });
  it("no longer treats Claude Code's native notice or a signed first line as a peer message", () => {
    expect(parsePeerMessages("Another Claude session sent a message:\nhello")).toBeNull();
    expect(parsePeerMessages("reviewer (3): git is fixed.")).toBeNull();
  });
  it("does not take a person's sentence about that session for a message from it", () => {
    expect(parsePeerMessages("reviewer is slow today")).toBeNull();
    expect(parsePeerMessages("Ask reviewer (3): is it done?")).toBeNull();
  });
  it("leaves ordinary text alone, even one naming the tag", () => {
    expect(parsePeerMessages("hello")).toBeNull();
    expect(parsePeerMessages("the cross-session-message tag")).toBeNull();
  });
});

describe("alerts in the transcript", () => {
  const ev = (seq: number, errorKind?: "usage_limit" | "connection_error"): TranscriptEvent => ({ seq, ts: `2026-11-09T00:0${seq}:00.000Z`, role: "system", text: `t${seq}`, errorKind });
  it("folds repeats of one kind into a line, and keeps different kinds apart", () => {
    const items = groupEvents([ev(1, "usage_limit"), ev(2, "usage_limit"), ev(3, "connection_error"), ev(4, "usage_limit")]);
    expect(items.map((i) => (i.kind === "alert" ? [i.first.seq, i.last.seq, i.count] : null))).toEqual([[1, 2, 2], [3, 3, 1], [4, 4, 1]]);
  });
  it("does not fold across an ordinary line", () => {
    const items = groupEvents([ev(1, "usage_limit"), ev(2), ev(3, "usage_limit")]);
    expect(items.map((i) => i.kind)).toEqual(["alert", "event", "alert"]);
  });
});

describe("compaction summaries", () => {
  const user = (seq: number, text: string): TranscriptEvent => ({ seq, ts: "t", role: "user", text });
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below";

  it("are never shown, and the messages around them are", () => {
    const items = groupEvents([user(1, "before"), user(2, summary), user(3, `\n${summary}`), user(4, "after")]);
    expect(items.map((i) => (i.kind === "event" ? i.event.seq : -1))).toEqual([1, 4]);
  });

  it("a message that only mentions the phrase stays, and so does an assistant quoting it", () => {
    const quoted = `what is this: ${summary}`;
    const assistant: TranscriptEvent = { seq: 2, ts: "t", role: "assistant", text: summary };
    expect(groupEvents([user(1, quoted), assistant])).toHaveLength(2);
  });
});
