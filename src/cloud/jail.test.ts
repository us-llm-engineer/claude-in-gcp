// The jail planners (plan ~/.claude/plans/quick-read-delegation-passes.md): pure argument lists, so the isolation rules are checked without the cloud VM.
import { describe, expect, it } from "vitest";
import { MIRROR_ROOT, containerName, dockerRun, grantMount, jailUid, jailEnabled, jailLaunch, jailSourcesDir, jailUser, revokeMount } from "./jail.js";

const A = "11111111-aaaa-bbbb-cccc-000000000001", B = "22222222-aaaa-bbbb-cccc-000000000002";

describe("jailUser", () => {
  it("is stable, differs per session, and never contains the session id", () => {
    expect(jailUser(A)).toBe(jailUser(A)); expect(jailUser(A)).not.toBe(jailUser(B)); expect(jailUser(A)).toMatch(/^cj-[0-9a-f]{10}$/); expect(jailUser(A)).not.toContain("1111");
  });
  it("refuses anything that is not a plain session id", () => { for (const bad of ["", "short", "../../etc", "a b c d e f g h", "x".repeat(81)]) expect(() => jailUser(bad)).toThrow(/session id/); });
});

describe("jailLaunch", () => {
  const argv = jailLaunch({ sessionId: A, cwd: "/work/s1", command: ["claude", "--print"] });
  const has = (...seq: string[]) => argv.some((_, i) => seq.every((s, k) => argv[i + k] === s));
  it("runs as the session's own user, in a new namespace of everything but the network, and dies with its parent", () => {
    expect(argv.slice(0, 4)).toEqual(["sudo", "-n", "-u", jailUser(A)]);
    for (const f of ["--unshare-all", "--share-net", "--die-with-parent", "--new-session", "--clearenv"]) expect(argv).toContain(f);
  });
  it("binds only its own working folder, its own home and its own sources folder read-write; the system read-only", () => {
    expect(has("--bind", "/work/s1", "/work/s1")).toBe(true);
    expect(has("--bind", jailSourcesDir(A), "/work/s1/sources")).toBe(true);
    expect(has("--ro-bind", "/usr", "/usr")).toBe(true);
    const binds = argv.flatMap((a, i) => (a === "--bind" ? [argv[i + 1]!] : []));
    expect(binds).toHaveLength(3); expect(binds.some((b) => b.includes(jailUser(B)))).toBe(false);
  });
  it("never mentions the mirror of original-sources, another session's folder or the host's home", () => {
    expect(argv.join(" ")).not.toContain(MIRROR_ROOT); expect(argv.join(" ")).not.toContain("original-sources"); expect(argv.join(" ")).not.toContain("/home/user");
  });
  it("puts the command after the separator and refuses a bad folder or an empty command", () => {
    expect(argv.slice(-3)).toEqual(["--", "claude", "--print"].slice(0, 3)); expect(argv[argv.lastIndexOf("--") + 1]).toBe("claude");
    expect(() => jailLaunch({ sessionId: A, cwd: "/", command: ["x"] })).toThrow(/other than/); expect(() => jailLaunch({ sessionId: A, cwd: "rel", command: ["x"] }).length).not.toBe(0);
    expect(() => jailLaunch({ sessionId: A, cwd: "/work/s1", command: [] })).toThrow(/nothing to run/);
  });
});

