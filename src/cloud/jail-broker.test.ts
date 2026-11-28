// The root broker on the VM (bin/cgcp-jail-broker): its user and uid are the same function as jail.ts, and it refuses anything that could leave the mirror or the session's folder. --dry-run runs nothing.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { grantMount, jailSourcesDir, jailUid, jailUser } from "./jail.js";

const BROKER = path.resolve(__dirname, "../../bin/cgcp-jail-broker");
const env = { ...process.env, CGCP_JAIL_ROOT: "/srv/cgcp/jails", CGCP_MIRROR: "/srv/cgcp/original-sources" };
const broker = (...a: string[]) => spawnSync("python3", [BROKER, ...a], { encoding: "utf8", env });
const A = "11111111-aaaa-bbbb-cccc-000000000001", B = "22222222-aaaa-bbbb-cccc-000000000002";

describe("plan: one function in two languages", () => {
  it("gives the same user, uid and sources folder as jail.ts for several session ids", () => {
    for (const sid of [A, B, "abcdefgh", "x".repeat(80), "a.b_c-d.e_f"]) {
      const r = JSON.parse(broker("plan", sid).stdout);
      expect(r).toEqual({ user: jailUser(sid), uid: jailUid(sid), sources: jailSourcesDir(sid) });
    }
  });
  it("refuses a session id that is not plain", () => { for (const bad of ["", "short", "../../x", "a b c d e f g h"]) expect(broker("plan", bad).status).toBe(2); });
});

describe("grant --dry-run", () => {
  it("prints exactly the commands jail.ts grantMount plans (the install, the bind, the read-only remount)", () => {
    const out = broker("grant", A, "web-0123456789abcdef.txt", "paper.txt", "--dry-run").stdout.trim().split("\n").filter((l) => /^(install -m|mount )/.test(l));
    const planned = grantMount({ sessionId: A, source: "web-0123456789abcdef.txt", name: "paper.txt" }).map((c) => c.join(" "));
    expect(out).toEqual(planned);
  });
  it("refuses a name or source that leaves the folder", () => {
    for (const name of ["../x", "a/b", ".hidden"]) expect(broker("grant", A, "web-1.txt", name, "--dry-run").status).toBe(2);
    for (const src of ["../../etc/passwd", "/etc/passwd", "a/b.txt"]) expect(broker("grant", A, src, "x.txt", "--dry-run").status).toBe(2);
  });
  it("refuses a wrong number of arguments and an unknown command", () => { expect(broker("grant", A, "x", "--dry-run").status).toBe(2); expect(broker("frobnicate", A).status).toBe(2); expect(broker().status).toBe(2); });
  it("needs root unless it is a dry run or a plan", () => { expect(broker("ensure", A).status).toBe(2); expect(broker("ensure", A, "--dry-run").status).toBe(0); });
});
