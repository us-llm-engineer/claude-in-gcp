// The claude-science-mcp session tools merged into claude-in-gcp: the same tools, routed by `target`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { tool: string; args: any }[] = [];
vi.mock("./science.js", () => ({ callScience: vi.fn(async (tool: string, args: any) => { calls.push({ tool, args }); return { via: tool }; }), ScienceError: class extends Error {} }));

const PROJ = "proj_1a2b3c", FRAME = "11111111-2222-3333-4444-555555555555";
const text = (r: any) => (r.content as { text: string }[])[0]!.text;
const run = (s: any, name: string, args: any) => s._registeredTools[name].handler(args, {});

async function build(svcExtra: object = {}) {
  const { buildMcp } = await import("./mcp.js");
  const svc: any = { delegate: vi.fn(async (a: any) => ({ delivered: true, session: "peer", references: 0, work_hash: "x", warnings: [], got: a })), closeDelegation: vi.fn(async () => ({ delivered: true, session: "creator", references: 0, work_hash: "none", warnings: [] })), transcript: vi.fn(async () => ({ events: [{ seq: 1, text: "call abc-123 ran" }, { seq: 2, text: "other" }], next: 2 })), interrupt: vi.fn(async () => "interrupted"), localTranscript: vi.fn(() => null), localTranscriptHits: vi.fn(() => null), ...svcExtra };
  return { s: buildMcp(svc) as any, svc };
}
beforeEach(() => { calls.length = 0; });

describe("tool list", () => {
  it("send_message has target and no model_string; the moved tools exist; the Science-only tools do not", async () => {
    const { s } = await build(); const names = Object.keys(s._registeredTools);
    for (const n of ["view_cli", "switch_session_model", "send_message", "get_session", "interrupt_session"]) expect(names).toContain(n);
    for (const n of ["ask_claude_science", "watch_frame", "interfere_research", "monitor_frame", "create_project", "create_session", "list_frames"]) expect(names).not.toContain(n);
    const keys = Object.keys(s._registeredTools.send_message.inputSchema.shape ?? s._registeredTools.send_message.inputSchema);
    expect(keys).toContain("target"); expect(keys).not.toContain("model_string");
  });
});

describe("send_message", () => {
  const base = { target: "claude_code", message: "do it", reply_to: "creator", closed: false, requires_no_commits: true, tool_reminders: [], skill_reminders: [] };
  it("claude_code: delegates as before and always answers with the closing reminder when closed=false", async () => {
    const { s, svc } = await build(); const r = JSON.parse(text(await run(s, "send_message", { ...base, session: "coder", tasks: ["t1"] })));
    expect(svc.delegate).toHaveBeenCalledTimes(1); expect(svc.delegate.mock.calls[0][0]).toMatchObject({ session: "coder", replyTo: "creator", closed: false, tasks: ["t1"] });
    expect(r.reminder).toBe("Message sent. Work until you are done. The final message must always be sent with send_message(closed=True). Otherwise, the alert system would constantly bother you.");
  });
  it("claude_code: tool and skill reminders become a Human reminder block on the message", async () => {
    const { s, svc } = await build(); await run(s, "send_message", { ...base, session: "coder", tasks: ["t1"], tool_reminders: ["use the reference tool"], skill_reminders: ["/migrate-code"] });
    expect(svc.delegate.mock.calls[0][0].message).toBe("do it\n\nHuman reminder:\n- tool: use the reference tool\n- skill: /migrate-code");
  });
  it("claude_code without a session is refused", async () => {
    const { s } = await build(); const r = await run(s, "send_message", { ...base }); expect(r.isError).toBe(true); expect(text(r)).toMatch(/needs `session`/);
  });
  it("claude_science: the same delegation, carrying the frame and the reminders for the Science server to add", async () => {
    const { s, svc } = await build(); const r = JSON.parse(text(await run(s, "send_message", { ...base, target: "claude_science", project_id: PROJ, frame_id: FRAME, tasks: ["t1"], tool_reminders: ["a"], skill_reminders: ["b"] })));
    expect(svc.delegate.mock.calls[0][0]).toMatchObject({ message: "do it", tasks: ["t1"], science: { projectId: PROJ, frameId: FRAME, toolReminders: ["a"], skillReminders: ["b"] } });
    expect(r.reminder).toMatch(/send_message\(closed=True\)/);
  });
  it("claude_science without project_id and frame_id is refused", async () => {
    const { s } = await build(); const r = await run(s, "send_message", { ...base, target: "claude_science" }); expect(r.isError).toBe(true); expect(text(r)).toMatch(/project_id and frame_id/);
  });
  it("closed=true is the Receiver's close: it does not go through delegate and adds no reminder", async () => {
    const { s, svc } = await build(); const r = JSON.parse(text(await run(s, "send_message", { ...base, session: "creator", closed: true, message: "final report", reply_to: "science-11111111" })));
    expect(svc.closeDelegation).toHaveBeenCalledWith({ session: "creator", message: "final report", replyTo: "science-11111111" }); expect(svc.delegate).not.toHaveBeenCalled(); expect(r.reminder).toBeUndefined();
  });
});