describe("grantMount / revokeMount", () => {
  it("binds ONE file read-only into the session's sources folder, and never the mirror folder", () => {
    const cmds = grantMount({ sessionId: A, source: "web-0123456789abcdef.txt", name: "paper.txt" }), target = `${jailSourcesDir(A)}/paper.txt`;
    expect(cmds).toEqual([["install", "-m", "0444", "-o", String(jailUid(A)), "/dev/null", target], ["mount", "--bind", `${MIRROR_ROOT}/web-0123456789abcdef.txt`, target], ["mount", "-o", "remount,bind,ro", target]]);
  });
  it("refuses a name or source that would leave the folder", () => {
    for (const name of ["../x", "a/b", ".hidden", ""]) expect(() => grantMount({ sessionId: A, source: "web-1.txt", name })).toThrow(/plain name/);
    expect(() => grantMount({ sessionId: A, source: "../../etc/passwd", name: "x.txt" })).not.toThrow();   // reduced to its base name: only a file directly in the mirror can be bound
    expect(grantMount({ sessionId: A, source: "../../etc/passwd", name: "x.txt" })[1]![2]).toBe(`${MIRROR_ROOT}/passwd`);
  });
  it("revoke unmounts then removes the placeholder, in that order", () => {
    expect(revokeMount({ sessionId: A, name: "paper.txt" })).toEqual([["umount", `${jailSourcesDir(A)}/paper.txt`], ["rm", "-f", `${jailSourcesDir(A)}/paper.txt`]]);
  });
});

describe("switch", () => {
  it("is off unless CGCP_JAIL=1", () => { expect(jailEnabled({})).toBe(false); expect(jailEnabled({ CGCP_JAIL: "0" })).toBe(false); expect(jailEnabled({ CGCP_JAIL: "1" })).toBe(true); });
});

describe("dockerRun (one container per session)", () => {
  const argv = dockerRun({ sessionId: A, cwd: "/work/s1", image: "cgcp-session:1", command: ["claude", "--print"], env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1", FOO: "bar" } });
  const mounts = argv.flatMap((a, i) => (a === "--mount" ? [argv[i + 1]!] : []));
  it("has a stable name and uid per session, in the uid range, different for another session", () => {
    expect(containerName(A)).toBe(containerName(A)); expect(containerName(A)).not.toBe(containerName(B)); expect(containerName(A)).toMatch(/^cgcp-s-[0-9a-f]{10}$/);
    expect(jailUid(A)).toBeGreaterThanOrEqual(20000); expect(jailUid(A)).toBeLessThan(60000); expect(jailUid(A)).not.toBe(jailUid(B));
  });
  it("drops every capability, forbids gaining any, limits processes and memory, runs as the session's own uid", () => {
    for (const f of ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "--memory"]) expect(argv).toContain(f);
    expect(argv[argv.indexOf("--user") + 1]).toBe(`${jailUid(A)}:${jailUid(A)}`); expect(argv).not.toContain("--privileged"); expect(argv.join(" ")).not.toContain("--cap-add");
  });
  it("mounts only its working folder and its own sources folder (rslave, so a file bound later is visible); never the mirror or another session", () => {
    expect(mounts).toEqual([`type=bind,source=/work/s1,target=/work/s1`, `type=bind,source=${jailSourcesDir(A)},target=/home/user/sources,bind-propagation=rslave`]);
    expect(argv.join(" ")).not.toContain(MIRROR_ROOT); expect(argv.join(" ")).not.toContain(jailUser(B)); expect(argv.join(" ")).not.toContain("docker.sock");
  });
  it("passes only the named environment and puts the image and command last", () => {
    expect(argv.filter((a) => a.includes("=") && !a.startsWith("type=") && !a.includes("uid=")).sort()).toEqual(["ANTHROPIC_BASE_URL=http://127.0.0.1:1", "FOO=bar", "HOME=/home/session"].sort());
    expect(argv.slice(-3)).toEqual(["cgcp-session:1", "claude", "--print"]);
  });
  it("refuses a bad folder, image, command or environment name", () => {
    expect(() => dockerRun({ sessionId: A, cwd: "/", image: "i", command: ["x"] })).toThrow(/other than/);
    expect(() => dockerRun({ sessionId: A, cwd: "/w,x", image: "i", command: ["x"] })).toThrow(/comma/);
    expect(() => dockerRun({ sessionId: A, cwd: "/w", image: "bad image", command: ["x"] })).toThrow(/image/);
    expect(() => dockerRun({ sessionId: A, cwd: "/w", image: "i", command: [] })).toThrow(/nothing to run/);
    expect(() => dockerRun({ sessionId: A, cwd: "/w", image: "i", command: ["x"], env: { "bad-name": "1" } })).toThrow(/environment/);
  });
});
