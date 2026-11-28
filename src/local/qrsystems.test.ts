// The global index in the daemon: a work-hash and a DOC~UUID each name ONE system; no qr path is built in. REAL systems run by the skill's ONE qr
//, a temp index folder.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pickQr, resolveRefs, runBroker, workHash, type ObsConfig } from "./observe.js";
import { indexFile, oneQr, registeredSystems, subscribedSystems, systemOfRef, systemOfWorkHash, systemsOfPeer } from "./qrsystems.js";
import { qrIgnoresFor } from "./sync.js";

const QR = oneQr();
const HAVE_QR = fs.existsSync(QR);   // a machine without the quick-read skill (a CI runner) skips this suite instead of crashing
const U1 = "11111111-2222-4333-8444-555555555551", U2 = "11111111-2222-4333-8444-555555555552", U3 = "11111111-2222-4333-8444-555555555553";
const cfg: ObsConfig = { url: "", slug: "", qr: "", coordinator: "lead", enforce: false, mirror_ban: false, demo_slugs: [] };
let root: string, subs: string, saved: string | undefined, A: string, B: string, hashA: string, hashB: string;

function system(name: string, folder: string, doc: string, uuid: string): string {
  const d = path.join(root, name, folder); fs.mkdirSync(d, { recursive: true });
  const qr = (...a: string[]) => execFileSync(QR, a, { encoding: "utf8", env: { ...process.env, QR_SUBSCRIPTIONS: subs, QR_SOURCE: "system", QR_SYSTEM: d }, cwd: root });
  qr("init", "--coordinators", "lead");
  const f = path.join(root, name, `${doc}.txt`); fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => `line ${i + 1} of ${doc}`).join("\n") + "\n");
  qr("doc", "add", doc, f, "--as", "lead");
  qr("extract", "add", doc, "--lines", "1-3=the first lines", "--uuid", uuid, "--note", "n", "--as", "lead");
  return d;
}

beforeAll(async () => {
  if (!HAVE_QR) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-qrsys-")); subs = path.join(root, "subs"); saved = process.env.QR_SUBSCRIPTIONS; process.env.QR_SUBSCRIPTIONS = subs;
  A = system("one", "quick-read-scripts", "paper", U1); B = system("two", "any-other-name", "notes", U2);
  hashA = await workHash("coder-a", cfg, A); hashB = await workHash("coder-b", cfg, B);
}, 120_000);
afterAll(() => { if (!HAVE_QR) return; if (saved === undefined) delete process.env.QR_SUBSCRIPTIONS; else process.env.QR_SUBSCRIPTIONS = saved; fs.rmSync(root, { recursive: true, force: true }); });

describe.skipIf(!HAVE_QR)("the index reader", () => {
  it("a DOC~UUID names the one system that holds it, by the full UUID or a cut of eight or more characters", () => {
    expect(systemOfRef("paper", U1)).toMatchObject({ qr_dir: A, qr_bin: QR });
    expect(systemOfRef("paper", U1.slice(0, 8))).toMatchObject({ qr_dir: A });
    expect(systemOfRef("notes", U2.toUpperCase())).toMatchObject({ qr_dir: B });
    expect(systemOfRef("paper", U1.slice(0, 7))).toBeNull(); expect(systemOfRef("paper", U2)).toBeNull(); expect(systemOfRef("nodoc", U1)).toBeNull();
  });
  it("a work-hash names the one system that issued it (looked up by SHA-256), and the hash is not in the index", () => {
    expect(systemOfWorkHash(hashA)).toMatchObject({ qr_dir: A, peer: "coder-a" });
    expect(systemOfWorkHash(hashB)).toMatchObject({ qr_dir: B, peer: "coder-b" });
    expect(systemOfWorkHash(hashA + "0")).toBeNull();
    expect(fs.readFileSync(indexFile()).includes(Buffer.from(hashA.slice(12)))).toBe(false);
  });
  it("a reference held by two systems is an error, not a guess", () => {
    const c = execFileSync("python3", ["-c", `import sqlite3;c=sqlite3.connect(${JSON.stringify(indexFile())});c.execute("insert into system_ref_conflict values('paper',?,(select key from system where qr_dir=?),'now')",(${JSON.stringify(U1)},${JSON.stringify(B)}));c.commit()`]);
    try { expect(systemOfRef("paper", U1)).toMatchObject({ error: expect.stringMatching(/more than one system/) }); }
    finally { execFileSync("python3", ["-c", `import sqlite3;c=sqlite3.connect(${JSON.stringify(indexFile())});c.execute("delete from system_ref_conflict");c.commit()`]); }
    expect(c).toBeDefined();
  });
  it("lists the registered systems (each a data folder with no qr in it) and, separately, the ones a project subscribed to", () => {
    expect(registeredSystems().map((s) => s.qr_dir).sort()).toEqual([A, B].sort());
    for (const d of [A, B]) expect(fs.existsSync(path.join(d, "qr"))).toBe(false);
    expect(subscribedSystems()).toEqual([]);
    expect(systemsOfPeer("coder-a").map((s) => s.qr_dir)).toEqual([A]); expect(systemsOfPeer("nobody")).toEqual([]);
  });
});

