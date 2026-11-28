// The daemon's side of the per-session sources (plan ~/.claude/plans/quick-read-delegation-passes.md, option A): which file, what name, which commands; the VM is never touched.
import { describe, expect, it } from "vitest";
import { grantSources, jailSourceName, snapshotOf, type JailDeps } from "./jailbroker.js";

const SID = "11111111-aaaa-bbbb-cccc-000000000001";
const sys = [{ qr_bin: "/s1/qr", qr_dir: "/s1" }, { qr_bin: "/s2/qr", qr_dir: "/s2" }];
const row = (name: string, path: string) => `${name}\tok\t10 bytes\tabcdef123456\t${path}\tweb https://x (snapshot 2026)`;

describe("jailSourceName", () => {
  it("is plain, lower case, ends in .txt, and is stable", () => {
    expect(jailSourceName("web:arxiv-consensus-clustering-1203")).toBe("web-arxiv-consensus-clustering-1203.txt");
    expect(jailSourceName("NB:Some Notebook/q1")).toBe("nb-some-notebook-q1.txt");
    expect(jailSourceName("web:a")).toBe(jailSourceName("web:a"));
  });
  it("never starts with a dot or a dash and never exceeds a sane length", () => { expect(jailSourceName("..hidden")).toBe("hidden.txt"); expect(jailSourceName("x".repeat(500)).length).toBeLessThanOrEqual(94); });
});

describe("snapshotOf", () => {
  it("returns the snapshot path of the system that has the document, and asks the next system when the first has not", async () => {
    const asked: string[] = [];
    const run = async (dir: string) => { asked.push(dir); return dir === "/s2" ? row("web:a", "/s2/sources/web-1.txt") + "\n" : ""; };
    expect(await snapshotOf("web:a", sys, run)).toBe("/s2/sources/web-1.txt"); expect(asked).toEqual(["/s1", "/s2"]);   // asked by system folder: the one qr runs on each
  });
  it("accepts the shared original-sources folder and refuses a document registered from a file", async () => {
    expect(await snapshotOf("web:a", sys, async () => row("web:a", "/home/u/.claude/mcp-servers/quick-read/original-sources/web-1.txt"))).toMatch(/original-sources/);
    expect(await snapshotOf("web:a", sys, async () => row("web:a", "/home/u/notes/paper.txt"))).toBeNull();
  });
  it("matches the exact name only and survives a system whose qr fails", async () => {
    expect(await snapshotOf("web:a", sys, async () => row("web:ab", "/s1/sources/x.txt"))).toBeNull();
    expect(await snapshotOf("web:a", sys, async (dir) => { if (dir === "/s1") throw new Error("boom"); return row("web:a", "/s2/sources/y.txt"); })).toBe("/s2/sources/y.txt");
  });
});

describe("grantSources", () => {
  const deps = (files: Record<string, string | null>, log: string[]): JailDeps => ({ snapshotOf: async (d) => files[d] ?? null, ssh: async (c) => { log.push("ssh " + c); }, rsync: async (a) => { log.push("rsync " + a.join(" ")); } });
  it("copies each snapshot to the mirror once and runs ensure then grant on the VM with the session's own folder", async () => {
    const log: string[] = [], r = await grantSources(SID, ["web:a"], deps({ "web:a": "/s1/sources/web-0123.txt" }, log));
    expect(r).toEqual({ granted: [{ doc: "web:a", name: "web-a.txt" }], failed: [] });
    expect(log[0]).toMatch(/^rsync --rsync-path sudo mkdir -p \/srv\/cgcp\/original-sources && sudo rsync --chmod=F444 \/s1\/sources\/web-0123.txt cgcp-vm:\/srv\/cgcp\/original-sources\/web-0123.txt$/);
    expect(log[1]).toBe(`ssh sudo /usr/local/libexec/cgcp-jail-broker ensure '${SID}' && sudo /usr/local/libexec/cgcp-jail-broker grant '${SID}' 'web-0123.txt' 'web-a.txt'`);
  });
  it("one failing source never stops the others, and the failure says why", async () => {
    const log: string[] = [], d = deps({ "web:a": "/s1/sources/a.txt", "web:c": "/s1/sources/c.txt" }, log);
    const r = await grantSources(SID, ["web:a", "web:missing", "web:c"], d);
    expect(r.granted.map((g) => g.doc)).toEqual(["web:a", "web:c"]); expect(r.failed).toEqual([{ doc: "web:missing", reason: "no snapshot of this source is registered here" }]);
    const bad = await grantSources(SID, ["web:a"], { ...d, ssh: async () => { throw new Error("link is down"); } });
    expect(bad.failed[0]!.reason).toMatch(/link is down/);
  });
  it("quotes a hostile session id so it cannot run anything else on the VM", async () => {
    const log: string[] = []; await grantSources("a'; rm -rf /; echo '", ["web:a"], deps({ "web:a": "/s1/sources/a.txt" }, log));
    expect(log.find((l) => l.startsWith("ssh"))).toContain(`'a'\\''; rm -rf /; echo '\\'''`);
  });
});
