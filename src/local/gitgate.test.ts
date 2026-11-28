// The git gate inside the cloud containers: the daemon pushes the hook bundle and the CLOUD rule file to the VM and, once the human switches it on,
// points the containers' ~/.gitconfig at the hooks. Everything here runs against a local stand-in for the VM (a folder); nothing touches the real VM (LCR: CI/CD is paused).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GitGateSync, SshGateTransport, gateHookScript, type GateTransport } from "./gitgate.js";
import { gitConfigText } from "./sync.js";

const WF_SRC = path.join(os.homedir(), ".claude", "mcp-servers", "visualize-work-flow", "src", "git-gate");
let tmp: string, wf: string, vm: string, dir: string, state: string, calls: { mirror: number; applied: number };
let compiled: string;
const mk = (p: string) => fs.mkdirSync(p, { recursive: true });
const cloudRules = (repos: object = {}, extra: object = {}) => JSON.stringify({ version: 1, written_at: "2026-11-14T10:00:00.000Z", repos, ...extra });

beforeAll(() => {
  compiled = fs.mkdtempSync(path.join(os.tmpdir(), "gg-bundle-")); fs.writeFileSync(path.join(compiled, "package.json"), '{"type":"module"}');
  execFileSync(path.join(os.homedir(), ".claude", "mcp-servers", "visualize-work-flow", "node_modules", ".bin", "tsc"), ["--outDir", compiled, "--rootDir", WF_SRC, "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "ES2022", "--strict", "--skipLibCheck", "--types", "node", path.join(WF_SRC, "hook-main.ts")], { cwd: path.dirname(WF_SRC) });
});
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gg-sync-"))); wf = path.join(tmp, "wf"); vm = path.join(tmp, "vm"); dir = path.join(vm, "git-gate"); state = path.join(tmp, "state.json"); calls = { mirror: 0, applied: 0 };
  mk(path.join(wf, "dist", "git-gate")); mk(path.join(wf, "data")); mk(vm);
  for (const f of ["hook-main.js", "hook.js", "decide.js"]) fs.copyFileSync(path.join(compiled, f), path.join(wf, "dist", "git-gate", f));
  fs.writeFileSync(path.join(wf, "data", "git-gates.cloud.json"), cloudRules());
  fs.writeFileSync(path.join(wf, "data", "git-gates.json"), JSON.stringify({ version: 1, repos: { "/local/only": { project: "secret-local", branches: {} } } }));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
const stand: (fail?: () => boolean, missing?: string[]) => GateTransport = (fail = () => false, missing = []) => ({
  mirror: async (stage) => { calls.mirror++; if (fail()) throw new Error("ssh: connection refused"); fs.rmSync(dir, { recursive: true, force: true }); fs.cpSync(stage, dir, { recursive: true }); },
  missingDirs: async () => missing,
});
const make = (o: { up?: () => boolean; fail?: () => boolean; missing?: string[]; wfDir?: string; apply?: () => Promise<void> } = {}) =>
  new GitGateSync({ workflowDir: o.wfDir ?? wf, stateFile: state, containerDir: dir, transport: stand(o.fail, o.missing), linkUp: o.up ?? (() => true), applyGitConfig: o.apply ?? (async () => { calls.applied++; }) });

describe("the hook script the containers run", () => {
  it("exports the rule file path, then execs node on the bundle's entry, passing git's arguments on", () => {
    const s = gateHookScript("/home/user/.cgcp/git-gate"); expect(s.startsWith("#!/bin/sh\n")).toBe(true);
    expect(s).toContain("export VWF_GIT_GATES='/home/user/.cgcp/git-gate/git-gates.json'"); expect(s).toContain("exec node '/home/user/.cgcp/git-gate/hook-main.js' \"$@\"");
  });
  it("refuses a folder that could break out of the quotes (space, quote, newline, dollar, relative)", () => {
    for (const bad of ["/a b", "/a'b", "/a\nb", "/a$b", "rel/dir", "/a;rm", ""]) expect(() => gateHookScript(bad), JSON.stringify(bad)).toThrow(/folder/);
  });
});

describe("the container's ~/.gitconfig", () => {
  it("without the gate it is exactly what it was (identity, gc off)", () => { expect(gitConfigText("Lead", "l@example.test")).toBe('[user]\n\tname = "Lead"\n\temail = "l@example.test"\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n'); });
  it("with the gate it adds core.hooksPath and keeps the identity", () => {
    const t = gitConfigText("Lead", "l@example.test", { hooksDir: "/home/user/.cgcp/git-gate/hooks" }); expect(t).toContain('[core]\n\thooksPath = "/home/user/.cgcp/git-gate/hooks"\n'); expect(t).toContain('name = "Lead"');
  });
  it("refuses a hooks folder with quotes or newlines", () => { for (const bad of ['/a"b', "/a\nb", "/a\\b"]) expect(() => gitConfigText("L", "l@example.test", { hooksDir: bad })).toThrow(); });
});

describe("switched off, nothing leaves this computer", () => {
  it("a tick pushes nothing and the hooks path is empty", async () => { const g = make(); expect((await g.tick()).action).toBe("idle"); expect(calls.mirror).toBe(0); expect(g.hooksPath()).toBeNull(); expect(fs.existsSync(dir)).toBe(false); });
  it("the switch survives a restart of the daemon (a second object reads it) and can be turned off again", async () => {
    make().enable(); const g2 = make(); expect(g2.enabled()).toBe(true); g2.disable(); expect(make().enabled()).toBe(false);
  });
});

describe("pushing", () => {
  it("pushes the bundle, the hooks and ONLY the cloud rule file, then the hooks path is available and the git config is re-applied once", async () => {
    const g = make(); g.enable(); const r = await g.tick(); expect(r.action).toBe("pushed");
    expect(fs.readdirSync(dir).sort()).toEqual(["decide.js", "git-gates.json", "hook-main.js", "hook.js", "hooks", "package.json"]);
    expect(fs.readdirSync(path.join(dir, "hooks")).sort()).toEqual(["pre-commit", "pre-merge-commit"]);
    expect(fs.readFileSync(path.join(dir, "git-gates.json"), "utf8")).toBe(cloudRules()); expect(JSON.stringify(fs.readdirSync(dir)) + fs.readFileSync(path.join(dir, "git-gates.json"), "utf8")).not.toMatch(/secret-local|local\/only/);
    for (const h of ["pre-commit", "pre-merge-commit"]) { const f = path.join(dir, "hooks", h); expect(fs.statSync(f).mode & 0o111).not.toBe(0); expect(fs.readFileSync(f, "utf8")).toBe(gateHookScript(dir)); }
    expect(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).type).toBe("module");
    expect(g.hooksPath()).toBe(path.join(dir, "hooks")); expect(calls.applied).toBe(1);
  });
  it("an unchanged tick does nothing; changed rules push again without re-applying the git config", async () => {
    const g = make(); g.enable(); await g.tick(); expect((await g.tick()).action).toBe("idle"); expect(calls.mirror).toBe(1);
    fs.writeFileSync(path.join(wf, "data", "git-gates.cloud.json"), cloudRules({ "/x/.git": { project: "p", head_ref: "main", branches: {} } })); expect((await g.tick()).action).toBe("pushed");
    expect(calls.mirror).toBe(2); expect(calls.applied).toBe(1); expect(JSON.parse(fs.readFileSync(path.join(dir, "git-gates.json"), "utf8")).repos["/x/.git"]).toBeTruthy();
  });
  it("only the CONTENT matters: a rewrite with the same rules (new written_at) does push, since the stamp is part of the file the hook reads; the same bytes do not", async () => {
    const g = make(); g.enable(); await g.tick(); const f = path.join(wf, "data", "git-gates.cloud.json");
    fs.writeFileSync(f, cloudRules()); expect((await g.tick()).action).toBe("idle");
    fs.writeFileSync(f, cloudRules({}, { written_at: "2026-11-14T10:00:05.000Z" })); expect((await g.tick()).action).toBe("pushed");
  });
  it("the link being down skips the push (and says why); the next tick with the link up pushes", async () => {
    let up = false; const g = make({ up: () => up }); g.enable(); const a = await g.tick(); expect(a.action).toBe("skipped"); expect(a.reason).toMatch(/link/); expect(calls.mirror).toBe(0);
    up = true; expect((await g.tick()).action).toBe("pushed");
  });
  it("no cloud rule file yet: skipped, and the hooks path stays empty (git would otherwise run hooks that refuse every commit)", async () => {
    fs.rmSync(path.join(wf, "data", "git-gates.cloud.json")); const g = make(); g.enable(); const r = await g.tick(); expect(r.action).toBe("skipped"); expect(r.reason).toMatch(/rule file/); expect(g.hooksPath()).toBeNull();
  });
  it("a rule file that is not valid is never pushed: the previous good copy on the VM stays", async () => {
    const g = make(); g.enable(); await g.tick(); const good = fs.readFileSync(path.join(dir, "git-gates.json"), "utf8");
    for (const bad of ["{not json", JSON.stringify({ version: 2, repos: {} }), JSON.stringify({ version: 1 }), JSON.stringify({ version: 1, repos: [] }), ""]) {
      fs.writeFileSync(path.join(wf, "data", "git-gates.cloud.json"), bad); const r = await g.tick(); expect(r.action, bad).toBe("failed"); expect(r.reason).toMatch(/rule file/);
      expect(fs.readFileSync(path.join(dir, "git-gates.json"), "utf8")).toBe(good);
    }
  });
  it("a transport failure is reported, keeps the hooks path as it was, and the next tick retries the same push", async () => {
    let fail = true; const g = make({ fail: () => fail }); g.enable(); const a = await g.tick(); expect(a.action).toBe("failed"); expect(a.reason).toMatch(/connection refused/); expect(g.hooksPath()).toBeNull(); expect(calls.applied).toBe(0);
    fail = false; expect((await g.tick()).action).toBe("pushed"); expect(g.hooksPath()).not.toBeNull();
  });
  it("a Workflow server that was never built has no bundle: failed with the way out, nothing pushed", async () => {
    fs.rmSync(path.join(wf, "dist"), { recursive: true }); const g = make(); g.enable(); const r = await g.tick(); expect(r.action).toBe("failed"); expect(r.reason).toMatch(/build/i); expect(calls.mirror).toBe(0);
  });
  it("switching off removes the hooks path at once (the git config is re-applied) and leaves the pushed files alone", async () => {
    const g = make(); g.enable(); await g.tick(); g.disable(); await g.settle(); expect(g.hooksPath()).toBeNull(); expect(calls.applied).toBe(2); expect(fs.existsSync(path.join(dir, "hooks", "pre-commit"))).toBe(true);
  });
  it("a git config rewrite that failed (link down) is retried on the next tick - also after switching OFF, so the gate cannot stay on the VM by accident", async () => {
    let fail = false, n = 0; const g = make({ apply: async () => { n++; if (fail) throw new Error("rsync: link down"); } });
    g.enable(); await g.tick(); expect(n).toBe(1); fail = true; g.disable(); await g.settle(); expect(n).toBe(2); expect(g.status().lastError).toMatch(/git config/);
    fail = false; await g.tick(); await g.settle(); expect(n).toBe(3); expect(g.status().lastError).toBeNull(); await g.tick(); await g.settle(); expect(n).toBe(3);
  });
  it("switching on re-applies the git config only once the push has worked", async () => {
    const g = make(); g.enable(); expect(calls.applied).toBe(0); await g.tick(); expect(calls.applied).toBe(1);
  });
  it("switching off and on again after a push re-applies the git config at once (the files are already there), and a third switch-on while on does nothing", async () => {
    const g = make(); g.enable(); await g.tick(); g.disable(); await g.settle(); expect(calls.applied).toBe(2); g.enable(); await g.settle(); expect(calls.applied).toBe(3); expect(g.hooksPath()).not.toBeNull(); g.enable(); await g.settle(); expect(calls.applied).toBe(3);
  });
  it("status says what is switched on, when it last pushed, why not, and which rule keys the VM does not have", async () => {
    const g = make({ missing: ["/not/on/the/vm/.git"] }); g.enable(); fs.writeFileSync(path.join(wf, "data", "git-gates.cloud.json"), cloudRules({ "/not/on/the/vm/.git": { project: "p", head_ref: "main", branches: {} } }));
    await g.tick(); const s = g.status(); expect(s).toMatchObject({ enabled: true, pushed: true, missingKeys: ["/not/on/the/vm/.git"] }); expect(Date.parse(s.lastPushedAt!)).toBeGreaterThan(Date.now() - 60_000); expect(s.lastError).toBeNull();
  });
});

describe("the real transport builds its commands from fixed parts", () => {
  it("mirrors with ssh mkdir then rsync --delete, and asks the VM which rule keys exist, quoting every path", async () => {
    const log: string[][] = []; const t = new SshGateTransport({ ssh: async (c) => { log.push(["ssh", c]); return { stdout: "/b/.git\n" }; }, rsync: async (a) => { log.push(["rsync", ...a]); }, host: "cgcp-vm", mountDir: "/mnt/cgcp", dir: "/home/user/.cgcp/git-gate" });
    await t.mirror("/tmp/stage"); expect(log[0]).toEqual(["ssh", "mkdir -p '/mnt/cgcp/home/user/.cgcp/git-gate'"]); expect(log[1]).toEqual(["rsync", "--delete", "--chmod=D755,F755", "/tmp/stage/", "cgcp-vm:/mnt/cgcp/home/user/.cgcp/git-gate/"]);
    expect(await t.missingDirs(["/a/.git", "/b/.git"])).toEqual(["/b/.git"]); expect(log[2]![1]).toContain("'/mnt/cgcp/a/.git'");
  });
  it("refuses a path with a quote or newline instead of passing it to a shell", async () => {
    const t = new SshGateTransport({ ssh: async () => ({ stdout: "" }), rsync: async () => {}, host: "h", mountDir: "/mnt/cgcp", dir: "/home/user/.cgcp/git-gate" });
    await expect(t.missingDirs(["/a'; rm -rf /; '"])).rejects.toThrow(/path/); await expect(t.missingDirs(["/a\nb"])).rejects.toThrow(/path/);
  });
});

describe("real git against the staged copy (the container's view)", () => {
  let repo: string, cfg: string;
  const env = () => ({ ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_SYSTEM: "/dev/null", HOME: tmp });
  const git = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8", env: env() });
  const ok = (...a: string[]) => { const r = git(...a); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
  const commit = (m: string) => git("commit", "-q", "--allow-empty", "-m", m);
  const rules = (branches: object, extra: object = {}) => cloudRules({ [path.join(fs.realpathSync(repo), ".git")]: { project: "pz", head_ref: "main", branches: { "feat-a": { session: "coder-a", session_id: "sid-a", author: null, base_sha: null, max_commits: 3, unread: [], ...branches } }, ...extra } });
  const push = async (g: GitGateSync, body: string) => { fs.writeFileSync(path.join(wf, "data", "git-gates.cloud.json"), body); return g.tick(); };
  beforeEach(async () => {
    repo = path.join(tmp, "repo"); cfg = path.join(tmp, "gitconfig"); execFileSync("git", ["init", "-q", "-b", "main", repo], { env: env() });
    fs.writeFileSync(cfg, gitConfigText("Lead", "lead@example.test"));
    ok("commit", "-q", "--allow-empty", "-m", "root"); ok("branch", "feat-a");
  });
  const withGate = async (body: string) => { const g = make(); g.enable(); const r = await push(g, body); expect(r.action).toBe("pushed"); fs.writeFileSync(cfg, gitConfigText("Lead", "lead@example.test", { hooksDir: g.hooksPath()! })); return g; };

  it("a commit on main is refused and a commit on the registered branch passes - by git itself, through the global config only (the repository's own config is untouched)", async () => {
    await withGate(rules({})); const before = fs.readFileSync(path.join(repo, ".git", "config"), "utf8");
    const m = commit("on main"); expect(m.status).not.toBe(0); expect(m.stderr).toMatch(/nobody commits on main/);
    ok("checkout", "-q", "feat-a"); expect(commit("mine").status).toBe(0); expect(fs.readFileSync(path.join(repo, ".git", "config"), "utf8")).toBe(before);
  });
  it("an unread entry blocks the commit; a newer push with the entry cleared lets it through (what the coder's read does)", async () => {
    const g = await withGate(rules({ unread: ["web:doc-a~aaaaaaaa"] })); ok("checkout", "-q", "feat-a");
    const a = commit("x"); expect(a.status).not.toBe(0); expect(a.stderr).toMatch(/1 assigned reading/);
    await push(g, rules({ unread: [] }, {})); expect(commit("y").status).toBe(0);
  });
  it("the merge hook is wired too: a merge commit on main is refused", async () => {
    await withGate(rules({})); ok("checkout", "-q", "feat-a"); expect(commit("a").status).toBe(0); ok("checkout", "-q", "main");
    const m = git("merge", "--no-ff", "-m", "merge", "feat-a"); expect(m.status).not.toBe(0); expect(m.stderr).toMatch(/nobody commits on main/);
  });
  it("a repository the rules do not list is not gated", async () => {
    await withGate(cloudRules({})); expect(commit("anywhere").status).toBe(0);
  });
  it("if the pushed rule file is deleted on the VM the hook fails closed", async () => {
    await withGate(rules({})); fs.rmSync(path.join(dir, "git-gates.json")); ok("checkout", "-q", "feat-a"); const r = commit("x"); expect(r.status).not.toBe(0); expect(r.stderr).toMatch(/lack of gate rules/);
  });
  it("switched off, the config has no hooks path and nothing is gated", async () => {
    const g = await withGate(rules({})); g.disable(); fs.writeFileSync(cfg, gitConfigText("Lead", "lead@example.test", g.hooksPath() ? { hooksDir: g.hooksPath()! } : undefined)); expect(commit("on main again").status).toBe(0);
  });
});
