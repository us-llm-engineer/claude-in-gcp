// Hard tests over the real qr script: a throwaway system of references, a real broker call, a fake page that records every event.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { blurWorkHash, parseRef, resolveRefs, runBroker, workHash, type ObsConfig } from "./observe.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qrhard-"));
const savedSubs = process.env.QR_SUBSCRIPTIONS; process.env.QR_SUBSCRIPTIONS = path.join(dir, "subs");   // the throwaway systems must not enter the real global index
const qr = path.join(dir, "quick-read-scripts", "qr");
const seen: any[] = [];
let server: http.Server, cfg: ObsConfig, ALICE: string, BOB: string, REF: string;
const hook = path.join(os.homedir(), ".claude/hooks/block-alert-channel.sh");

beforeAll(async () => {
  fs.cpSync(path.join(os.homedir(), ".claude/skills/quick-read/scripts"), path.join(dir, "quick-read-scripts"), { recursive: true });
  const src = path.join(dir, "orig.txt"); fs.writeFileSync(src, "alpha line\nthe passage we want\nomega line\n");
  execFileSync(qr, ["init", "--coordinators", "lead"]);
  execFileSync(qr, ["doc", "add", "page:t.one", src, "--origin", "test", "--as", "lead"]);
  const out = execFileSync(qr, ["extract", "add", "page:t.one", "--note", "n", "--as", "lead", "--bash", "grep -F -m1 -e 'the passage we want' \"$SRC\""], { encoding: "utf8" });
  REF = out.split("\t")[0]!.trim();
  await new Promise<void>((res) => { server = http.createServer((q, r) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => { if (q.url?.endsWith("/read")) seen.push(JSON.parse(b)); r.end("{}"); }); }).listen(0, "127.0.0.1", () => res()); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fs.writeFileSync(path.join(dir, "quick-read-scripts", "observe.json"), JSON.stringify({ url, slug: "p" }));
  cfg = { url, slug: "p", qr, coordinator: "lead", enforce: false, mirror_ban: false, demo_slugs: [] };
  ALICE = await workHash("alice", cfg); BOB = await workHash("bob", cfg);
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); if (savedSubs === undefined) delete process.env.QR_SUBSCRIPTIONS; else process.env.QR_SUBSCRIPTIONS = savedSubs; });
const hashRefs = () => fs.readFileSync(path.join(dir, "quick-read-scripts", "refs.sqlite")).length;
const lastEvent = () => seen[seen.length - 1];

describe("the broker, over the real script", () => {
  it("prints the passage and attributes the read to the hash's owner", async () => {
    const r: any = await runBroker({ script: qr, argv: ["read", REF], work_hash: ALICE }, cfg);
    expect(r.json.code).toBe(0); expect(r.json.stdout).toContain("the passage we want");
    expect(lastEvent()).toMatchObject({ peer: "alice", verb: "read", ok: true, source: "cloud" });
  });
  it.each([["separate", (h: string) => ["--work-hash", h]], ["joined", (h: string) => [`--work-hash=${h}`]]])("a %s --work-hash smuggled into argv cannot read as someone else", async (_n, extra) => {
    const r: any = await runBroker({ script: qr, argv: ["read", REF, ...extra(BOB)], work_hash: ALICE }, cfg);
    expect(r.json.code).toBe(0);
    expect(lastEvent().peer, "the broker's own hash must win").toBe("alice");
  });
  it("a well-formed but unknown hash prints nothing and records nothing", async () => {
    const before = seen.length;
    const r: any = await runBroker({ script: qr, argv: ["read", REF], work_hash: "whs-gia-duc-00000000-0000-0000-0000-000000000000" }, cfg);
    expect(r.json.code).not.toBe(0); expect(r.json.stdout).toBe(""); expect(seen.length).toBe(before);
  });
  it("verify reports whether the quote really is there", async () => {
    await runBroker({ script: qr, argv: ["verify", REF, "the passage we want"], work_hash: BOB }, cfg);
    expect(lastEvent()).toMatchObject({ peer: "bob", verb: "verify", ok: true });
    const r: any = await runBroker({ script: qr, argv: ["verify", REF, "words that are absent"], work_hash: BOB }, cfg);
    expect(r.json.code).not.toBe(0); expect(lastEvent()).toMatchObject({ verb: "verify", ok: false });
  });
  it("shell metacharacters are data, never commands", async () => {
    const marker = path.join(dir, "pwned");
    await runBroker({ script: qr, argv: ["read", `x;touch ${marker}`], work_hash: ALICE }, cfg);
    await runBroker({ script: qr, argv: ["verify", REF, `$(touch ${marker})`], work_hash: ALICE }, cfg);
    expect(fs.existsSync(marker)).toBe(false);
  });
  it.each([
    ["no argv", { argv: undefined }], ["non-string argv", { argv: ["read", 7] }], ["write command", { argv: ["doc", "add", "n", "p"] }], ["extract rm", { argv: ["extract", "rm", "d"] }],
    ["minting a hash", { argv: ["workhash", "ensure", "x"] }], ["a smuggled writer flag", { argv: ["read", REF, "--as", "lead"] }],
  ])("refuses %s and leaves the database untouched", async (_n, patch) => {
    const before = hashRefs();
    expect((await runBroker({ script: qr, work_hash: ALICE, ...(patch as object) }, cfg)).status).toBe(403);
    expect(hashRefs()).toBe(before);
  });
  it.each([["newline after a real hash", (h: string) => `${h}\n--as lead`], ["empty", () => ""], ["a number", () => 12345 as unknown as string]])("refuses %s as a hash", async (_n, h) => {
    expect((await runBroker({ script: qr, argv: ["read", REF], work_hash: h(ALICE) }, cfg)).status).toBe(403);
  });
  it("a symlink to the real script is the same script; any other script is refused", async () => {
    const link = path.join(dir, "alias"); fs.symlinkSync(qr, link);
    expect((await runBroker({ script: link, argv: ["read", REF], work_hash: ALICE }, cfg)).status).toBe(200);
    expect((await runBroker({ script: "/bin/sh", argv: ["read", REF], work_hash: ALICE }, cfg)).status).toBe(403);
    expect((await runBroker({ script: undefined, argv: ["read", REF], work_hash: ALICE }, cfg)).status).toBe(403);
  });
});