describe("get_session, view_cli, interrupt_session, switch_session_model", () => {
  it("get_session claude_science reads the frame through watch_frame, page 1 by default", async () => {
    const { s } = await build(); await run(s, "get_session", { target: "claude_science", project_id: PROJ, frame_id: FRAME });
    expect(calls).toEqual([{ tool: "watch_frame", args: { project_id: PROJ, frame_id: FRAME, page: 1 } }]);
    await run(s, "get_session", { target: "claude_science", project_id: PROJ, frame_id: FRAME, page: 3 }); expect(calls[1]!.args.page).toBe(3);
  });
  it("get_session claude_code still reads the cloud session", async () => {
    const { s, svc } = await build(); await run(s, "get_session", { target: "claude_code", session_id: "abc" }); expect(svc.transcript).toHaveBeenCalled(); expect(calls).toEqual([]);
  });
  it("view_cli: claude_science asks the frame; claude_code returns the matching transcript events in full", async () => {
    const { s } = await build(); await run(s, "view_cli", { target: "claude_science", project_id: PROJ, frame_id: FRAME, cli_id: "cli_7" });
    expect(calls[0]).toEqual({ tool: "view_cli", args: { project_id: PROJ, frame_id: FRAME, cli_id: "cli_7" } });
    const hit = await run(s, "view_cli", { target: "claude_code", session_id: "abc", cli_id: "abc-123" }); expect(text(hit)).toContain("call abc-123 ran"); expect(text(hit)).not.toContain("other");
    const miss = await run(s, "view_cli", { target: "claude_code", session_id: "abc", cli_id: "zzz-999" }); expect(miss.isError).toBe(true);
  });
  it("interrupt_session claude_science is the soft stop of the frame", async () => {
    const { s, svc } = await build(); await run(s, "interrupt_session", { target: "claude_science", project_id: PROJ, frame_id: FRAME });
    expect(calls[0]).toEqual({ tool: "interfere_research", args: { project_id: PROJ, frame_id: FRAME } }); expect(svc.interrupt).not.toHaveBeenCalled();
    await run(s, "interrupt_session", { target: "claude_code", session_id: "abc" }); expect(svc.interrupt).toHaveBeenCalledWith("abc");
  });
  it("switch_session_model switches a frame; a hosted Claude Code session is refused", async () => {
    const { s } = await build(); await run(s, "switch_session_model", { target: "claude_science", project_id: PROJ, frame_id: FRAME, model_string: "haiku" });
    expect(calls[0]).toEqual({ tool: "switch_session_model", args: { project_id: PROJ, frame_id: FRAME, model_string: "haiku" } });
    const r = await run(s, "switch_session_model", { target: "claude_code", model_string: "haiku" }); expect(r.isError).toBe(true); expect(text(r)).toMatch(/not supported/);
  });
});

describe("the shared log: a target label to filter by", () => {
  it("queryLog filters by target and treats a row without one as claude_code", async () => {
    const { queryLog } = await import("../shared/debuglog.js");
    const rows = [{ ts: "2026-11-19T10:00:00Z", event: "mcp_tool", tool: "send_message" }, { ts: "2026-11-19T10:00:01Z", event: "mcp_science_call", tool: "watch_frame", target: "claude_science" }, { ts: "2026-11-19T10:00:02Z", event: "mcp_tool", tool: "get_session", target: "claude_code" }] as any[];
    expect(queryLog(rows, { target: "claude_science", collapse: false }).lines.map((l: any) => l.tool)).toEqual(["watch_frame"]);
    expect(queryLog(rows, { target: "claude_code", collapse: false }).lines.map((l: any) => l.tool)).toEqual(["send_message", "get_session"]);
    expect(queryLog(rows, { collapse: false }).matched).toBe(3);
  });
});