describe.skipIf(!HAVE_QR)("pickQr: one system serves a delegation, named by its folder", () => {
  it("the references decide: the one system that holds all of them", () => {
    expect(pickQr([`paper~${U1}`], "coder-a", cfg)).toBe(A);
    expect(pickQr([`notes~${U2.slice(0, 8)}`], "fresh-peer", cfg)).toBe(B);
  });
  it("refuses references from two systems, an unknown reference and a malformed one, naming the reason", () => {
    expect(() => pickQr([`paper~${U1}`, `notes~${U2}`], "p", cfg)).toThrow(/2 different systems of references/);
    expect(() => pickQr([`paper~${U3}`], "p", cfg)).toThrow(/no system of references holds/);
    expect(() => pickQr(["garbage"], "p", cfg)).toThrow(/DOC~UUID/);
  });
  it("with no reference: the system where the peer already has a work-hash; else the one subscribed system; else a refusal that says why", () => {
    expect(pickQr([], "coder-b", cfg)).toBe(B);
    expect(() => pickQr([], "fresh-peer", cfg)).toThrow(/2 systems of references are registered; name a reference/);
    const key = execFileSync("python3", ["-c", `import sqlite3;print(sqlite3.connect(${JSON.stringify(indexFile())}).execute("select key from system where qr_dir=?",(${JSON.stringify(A)},)).fetchone()[0])`], { encoding: "utf8" }).trim();
    const sub = path.join(subs, `${key}__00000000-0000-4000-8000-0000000000a1.json`); fs.writeFileSync(sub, "{}");
    try { expect(pickQr([], "fresh-peer", cfg)).toBe(A); expect(subscribedSystems().map((s) => s.qr_dir)).toEqual([A]); }
    finally { fs.rmSync(sub); }
  });
  it("a pinned system in the configuration wins: a folder, or (older configurations) a qr path inside it", () => {
    expect(pickQr([`paper~${U1}`], "p", { ...cfg, qr: "/srv/refs" })).toBe("/srv/refs");
    expect(pickQr([`paper~${U1}`], "p", { ...cfg, qr: "/srv/refs/qr" })).toBe("/srv/refs");
  });
});

describe.skipIf(!HAVE_QR)("resolveRefs and the broker use the system the index names, through the one qr", () => {
  it("resolveRefs completes a cut UUID through the right system", async () => {
    expect(await resolveRefs([`paper~${U1.slice(0, 8)}`], cfg)).toEqual([{ doc: "paper", uuid: U1 }]);
    expect(await resolveRefs([`notes~${U2}`], cfg, B)).toEqual([{ doc: "notes", uuid: U2 }]);
    await expect(resolveRefs([`paper~${U3}`], cfg)).rejects.toThrow(/no system of references holds/);
  });
  it("a cloud read runs in the system that issued the work-hash, and only when the script it ran IS the one qr (a per-folder copy is refused)", async () => {
    const ok = await runBroker({ script: QR, argv: ["extract", "list", "notes"], work_hash: hashB }, cfg);
    expect(ok.status).toBe(200); expect(ok.json).toMatchObject({ code: 0, stdout: expect.stringContaining(`notes~${U2}`) });
    const other = await runBroker({ script: QR, argv: ["extract", "list", "paper"], work_hash: hashB }, cfg);   // a hash of B reads B: A's document is not there
    expect(JSON.stringify(other.json)).not.toContain(U1);
    expect((await runBroker({ script: path.join(B, "qr"), argv: ["extract", "list", "notes"], work_hash: hashB }, cfg)).status).toBe(403);   // a per-folder copy path
    expect((await runBroker({ script: QR, argv: ["extract", "list", "notes"], work_hash: "whs-gia-duc-00000000-0000-4000-8000-000000000000" }, cfg)).json).toMatchObject({ error: expect.stringMatching(/no system of references issued/) });
    expect((await runBroker({ script: QR, argv: ["extract", "list", "notes"], work_hash: "nonsense" }, cfg)).status).toBe(403);
    expect((await runBroker({ script: QR, argv: ["extract", "add", "notes", "--as", "lead"], work_hash: hashB }, cfg)).status).toBe(403);   // only read commands
  });
});

describe.skipIf(!HAVE_QR)("the cloud mirror keeps every registered system's databases home, whatever its folder is called", () => {
  it("one anchored ignore per system inside the mirrored folder, a system at the root, and none for a system outside it", () => {
    expect(qrIgnoresFor(root, [A, B])).toEqual(expect.arrayContaining(["/one/quick-read-scripts/*.sqlite*", "/two/any-other-name/*.sqlite*"]));
    expect(qrIgnoresFor(A, [A])).toContain("/*.sqlite*");
    expect(qrIgnoresFor(path.join(root, "one"), [A, B])).toEqual(expect.not.arrayContaining(["/two/any-other-name/*.sqlite*"]));
    expect(qrIgnoresFor("/elsewhere", [A, B])).toEqual(["**/exact-read-v2/originals", "**/quick-read-scripts/*.sqlite*"]);   // the floor stays
    expect(qrIgnoresFor(path.join(root, "on"), [A])).toEqual(["**/exact-read-v2/originals", "**/quick-read-scripts/*.sqlite*"]);   // ".../on" is a string prefix of ".../one/..." but not its parent folder: nothing is added
  });
});