describe("work-hashes under concurrent agents", () => {
  it("12 agents asking for the same new peer's hash at once all get the same one", async () => {
    const got = await Promise.allSettled(Array.from({ length: 12 }, () => workHash("carol", cfg)));
    const bad = got.filter((g) => g.status === "rejected").map((g) => String((g as PromiseRejectedResult).reason).slice(0, 200));
    expect(bad, "every caller succeeds").toEqual([]);
    expect(new Set(got.map((g) => (g as PromiseFulfilledResult<string>).value)).size).toBe(1);
  });
  it("40 reads at once by 10 agents all succeed and each is reported once", async () => {
    const hashes = await Promise.all(Array.from({ length: 10 }, (_, i) => workHash(`agent${i}`, cfg)));
    const before = seen.length;
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => runBroker({ script: qr, argv: ["read", REF], work_hash: hashes[i % 10] }, cfg)));
    expect(results.filter((r: any) => r.json.code !== 0).map((r: any) => r.json.stderr.slice(0, 200))).toEqual([]);
    expect(seen.length - before).toBe(40);
  }, 60_000);
});

describe("references and blurring", () => {
  it("a tilde inside the document name splits on the last one", () => expect(parseRef("a~b~12345678")).toEqual({ doc: "a~b", uuid: "12345678" }));
  it.each(["", "~12345678", "doc~", "doc~1234567", "doc~zzzzzzzz", "doc~" + "a".repeat(37)])("%j is not a reference", (x) => expect(() => parseRef(x)).toThrow());
  it("resolves a short id to the full one and refuses what does not exist", async () => {
    const uuid = REF.split("~")[1]!;
    expect(await resolveRefs([`page:t.one~${uuid.slice(0, 8)}`], cfg)).toEqual([{ doc: "page:t.one", uuid }]);
    await expect(resolveRefs(["page:t.one~00000000"], cfg)).rejects.toThrow(/no extraction/);
    await expect(resolveRefs(["page:nope~12345678"], cfg)).rejects.toThrow(/no document/);
  });
  it.each([
    ["in a URL", (h: string) => `http://x/?t=${h}&y=1`], ["after punctuation", (h: string) => `(${h}).`], ["uppercase hex", (h: string) => h.toUpperCase().replace("WHS-GIA-DUC-", "whs-gia-duc-")],
    ["two on two lines", (h: string) => `${h}\n${h}`], ["cut short", (h: string) => h.slice(0, 20)],
  ])("removes a hash %s", (_n, make) => expect(blurWorkHash(make("whs-gia-duc-12345678-1234-1234-1234-123456789abc"))).not.toMatch(/whs-gia-duc-[0-9a-fA-F]/));
});

describe("the block on the alert channel", () => {
  const run = (input: string) => spawnSync(hook, { input, encoding: "utf8" });
  it.each(["project-alert-system", "project-alert-system [abc123]"])("denies a message to %j", (to) => {
    const r = run(JSON.stringify({ tool_input: { to, message: "x" } }));
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
  it.each([[{ tool_input: { to: "someone-else" } }], [{ tool_input: {} }], [{}]])("leaves %j alone", (payload) => {
    const r = run(JSON.stringify(payload)); expect(r.status).toBe(0); expect(r.stdout).toBe("");
  });
});
