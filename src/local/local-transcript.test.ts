// get_session and view_cli for a session on this computer, read from a real transcript file in a temp folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findInLocalTranscript, findLocalTranscript, readLocalTranscript } from "./local-transcript.js";

const ID = "aaaaaaaa-1111-2222-3333-444444444444", TS = "2026-11-27T10:00:00Z";
const user = (text: string) => JSON.stringify({ type: "user", timestamp: TS, message: { content: text } });
const call = (id: string, input: unknown) => JSON.stringify({ type: "assistant", timestamp: TS, message: { content: [{ type: "text", text: "running" }, { type: "tool_use", id, name: "Bash", input }] } });
const result = (id: string, out: string) => JSON.stringify({ type: "user", timestamp: TS, message: { content: [{ type: "tool_result", tool_use_id: id, content: out }] } });
let root: string, file: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "lt-")); fs.mkdirSync(path.join(root, "-home-x-work")); fs.mkdirSync(path.join(root, "-home-x-other")); file = path.join(root, "-home-x-work", `${ID}.jsonl`); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (...lines: string[]) => fs.writeFileSync(file, lines.map((l) => l + "\n").join(""));

describe("reading a local transcript", () => {
  it("finds the file in whichever project folder holds it; only a real session id is looked up", () => {
    write(user("hello"));
    expect(findLocalTranscript(root, ID)).toBe(file);
    for (const bad of ["../x", "*", "", ID + "/..", "agent-name", "bbbbbbbb-1111-2222-3333-444444444444"]) expect(findLocalTranscript(root, bad), bad).toBeNull();
    expect(readLocalTranscript(root, "bbbbbbbb-1111-2222-3333-444444444444")).toBeNull();
    expect(readLocalTranscript(path.join(root, "missing"), ID)).toBeNull();
  });

  it("gives events in order, and `since` = the last `next` gives only what was appended; a line still being written waits", () => {
    write(user("héllo wörld ✓"), call("toolu_1", { command: "ls" }));
    const first = readLocalTranscript(root, ID)!;
    expect(first.events.map((e) => [e.role, e.text ?? e.toolName])).toEqual([["user", "héllo wörld ✓"], ["assistant", "running"], ["tool_use", "Bash"]]);
    const seqs = first.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b)); expect(new Set(seqs).size).toBe(3);
    expect(first.next).toBe(fs.statSync(file).size); expect(first.hasOlder).toBeUndefined();
    expect(readLocalTranscript(root, ID, first.next)!.events).toEqual([]);
    const half = result("toolu_1", "done");
    fs.appendFileSync(file, half.slice(0, 20));
    expect(readLocalTranscript(root, ID, first.next)).toMatchObject({ events: [], next: first.next });
    fs.appendFileSync(file, half.slice(20) + "\n");
    expect(readLocalTranscript(root, ID, first.next)!.events.map((e) => [e.role, e.text])).toEqual([["tool_result", "done"]]);
    expect(readLocalTranscript(root, ID, 10_000_000)!.events).toEqual([]);   // a cursor past the end is not an error
  });

  it("reads only the tail of a large file, skips the cut line, and says that older events exist", () => {
    const lines = Array.from({ length: 50 }, (_, i) => user(`message ${i} ${"x".repeat(100)}`));
    write(...lines);
    const page = readLocalTranscript(root, ID, undefined, 1000)!;
    expect(page.hasOlder).toBe(true); expect(page.events.length).toBeGreaterThan(2); expect(page.events.length).toBeLessThan(8);
    expect(page.events.at(-1)!.text).toMatch(/^message 49 /);
    for (const e of page.events) expect(e.text).toMatch(/^message \d+ x+$/);
    // a tail that starts exactly on a line boundary keeps that line
    const exact = Buffer.byteLength(lines.slice(-3).map((l) => l + "\n").join(""));
    expect(readLocalTranscript(root, ID, undefined, exact)!.events.map((e) => e.text!.split(" ")[1])).toEqual(["47", "48", "49"]);
  });

  it("reads lines that span the internal chunk size whole", () => {
    write(user("a"), user("z".repeat(5 * 1024 * 1024)), user("c"));   // not a hex letter: a long hex run would be masked
    const page = readLocalTranscript(root, ID, undefined, 64 * 1024 * 1024)!;
    expect(page.events.map((e) => e.text!.length)).toEqual([1, 5 * 1024 * 1024, 1]);
  });

  it("a damaged line is skipped, not fatal", () => {
    write(user("one"), "{not json", user("two"));
    expect(readLocalTranscript(root, ID)!.events.map((e) => e.text)).toEqual(["one", "two"]);
  });

  it("masks keys, tokens and passwords in text and in tool input", () => {
    const secrets = ["sk-abcdefgh12345678", "ghp_ABCDEFGH12345678", "hunter2secret", "AAAABBBBCCCC"];
    write(user(`my key is ${secrets[0]} and ${secrets[1]}`), call("toolu_2", { command: `login --password=${secrets[2]}`, headers: `Authorization: Bearer ${secrets[3]}` }), result("toolu_2", "-----BEGIN OPENSSH PRIVATE KEY-----\nzzzzKEYBODYzzzz\n-----END OPENSSH PRIVATE KEY-----"));
    const all = JSON.stringify(readLocalTranscript(root, ID)!.events);
    for (const s of [...secrets, "zzzzKEYBODYzzzz"]) expect(all, s).not.toContain(s);
    expect(all).toContain("[redacted");
    for (const s of secrets) expect(findInLocalTranscript(root, ID, s), "a search cannot probe for a secret").toEqual([]);
  });

  it("view_cli search finds a call far older than the tail, with its result, and caps the hits", () => {
    write(call("toolu_old", { command: "echo old" }), result("toolu_old", "old output"), ...Array.from({ length: 80 }, (_, i) => user(`common word ${i}`)));
    expect(readLocalTranscript(root, ID, undefined, 500)!.events.some((e) => e.toolUseId === "toolu_old")).toBe(false);
    expect(findInLocalTranscript(root, ID, "toolu_old")!.map((e) => e.role)).toEqual(["tool_use", "tool_result"]);
    const many = findInLocalTranscript(root, ID, "common word")!;
    expect(many).toHaveLength(50); expect(many.at(-1)!.text).toBe("common word 79");
    expect(findInLocalTranscript(root, "bbbbbbbb-1111-2222-3333-444444444444", "x")).toBeNull();
  });
});

