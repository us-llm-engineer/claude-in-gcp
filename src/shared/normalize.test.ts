import { describe, expect, it } from "vitest";
import { normalizeMessage } from "./normalize.js";

const TS = "2026-11-08T12:00:00.000Z";

function run(m: unknown, startSeq = 1) {
  let seq = startSeq;
  return normalizeMessage(m, () => seq++, TS);
}

describe("normalizeMessage", () => {
  it("maps a user string message to role user", () => {
    expect(run({ type: "user", message: { content: "hello" } })).toEqual([
      { seq: 1, ts: TS, role: "user", text: "hello" },
    ]);
  });

  it("maps user text blocks to role user", () => {
    expect(run({ type: "user", message: { content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] } })).toEqual([
      { seq: 1, ts: TS, role: "user", text: "one" },
      { seq: 2, ts: TS, role: "user", text: "two" },
    ]);
  });

  it("maps assistant text blocks to role assistant", () => {
    expect(run({ type: "assistant", message: { content: [{ type: "text", text: "answer" }] } })).toEqual([
      { seq: 1, ts: TS, role: "assistant", text: "answer" },
    ]);
  });

  it("maps tool_use blocks to role tool_use with name and input", () => {
    expect(
      run({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
      }),
    ).toEqual([{ seq: 1, ts: TS, role: "tool_use", toolName: "Bash", toolInput: { command: "ls" }, toolUseId: "t1" }]);
  });

  it("maps tool_result blocks to role tool_result with text from a string or joined text parts", () => {
    expect(
      run({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "file.txt" }] } }),
    ).toEqual([{ seq: 1, ts: TS, role: "tool_result", text: "file.txt", isError: false, toolUseId: "t1" }]);

    expect(
      run({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t2",
              content: [
                { type: "text", text: "line one" },
                { type: "image", source: {} },
                { type: "text", text: "line two" },
              ],
            },
          ],
        },
      }),
    ).toEqual([{ seq: 1, ts: TS, role: "tool_result", text: "line one\nline two", isError: false, toolUseId: "t2" }]);
  });

  it("sets isError from is_error on tool results", () => {
    const out = run({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "boom", is_error: true }] },
    });
    expect(out).toEqual([{ seq: 1, ts: TS, role: "tool_result", text: "boom", isError: true, toolUseId: "t3" }]);
  });

  it("drops thinking blocks", () => {
    expect(
      run({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "secret", signature: "sig" },
            { type: "text", text: "visible" },
          ],
        },
      }),
    ).toEqual([{ seq: 1, ts: TS, role: "assistant", text: "visible" }]);
  });

  it("maps a system message with a subtype to a system event, except init and status", () => {
    expect(run({ type: "system", subtype: "compact_boundary" })).toEqual([
      { seq: 1, ts: TS, role: "system", text: "compact_boundary" },
    ]);
    expect(run({ type: "system", subtype: "init" })).toEqual([]);
    expect(run({ type: "system", subtype: "status" })).toEqual([]);
    expect(run({ type: "system" })).toEqual([]);
  });

  it("numbers events in order from nextSeq", () => {
    const out = run(
      { type: "assistant", message: { content: [{ type: "text", text: "a" }, { type: "tool_use", name: "Read", input: {} }] } },
      7,
    );
    expect(out.map((e) => e.seq)).toEqual([7, 8]);
  });

  it("returns no events for garbage input, without throwing", () => {
    const garbage: unknown[] = [
      null,
      undefined,
      0,
      "a string",
      [],
      {},
      { type: "unknown-type" },
      { type: "user" },
      { type: "user", message: null },
      { type: "user", message: { content: 42 } },
      { type: "user", message: { content: null } },
      { type: "assistant", message: { content: [null, 5, "x", { type: "text" }, { type: "tool_result" }] } },
    ];
    for (const g of garbage) {
      expect(() => run(g)).not.toThrow();
    }
    expect(run(null)).toEqual([]);
    expect(run("a string")).toEqual([]);
    expect(run({ type: "user", message: { content: 42 } })).toEqual([]);
    expect(run({ type: "assistant", message: { content: [null, 5, "x", { type: "text" }] } })).toEqual([]);
  });
});

describe("compaction summaries are not transcript events", () => {
  const seq = () => { let n = 0; return () => ++n; };
  const record = { type: "user", message: { role: "user", content: "This session is being continued" } };

  it("drops the flagged record and keeps the same record without the flag", () => {
    expect(normalizeMessage({ ...record, isCompactSummary: true }, seq(), "t")).toEqual([]);
    expect(normalizeMessage(record, seq(), "t")).toHaveLength(1);
  });
});

describe("a development-channel message", () => {
  const channel = '<channel source="claude-science-channel" from="adjust-coder-3" kind="peer-message">\nMessage from adjust-coder-3:\nhi\n</channel>';
  it("is read from its queued_command attachment as a user event", () => {
    const ev = normalizeMessage({ type: "attachment", attachment: { type: "queued_command", prompt: channel } }, (() => { let n = 0; return () => ++n; })(), "t");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ role: "user", text: channel });
  });
  it("is not invented from other attachments or from the queue entry", () => {
    const seq = (() => { let n = 0; return () => ++n; })();
    expect(normalizeMessage({ type: "attachment", attachment: { type: "queued_command", prompt: "a plain typed prompt" } }, seq, "t")).toHaveLength(0);
    expect(normalizeMessage({ type: "queue-operation", operation: "enqueue", content: channel }, seq, "t")).toHaveLength(0);
  });
});
