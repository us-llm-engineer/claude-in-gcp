import { describe, expect, it } from "vitest";
import { blurWorkHash, brokerAllows, parseRef, privateBlock, runBroker } from "./observe.js";
import { oneQr } from "./qrsystems.js";

const H = "whs-gia-duc-12345678-1234-1234-1234-123456789abc";

describe("blurring", () => {
  it("removes a whole hash, a cut-off hash and several at once", () => {
    expect(blurWorkHash(`use ${H} now`)).toBe("use [work-hash removed] now");
    expect(blurWorkHash("whs-gia-duc-1234...")).toBe("[work-hash removed]...");
    expect(blurWorkHash(`${H} ${H}`)).not.toContain("whs-gia-duc");
  });
  it("leaves other text alone", () => { expect(blurWorkHash("whs is not a hash")).toBe("whs is not a hash"); });
});
describe("references", () => {
  it("splits on the last tilde", () => { expect(parseRef("page:a.b~84de2723")).toEqual({ doc: "page:a.b", uuid: "84de2723" }); });
  it("refuses a malformed reference", () => { expect(() => parseRef("nope")).toThrow(); expect(() => parseRef("a~xyz")).toThrow(); });
  it("the private block says what to read, or says plainly to read nothing", () => {
    expect(privateBlock(H, [{ doc: "d", uuid: "u" }], "/q")).toContain("- d~u");
    expect(privateBlock(H, [], "/q")).toContain("assigns no research reading");
  });
});
describe("the broker", () => {
  it("runs read commands only", () => {
    for (const a of [["read", "x"], ["verify", "x", "w"], ["audit"], ["check", "f"], ["doc", "list"], ["extract", "list", "d"], ["reader", "new", "n"]]) expect(brokerAllows(a)).toBe(true);
    for (const a of [[], ["doc", "add", "n", "p"], ["extract", "add", "d"], ["extract", "rm", "d"], ["coordinator", "add", "x"], ["workhash", "ensure", "p"], ["init"], ["read", "x", "--as", "me"], ["doc", "list", "--as=me"]]) expect(brokerAllows(a)).toBe(false);
  });
  it("refuses a missing or malformed hash, a write, and any script but the one qr before running anything", async () => {
    // One qr: /bin/true stands for the one script; the pinned system is a folder. A mirrored per-folder copy (here /bin/echo) is refused.
    const keep = process.env.CGCP_QR_SCRIPT; process.env.CGCP_QR_SCRIPT = "/bin/true";
    try {
      const cfg = { url: "", slug: "", qr: "/tmp", coordinator: "", enforce: false, mirror_ban: false, demo_slugs: [] };
      expect((await runBroker({ script: "/bin/true", argv: ["doc", "list"] }, cfg)).status).toBe(403);
      expect((await runBroker({ script: "/bin/true", argv: ["doc", "list"], work_hash: "bad" }, cfg)).status).toBe(403);
      expect((await runBroker({ script: "/bin/true", argv: ["doc", "add", "n"], work_hash: H }, cfg)).status).toBe(403);
      const copy = await runBroker({ script: "/bin/echo", argv: ["doc", "list"], work_hash: H }, cfg);
      expect(copy.status).toBe(403); expect(JSON.stringify(copy.json)).toMatch(/copies of qr are banned/);
      expect((await runBroker({ script: "/bin/true", argv: ["doc", "list"], work_hash: H }, cfg)).status).toBe(200);
    } finally { if (keep === undefined) delete process.env.CGCP_QR_SCRIPT; else process.env.CGCP_QR_SCRIPT = keep; }
  });
});

// the private section tells a cloud agent how to use qr: the existing -h flag, the commands it may run, and how to see a document's extractions.
describe("the private block teaches qr usage", () => {
  const refs = [{ doc: "d", uuid: "u" }];
  it.each([["no references", []], ["one reference", refs], ["a set", [{ doc: "d", uuid: "u", box: 1, box_desc: "why" }]]])("%s: -h on a read command, the allowed commands, and extract list", (_n, r) => {
    // One qr: the command printed is the one script whatever system the delegation draws on; the work-hash names the system.
    const t = privateBlock(H, r as never, "/some/system/folder");
    expect(t).toMatch(/-h/); expect(t).toContain(`${oneQr()} extract list -h --work-hash <your work-hash>`); expect(t).not.toContain("/some/system/folder");
    for (const c of ["read", "verify", "check", "audit", "doc list", "extract list DOC", "var list"]) expect(t, c).toContain(c);
    expect(t).toMatch(/report a needed change to your delegator/);
  });
  it("it never offers a command the broker refuses (every named command is allowed), and repeats no real hash", () => {
    for (const a of [["read", "x"], ["verify", "x"], ["check", "f"], ["audit"], ["doc", "list"], ["extract", "list", "d"], ["var", "list"], ["extract", "list", "-h"]]) expect(brokerAllows(a), a.join(" ")).toBe(true);
    expect(privateBlock(H, refs, "/q").split(H).length - 1).toBe(1);
  });
});

describe("the broker passes the requested filter and pagination flags but still refuses any write", () => {
  it("doc list and extract list with --search, --field, --limit, --page-num, --any are allowed", () => {
    for (const a of [["doc", "list", "--search", "payments rails", "--limit", "5", "--page-num", "2"], ["extract", "list", "d", "--search", "x", "--field", "note", "--field", "author", "--any"]]) expect(brokerAllows(a), a.join(" ")).toBe(true);
  });
  it("the same flags never smuggle a write: --as anywhere, or a write action, is still refused", () => {
    for (const a of [["doc", "list", "--search", "x", "--as", "me"], ["doc", "list", "--as=me"], ["extract", "add", "d", "--search", "x"], ["doc", "add", "n", "p", "--limit", "5"]]) expect(brokerAllows(a), a.join(" ")).toBe(false);
  });
});

// LCR case 3 (2026-11-14): the closed flag of a Receiver's message whose tool schema has no closed parameter.
import { effectiveClosed as eff } from "./observe.js";
describe("effectiveClosed: the first-line FINAL REPORT closed=true of a Receiver", () => {
  it("an explicit closed=true always closes", () => { expect(eff(true, "anything", false)).toBe(true); expect(eff(true, "anything", true)).toBe(true); });
  it("the first line closes a Receiver's message when no closed flag was given (undefined) or was false", () => {
    expect(eff(undefined, "FINAL REPORT closed=true\nbody", false)).toBe(true);
    expect(eff(false, "FINAL REPORT closed=true\nbody", false)).toBe(true);
  });
  it("case and leading spaces do not matter; a word boundary does", () => {
    expect(eff(undefined, "  final report closed=true.", false)).toBe(true);
    expect(eff(undefined, "FINAL REPORT closed=trueX", false)).toBe(false);
  });
  it("a sentence that merely contains it on a later line does not close", () => {
    expect(eff(undefined, "hello\nFINAL REPORT closed=true", false)).toBe(false);
    expect(eff(undefined, "", false)).toBe(false);
  });
  it("a message to an Authority never closes by its text (the Authority may not close a delegation)", () => {
    expect(eff(undefined, "FINAL REPORT closed=true\nbody", true)).toBe(false);
  });
  it("an explicit closed=false from a Receiver with no such first line stays open", () => {
    expect(eff(false, "a plain report", false)).toBe(false);
  });
});

