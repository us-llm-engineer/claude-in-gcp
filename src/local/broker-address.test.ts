// A work-hash is bound to its addresses: with a cloud peer's work-hash the broker runs a read or verify only of a DOC~UUID the delegation assigned to
// that peer; any other address is refused, and an address that cannot be checked (no Workflow server answered) is not read either.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { obsAssigned, runBroker, type ObsConfig } from "./observe.js";

const HASH = "whs-gia-duc-11111111-2222-4333-8444-555555555555", PEER = "adjust-coder-7", ASSIGNED = "web:page~aaaaaaaa-1111-4222-8333-444444444444";
let root = "", script = "", server: http.Server, url = "", saved: string | undefined, calls: string[] = [];
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-broker-addr-")); saved = process.env.QR_SUBSCRIPTIONS; process.env.QR_SUBSCRIPTIONS = root;
  script = path.join(root, "reader.sh"); fs.writeFileSync(script, "#!/bin/sh\necho \"passage of $2\"\n", { mode: 0o755 });
  const db = new DatabaseSync(path.join(root, "systems.sqlite"));
  db.exec("CREATE TABLE system (key TEXT PRIMARY KEY, qr_bin TEXT, qr_dir TEXT); CREATE TABLE system_work_hash (hash_sha256 TEXT PRIMARY KEY, peer TEXT, system_key TEXT); CREATE TABLE system_ref_conflict (doc TEXT, uuid TEXT); CREATE TABLE system_ref (doc TEXT, uuid TEXT, system_key TEXT)");
  db.prepare("INSERT INTO system VALUES ('k1', ?, ?)").run(script, root);
  db.prepare("INSERT INTO system_work_hash VALUES (?, ?, 'k1')").run(crypto.createHash("sha256").update(HASH).digest("hex"), PEER);
  db.close();
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x"); calls.push(u.pathname + u.search);
    if (u.pathname === "/api/projects") { res.end(JSON.stringify({ projects: [{ id: "p1" }] })); return; }
    if (u.pathname === "/api/projects/p1/observe/assigned") { res.end(JSON.stringify({ assigned: u.searchParams.get("peer") === PEER && u.searchParams.get("ref") === ASSIGNED })); return; }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => { server.close(); if (saved === undefined) delete process.env.QR_SUBSCRIPTIONS; else process.env.QR_SUBSCRIPTIONS = saved; fs.rmSync(root, { recursive: true, force: true }); });
const cfg = (over: Partial<ObsConfig> = {}): ObsConfig => ({ url, slug: "auto", qr: "", coordinator: "c", enforce: true, mirror_ban: true, demo_slugs: [], ...over });

describe("the broker reads only the addresses a work-hash was assigned", () => {
  it("an assigned DOC~UUID is read (read and verify)", async () => {
    const r = await runBroker({ script, argv: ["read", ASSIGNED], work_hash: HASH }, cfg());
    expect(r.status).toBe(200); expect((r.json as { stdout: string }).stdout).toMatch(/passage of web:page~aaaaaaaa/);
    expect((await runBroker({ script, argv: ["verify", ASSIGNED, "some words"], work_hash: HASH }, cfg())).status).toBe(200);
  });
  it("any other address is refused before the script runs, and says why", async () => {
    for (const ref of ["web:page~bbbbbbbb-1111-4222-8333-444444444444", "web:other~aaaaaaaa-1111-4222-8333-444444444444"]) {
      const r = await runBroker({ script, argv: ["read", ref], work_hash: HASH }, cfg());
      expect(r.status, ref).toBe(403); expect((r.json as { error: string }).error).toMatch(/not assigned to/);
    }
    expect((await runBroker({ script, argv: ["read"], work_hash: HASH }, cfg())).status).toBe(403);
  });
  it("no Workflow server answering means no read (fail closed), and the list commands are not address-bound", async () => {
    const down = cfg({ url: "http://127.0.0.1:9" });
    expect((await runBroker({ script, argv: ["read", ASSIGNED], work_hash: HASH }, down)).status).toBe(503);
    expect(await obsAssigned(PEER, ASSIGNED, down)).toBeNull();
    expect((await runBroker({ script, argv: ["doc", "list"], work_hash: HASH }, cfg())).status).toBe(200);
  });
});
