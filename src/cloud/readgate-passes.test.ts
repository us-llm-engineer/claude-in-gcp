// Stage 2 of the read gate and the expiry block.
import { describe, expect, it } from "vitest";
import { decide } from "./readgate.js";

const read = { doc: "web:a", uuid: "u1" }, src = { doc: "web:a", uuid: "", source: true }, expired = { doc: "", uuid: "", expired: true };
const tool = (name: string, command?: string) => ({ tool_name: name, tool_input: command ? { command } : {} });

describe("stage 2: original sources must be loaded before any other tool", () => {
  it("allows everything when nothing is unread, unloaded or expired", () => expect(decide(tool("Bash", "ls"), [])).toEqual({ allow: true }));
  it("blocks other tools while a source is unloaded, and names the fetch command", () => {
    const d = decide(tool("Bash", "ls"), [src]);
    expect(d.allow).toBe(false); expect((d as { reason: string }).reason).toMatch(/1 original source of your pass you have not loaded/); expect((d as { reason: string }).reason).toMatch(/fetch_original_source_content source=web:a/);
  });
  it("lets the quick-read tools (which include the fetch tool) and messaging through", () => {
    expect(decide(tool("mcp__quick-read__fetch_original_source_content"), [src])).toEqual({ allow: true });
    expect(decide(tool("mcp__claude-in-gcp__send_message"), [src])).toEqual({ allow: true });
  });
  it("names both stages in one refusal when extractions are unread and sources unloaded", () => {
    const d = decide(tool("Write"), [read, src]) as { allow: false; reason: string };
    expect(d.reason).toMatch(/1 assigned reference you have not read and 1 original source you have not loaded/); expect(d.reason).toMatch(/qr read web:a~u1/);
  });
});

describe("expiry block", () => {
  it("blocks every tool, messaging and quick-read included, and says to stay idle until the next delegation", () => {
    for (const t of ["Bash", "Read", "mcp__claude-in-gcp__send_message", "mcp__quick-read__read"]) {
      const d = decide(tool(t, "ls"), [expired]) as { allow: boolean; reason?: string };
      expect(d.allow).toBe(false); expect(d.reason).toMatch(/stay idle until your Creator sends your next delegation/);
    }
  });
  it("wins over a pending source or read", () => expect(decide(tool("mcp__quick-read__read"), [read, src, expired]).allow).toBe(false));
});

describe("manual WebFetch is banned for a cloud peer", () => {
  it("refuses WebFetch always, with nothing unread, and points to the delegation route", () => {
    const d = decide(tool("WebFetch"), []) as { allow: boolean; reason?: string };
    expect(d.allow).toBe(false); expect(d.reason).toMatch(/fetch_original_source_content/);
    expect(decide(tool("WebFetch"), null).allow).toBe(false);
  });
  it("does not touch other tools", () => expect(decide(tool("Bash", "ls"), [])).toEqual({ allow: true }));
});