describe("the MCP tools", () => {
  const run = (s: any, name: string, args: any) => s._registeredTools[name].handler(args, {});
  const text = (r: any) => (r.content as { text: string }[])[0]!.text;
  it("get_session and view_cli answer from the local file and never ask the cloud for it", async () => {
    write(user("hello"), call("toolu_3", { command: "pwd" }));
    const { buildMcp } = await import("./mcp.js");
    const svc: any = { transcript: vi.fn(), localTranscript: (id: string, since?: number) => readLocalTranscript(root, id, since), localTranscriptHits: (id: string, n: string) => findInLocalTranscript(root, id, n) };
    const s = buildMcp(svc) as any;
    const got = JSON.parse(text(await run(s, "get_session", { target: "claude_code", session_id: ID, limit: 2 })));
    expect(got.source).toBe("local"); expect(got.events.map((e: any) => e.role)).toEqual(["assistant", "tool_use"]); expect(got.omitted).toBe(1);
    expect(text(await run(s, "view_cli", { target: "claude_code", session_id: ID, cli_id: "toolu_3" }))).toContain("pwd");
    const miss = await run(s, "view_cli", { target: "claude_code", session_id: ID, cli_id: "toolu_none" });
    expect(miss.isError).toBe(true); expect(text(miss)).toMatch(/no event of/); expect(svc.transcript).not.toHaveBeenCalled();
  });
});
