// The cloud read gate: the same decisions as hooks/read-gate.mjs, as the hook agentd passes to query().
import { describe, expect, it } from "vitest";
import { decide, gatewayUnread, makeReadGateHook } from "./readgate.js";

const U = [{ doc: "web:a", uuid: "11111111-2222-4333-8444-555555555555" }];
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
describe("decide", () => {
  it("allows everything when nothing is unread, or when the list is unknown", () => { expect(decide(bash("rm -rf /"), [])).toEqual({ allow: true }); expect(decide(bash("rm -rf /"), null)).toEqual({ allow: true }); });
  it("while unread: a plain qr read, the quick-read tools and the messaging tools pass", () => {
    for (const i of [bash("qr read web:a~11111111"), bash("/x/qr read web:a~11111111 --work-hash whs-1"), { tool_name: "mcp__quick-read__read" }, { tool_name: "mcp__claude-in-gcp__send_message" }, { tool_name: "SendMessage" }]) expect(decide(i, U).allow, JSON.stringify(i)).toBe(true);
  });
  it("while unread: everything else is refused with the list and the command, including a qr read that is chained, piped or substituted", () => {
    for (const i of [bash("ls"), bash("qr read web:a~1; rm x"), bash("qr read web:a~1 | head"), bash("qr read $(cat x)"), bash("qr verify web:a~1 words"), { tool_name: "Edit", tool_input: {} }, { tool_name: "WebSearch" }, { tool_name: "mcp__other__x" }]) {
      const d = decide(i, U); expect(d.allow, JSON.stringify(i)).toBe(false); expect((d as { reason: string }).reason).toContain("qr read web:a~11111111-2222-4333-8444-555555555555");
    }
  });
});
describe("makeReadGateHook", () => {
  const SID = "sess-cloud-0001";
  it("denies with the SDK output shape while unread, allows after the list empties", async () => {
    let list: typeof U | null = U; const hook = makeReadGateHook(async () => list);
    const d = await hook({ session_id: SID, ...bash("ls") }) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string; hookEventName: string } };
    expect(d.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" }); expect(d.hookSpecificOutput.permissionDecisionReason).toContain("1 assigned reference");
    list = []; expect(await hook({ session_id: SID, ...bash("ls") })).toEqual({});
  });
  it("a daemon that cannot answer, a throwing lookup or a bad session id never freezes the peer", async () => {
    expect(await makeReadGateHook(async () => null)({ session_id: SID, ...bash("ls") })).toEqual({});
    expect(await makeReadGateHook(async () => { throw new Error("down"); })({ session_id: SID, ...bash("ls") })).toEqual({});
    expect(await makeReadGateHook(async () => U)({ session_id: "x", ...bash("ls") })).toEqual({});
  });
});
describe("gatewayUnread", () => {
  it("asks the gateway with the token and the session, and maps an unanswered or malformed reply to null", async () => {
    const seen: { url: string; token: string }[] = [];
    const ok = (async (url: string, init: any) => { seen.push({ url, token: init.headers["x-cgcp-token"] }); return { ok: true, json: async () => ({ unread: U }) } as any; }) as unknown as typeof fetch;
    expect(await gatewayUnread(18030, "tok", ok)("sess-1 x")).toEqual(U); expect(seen[0]).toEqual({ url: "http://127.0.0.1:18030/read-gate?session=sess-1%20x", token: "tok" });
    expect(await gatewayUnread(1, "t", (async () => ({ ok: false })) as any)("s")).toBeNull();
    expect(await gatewayUnread(1, "t", (async () => ({ ok: true, json: async () => ({ unread: null }) })) as any)("s")).toBeNull();
    expect(await gatewayUnread(1, "t", (async () => { throw new Error("refused"); }) as any)("s")).toBeNull();
  });
});
