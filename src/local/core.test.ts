import { describe, expect, it } from "vitest";
import { agentsList, originOf, peerEnvelope, procStartOf } from "./peers.js";
import { claudeVersionOf, writeIfChanged } from "./remote.js";
import { retryConnect } from "../cloud/retry.js";
import { makeDebugLog, redact } from "../shared/debuglog.js";
import { checkFolder, checkSyncRoots, conflictItems, describeChanges, gitConfigText, inPool, ignoreArgs, insideWorkflowUi, newKeyFiles, summarize, syncRoots, workflowUiDirs, workflowUiIgnores } from "./sync.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { selectServers } from "./gateway.js";
import { machineTypeOf, makeVm } from "./vm.js";

describe("sender declaration passed to the cloud session", () => {
  it("passes on the declared sender", () => {
    expect(originOf('<cross-session-message from="uds:/x" from-name="peer" from-mode="bypass">\nhi\n</cross-session-message>')).toEqual({ kind: "peer", from: "uds:/x", name: "peer", fromMode: "bypass" });
  });
  it("keeps a prompting sender prompting", () => expect(originOf('<cross-session-message from="a" from-mode="prompting">x</cross-session-message>')?.fromMode).toBe("prompting"));
  it("never upgrades an undeclared or unknown class", () => {
    expect(originOf('<cross-session-message from="a">x</cross-session-message>')?.fromMode).toBeUndefined();
    expect(originOf('<cross-session-message from="a" from-mode="root">x</cross-session-message>')?.fromMode).toBeUndefined();
  });
  it("is null for anything that is not a peer message", () => {
    expect(originOf("[Cross-session delivery notice] dropped")).toBeNull();
    expect(originOf('plain text mentioning <cross-session-message from="a">')).toBeNull();
  });
});

describe("process identity", () => {
  it("reads the start time when the command name has spaces and brackets", () => {
    const stat = `123 (node (MainThread) x) S ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} 777 8 9`;
    expect(procStartOf(stat)).toBe("777");
  });
});

describe("agents", () => {
  const procs = [
    { pid: 1, procStart: "a", sessionId: "s1", name: "real", status: "busy", cwd: "/x" },
    { pid: 2, procStart: "b", sessionId: "s2", name: "shadow", status: "idle", cwd: "/r" },
  ];
  it("hides shadows and adds cloud sessions once", () => {
    const list = agentsList(procs.filter((p) => p.pid !== 2), [{ sessionId: "c1", title: "cloud one", state: "running", folder: "/p" }]);
    expect(list.map((a) => [a.name, a.location, a.status])).toEqual([["real", "local", "busy"], ["cloud one", "cloud", "busy"]]);
  });
  it("cannot be broken out of the envelope by a name", () => {
    expect(peerEnvelope("id", 'a"><x', "m")).toContain('from-name="ax"');
  });
});

describe("folders that may be mirrored", () => {
  const home = "/home/user";
  it("allows a project below home", () => expect(checkFolder("/home/user/data/p", home)).toBeNull());
  it.each([
    ["/", "system root"], ["/home/user", "home itself"], ["/home/user/", "home with slash"],
    ["/home/other/p", "another home"], ["/mnt/c/Data/keys", "key store"], ["/mnt/c/Data/keys/x", "inside key store"],
    ["/home/user/.ssh", "ssh"], ["/home/user/.claude", "claude state"], ["/home/user/.claude/skills", "inside claude state"],
    ["/home/user/x/payments-app/run", "payments secrets"], ["relative/p", "relative"], ["/home/user/../../etc", "traversal"],
  ])("refuses %s (%s)", (p) => expect(checkFolder(p, home)).not.toBeNull());
  it("always ignores secrets", () => {
    const a = ignoreArgs("/home/user/p");
    expect(a).toContain(".env");
    expect(a).toContain(".credentials.json");
    expect(a).not.toContain("run");
  });
  it("keeps the payments app's run folder out", () => expect(ignoreArgs("/home/user/payments-app")).toContain("run"));
});

describe("cloud agents never touch the workflow page's databases", () => {
  const dirs = ["/home/user/w/inboxes/lcr/workflow-ui", "/home/user/.claude/mcp-servers/visualize-work-flow/data/demo"];
  it("ignores every registered page folder below a root, anchored at the root, plus any workflow-ui folder", () => {
    const a = ignoreArgs("/home/user/w/inboxes", dirs);
    expect(a).toContain("**/workflow-ui");
    expect(a).toContain("/lcr/workflow-ui");
    expect(workflowUiIgnores("/home/user/w/other", dirs)).toEqual(["**/workflow-ui"]);
  });
  it("refuses to mirror a page folder itself or anything inside it", () => {
    expect(insideWorkflowUi("/home/user/w/inboxes/lcr/workflow-ui", dirs)).toBe(true);
    expect(insideWorkflowUi("/home/user/w/inboxes/lcr/workflow-ui/sub", dirs)).toBe(true);
    expect(insideWorkflowUi("/home/user/x/workflow-ui", [])).toBe(true);
    expect(insideWorkflowUi("/home/user/w/inboxes", dirs)).toBe(false);
  });
  it("reads the page's registry, and an unreadable registry yields no folders", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wfreg-")), "registry.json");
    fs.writeFileSync(f, JSON.stringify({ projects: [{ slug: "a", dir: "/home/user/p/workflow-ui/" }, { slug: "b", dir: "relative" }] }));
    expect(workflowUiDirs(f)).toEqual(["/home/user/p/workflow-ui"]);
    expect(workflowUiDirs(f + ".missing")).toEqual([]);
  });
  it("never offers the workflow server through the gateway, under any name", () => {
    const cfg = { mcpServers: {
      "visualize-work-flow": { command: "node", args: ["/h/.claude/mcp-servers/visualize-work-flow/dist/mcp/main.js"] },
      Visualize_Work_Flow: { url: "http://other" },
      renamed: { command: "node", args: ["/h/.claude/mcp-servers/visualize-work-flow/dist/mcp/main.js"] },
      page: { url: "http://127.0.0.1:18640/mcp" },
      ok: { command: "node", args: ["s"] },
    } };
    expect(selectServers(cfg, []).map((s) => s.name)).toEqual(["ok"]);
  });
});

describe("key files appearing after sync began", () => {
  it("are noticed, and known ones are not re-processed", () => {
    expect(newKeyFiles(["/a.json"], ["/a.json", "/b.json"])).toEqual(["/b.json"]);
    expect(newKeyFiles(["/a.json"], ["/a.json"])).toEqual([]);
    expect(newKeyFiles([], [])).toEqual([]);
  });
});

describe("sync health", () => {
  it("is off with no sessions", () => expect(summarize([]).state).toBe("off"));
  it("counts conflicts", () => expect(summarize([{ conflicts: [{ root: "a" }, { root: "b" }] }])).toMatchObject({ state: "conflicts", conflicts: 2 }));
  it("is down on an error", () => expect(summarize([{ lastError: "ssh" }]).state).toBe("down"));
  it("says what each side did to every conflicting path", () => {
    const f = { kind: "file", digest: "x" };
    const g = { kind: "file", digest: "y" };
    const out = summarize([{ name: "s1", conflicts: [
      { root: "a.log", alphaChanges: [{ path: "a.log", old: f, new: g }], betaChanges: [{ path: "a.log", old: f, new: { kind: "file", digest: "z" } }] },
      { root: "b", alphaChanges: [{ path: "b", old: f }], betaChanges: [{ path: "b", new: f }] },
    ] }]);
    expect(out.items).toEqual([
      { session: "s1", path: "a.log", local: "edited the file (content changed: x → y)", cloud: "edited the file (content changed: x → z)" },
      { session: "s1", path: "b", local: "deleted the file", cloud: "created the file (content x)" },
    ]);
    expect(out.detail).toContain("a.log: this computer edited the file");
  });
  it("lists the folder pairs with the local and the cloud path", () => {
    const out = summarize([{ name: "s1", alpha: { path: "/a" }, beta: { path: "/b" }, conflicts: [] }]);
    expect(out.folders).toEqual([{ session: "s1", local: "/a", cloud: "/b" }]);
  });
  it("keeps the full count when the listed items are capped", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ root: `p${i}`, alphaChanges: [], betaChanges: [] }));
    const out = summarize([{ name: "s", conflicts: many }]);
    expect(out.conflicts).toBe(30);
    expect(out.items).toHaveLength(20);
  });
  it("describes a file that became a folder, an empty list and several changes in words", () => {
    expect(describeChanges([{ path: "x", old: { kind: "file" }, new: { kind: "directory" } }])).toBe("replaced the file with a folder");
    expect(describeChanges(undefined)).toBe("made no change of its own");
    expect(describeChanges([{}, {}])).toBe("made 2 changes inside it");
    expect(conflictItems([{ conflicts: [{ root: "r" }] }])[0].session).toBe("sync");
  });
  it("is ok when clean", () => expect(summarize([{ conflicts: [] }]).state).toBe("ok"));
});

describe("gateway server selection", () => {
  const cfg = { mcpServers: { "claude-in-gcp": { url: "http://x" }, Claude_Science_MCP: { url: "http://y" }, a: { command: "node", args: ["s"] }, b: { url: "http://b" }, junk: {} } };
  it("removes self and blocked names however they are spelled, and keeps env out of nothing", () => {
    expect(selectServers(cfg, ["claude-in-gcp", "claude-science-mcp"]).map((s) => s.name)).toEqual(["a", "b"]);
  });
});

describe("start_vm decisions", () => {
  const cfg: any = { vmName: "v", zone: "z", project: null, disk: { name: "d", sizeGb: 10, mountDir: "/m" } };
  const fake = (state: string, machine = "e2-medium") => {
    const calls: string[] = [];
    let s = state;
    const run = async (a: string[]) => {
      calls.push(a.join(" "));
      if (a[2] === "describe" && a[1] === "instances") {
        if (s === "ABSENT") throw Object.assign(new Error("x"), { stderr: "was not found" });
        return { stdout: `${s}\t${machine}` };
      }
      if (a[2] === "start" || a[2] === "create" && a[1] === "instances") s = "RUNNING";
      if (a[2] === "set-machine-type") machine = a.find((x) => x.startsWith("--machine-type="))!.split("=")[1];
      if (a[2] === "stop") s = "TERMINATED";
      return { stdout: "" };
    };
    return { vm: makeVm({ run, cfg, sleep: async () => {} }), calls };
  };
  it("does nothing for the same compute", async () => {
    const { vm, calls } = fake("RUNNING");
    expect(await vm.start("ec2-medium")).toBe("unchanged");
    expect(calls.some((c) => / stop | start /.test(c))).toBe(false);
  });
  it("a repeat start during boot waits for it and never stops the VM (found live: retries cancelled each boot)", async () => {
    const calls: string[] = [];
    let polls = 0;
    const run = async (a: string[]) => {
      calls.push(a.join(" "));
      return { stdout: `${++polls > 2 ? "RUNNING" : "STAGING"}\te2-medium` };
    };
    const vm = makeVm({ run, cfg, sleep: async () => {} });
    expect(await vm.start("ec2-medium")).toBe("started");
    expect(calls.some((c) => /instances (stop|start) /.test(c))).toBe(false);
  });
  it("resizes when different", async () => {
    const { vm, calls } = fake("RUNNING");
    expect(await vm.start("ec2-standard-2")).toBe("resized");
    expect(calls.filter((c) => /instances (stop|set-machine-type|start)/.test(c)).length).toBe(3);
  });
  it("refuses to resize with running sessions unless forced", async () => {
    await expect(fake("RUNNING").vm.start("ec2-small", { sessionsRunning: 2 })).rejects.toThrow(/force/);
    expect(await fake("RUNNING").vm.start("ec2-small", { sessionsRunning: 2, force: true })).toBe("resized");
  });
  it("creates a persistent disk that survives the VM", async () => {
    const { vm, calls } = fake("ABSENT");
    expect(await vm.start("ec2-small")).toBe("created");
    expect(calls.some((c) => c.includes("auto-delete=no"))).toBe(true);
  });
  it("accepts presets and any machine type, and refuses what cannot be one", () => {
    expect(machineTypeOf("ec2-small")).toBe("e2-small");
    expect(machineTypeOf("n2-highmem-8")).toBe("n2-highmem-8");
    expect(machineTypeOf("e2-custom-4-8192")).toBe("e2-custom-4-8192");
    for (const bad of ["huge", "", "e2 small", "e2-small;rm", "--flag"]) expect(() => machineTypeOf(bad)).toThrow();
  });
});

describe("sync scopes keep a large parent folder and the payments app's secrets off the VM", () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-scope-")));
  const parent = path.join(home, "work");
  const wt = path.join(parent, "wt-a");
  fs.mkdirSync(path.join(parent, "payments-app", "run"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });

  it("refuses a root directly above the payments app's run folder", () => expect(checkSyncRoots(parent, {}, home)).toMatch(/run folder/));
  it("allows the same parent when a scope names only safe folders", () => expect(checkSyncRoots(parent, { [parent]: [wt] }, home)).toBeNull());
  it("refuses a scope that reaches a denied path, even if the folder is fine", () => {
    expect(checkSyncRoots(wt, { [wt]: [path.join(parent, "payments-app", "run")] }, home)).toMatch(/secrets/);
    expect(checkSyncRoots(wt, { [wt]: ["/etc/ssl"] }, home)).toMatch(/never mirrored/);
  });
  it("uses the folder itself without a scope, ignoring a trailing slash on lookup", () => {
    expect(syncRoots("/h/a", {})).toEqual(["/h/a"]);
    expect(syncRoots("/h/a/", { "/h/a": ["/h/a/b"] })).toEqual(["/h/a/b"]);
  });
  it("ignores the payments app's run folder at any depth, without ignoring every run folder", () => {
    const a = ignoreArgs("/home/user/parent");
    expect(a).toContain("**/payments-app/run");
    expect(a).toContain("**/payments-app-qa/run");
    expect(a).not.toContain("run");
  });
});

describe("link status under a busy uplink", () => {
  it("stays up through two late answers, goes down on the third, recovers at once", async () => {
    const { linkAfterProbe } = await import("./service.js");
    expect(linkAfterProbe("up", false, 1)).toBe("up");
    expect(linkAfterProbe("up", false, 2)).toBe("up");
    expect(linkAfterProbe("up", false, 3)).toBe("down");
    expect(linkAfterProbe("down", false, 1)).toBe("down");
    expect(linkAfterProbe("down", true, 0)).toBe("up");
  });
});

describe("starting many syncs at once", () => {
  it("runs every item once and never exceeds the limit", async () => {
    let now = 0, peak = 0;
    const seen: number[] = [];
    await inPool(Array.from({ length: 25 }, (_, i) => i), 6, async (i) => {
      now++; peak = Math.max(peak, now);
      await new Promise((r) => setTimeout(r, 2));
      seen.push(i); now--;
    });
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(peak).toBe(6);
  });
  it("surfaces a failure instead of reporting success", async () => {
    await expect(inPool([1, 2, 3], 2, async (i) => { if (i === 2) throw new Error("no such root"); })).rejects.toThrow(/no such root/);
  });
  it("does not touch an unchanged config, so a concurrent reader never sees it truncated", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-w-")), "c");
    writeIfChanged(f, "a", 0o600);
    const ino = fs.statSync(f).ino;
    writeIfChanged(f, "a", 0o600);
    expect(fs.statSync(f).ino).toBe(ino);
    writeIfChanged(f, "b", 0o600);
    expect(fs.readFileSync(f, "utf8")).toBe("b");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(f))).toEqual(["c"]);
  });
});

describe("a hosted session resuming before the tunnel is up", () => {
  const unreachable = () => new TypeError("fetch failed");
  const sleep = async () => {};
  it("waits for the connection instead of failing (found live: both hosted sessions errored after a resize)", async () => {
    let calls = 0;
    expect(await retryConnect(async () => { if (++calls < 4) throw unreachable(); return "ok"; }, { sleep })).toBe("ok");
    expect(calls).toBe(4);
  });
  it("gives up after the limit with the real error", async () => {
    let calls = 0;
    await expect(retryConnect(async () => { calls++; throw unreachable(); }, { attempts: 3, sleep })).rejects.toThrow(/fetch failed/);
    expect(calls).toBe(3);
  });
  it("does not retry other failures", async () => {
    let calls = 0;
    await expect(retryConnect(async () => { calls++; throw new Error("the MCP gateway refused"); }, { sleep })).rejects.toThrow(/refused/);
    expect(calls).toBe(1);
  });
});

describe("debug log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-log-"));
  it("writes one parseable line per event and returns the latest ones", () => {
    const log = makeDebugLog(path.join(dir, "a", "x.jsonl"));
    for (let i = 0; i < 5; i++) log.write("e", { i });
    const lines = log.tail(2).map((l) => JSON.parse(l));
    expect(lines.map((l) => l.i)).toEqual([3, 4]);
    expect(lines[0].event).toBe("e");
    expect(lines[0].ts).toMatch(/T/);
  });
  it("keeps credentials out, by field name and inside error text", () => {
    const f = path.join(dir, "s.jsonl");
    makeDebugLog(f).write("e", { token: "abc123", error: 'Authorization failed: Bearer ya29.AbCdEf-gh api_key=zzz999 sk-ant-abcdefghijkl', hex: "a".repeat(64) });
    const t = fs.readFileSync(f.replace(/\.jsonl$/, ".other.jsonl"), "utf8");
    for (const leak of ["abc123", "ya29", "zzz999", "sk-ant", "a".repeat(64)]) expect(t).not.toContain(leak);
    expect(t).toContain("Authorization failed");
    expect(redact("-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----")).toBe("[redacted-key]");
  });
  it("cuts very long values and rotates by size, keeping the old file", () => {
    const f = path.join(dir, "r.jsonl");
    const rotating = f.replace(/\.jsonl$/, ".other.jsonl");
    const log = makeDebugLog(f, 300);
    log.write("e", { error: "x".repeat(5000) });
    expect(fs.statSync(rotating).size).toBeLessThan(800);
    log.write("e", { n: 2 });
    expect(fs.existsSync(`${rotating}.1`)).toBe(true);
    expect(log.tail(5).map((l) => JSON.parse(l).n)).toEqual([undefined, 2]); // the rotated line is still readable
  });
  it("never throws when the log cannot be written, so it cannot break a session", () => {
    const blocker = path.join(dir, "file");
    fs.writeFileSync(blocker, "");
    const log = makeDebugLog(path.join(blocker, "sub", "x.jsonl"));
    expect(() => log.write("e")).not.toThrow();
    expect(log.tail(5)).toEqual([]);
  });
});

describe("the Claude Code binary kept on the persistent disk", () => {
  it("reads the version from the install path", () => expect(claudeVersionOf("/home/c/.local/share/claude/versions/2.1.319")).toBe("2.1.319"));
  it.each(["/x/claude", "/x/2.1.319; rm -rf /", "/x/$(id)", "/x/2.1"])("refuses %s, which would be unsafe as a folder or shell word", (p) => {
    expect(() => claudeVersionOf(p)).toThrow(/version/);
  });
});

describe("what a cloud session needs to work like a local one", () => {
  it("reports a path that cannot be applied, even while the sync says it is watching (found live: .git never arrived and status said ok)", () => {
    const r = summarize([{ name: "n", status: "watching", beta: { transitionProblems: [{ path: "", error: "unable to open synchronization root parent directory" }] } }]);
    expect(r.state).toBe("down");
    expect(r.detail).toMatch(/root parent/);
  });
  it("still reports a healthy sync as ok, and a conflict as a conflict", () => {
    expect(summarize([{ name: "n", alpha: {}, beta: {} }]).state).toBe("ok");
    expect(summarize([{ name: "n", conflicts: [{ root: "a" }], beta: { transitionProblems: [{ error: "x" }] } }]).state).toBe("conflicts");
  });
  it("keeps git lock files out of a synced .git only", () => {
    expect(ignoreArgs("/h/repo/.git")).toContain("*.lock");
    expect(ignoreArgs("/h/repo/.git/")).toContain("*.lock");
    expect(ignoreArgs("/h/repo")).not.toContain("*.lock");
  });
  it("gives the VM the same author and turns off automatic gc, with no credential helper", () => {
    const t = gitConfigText("Test Author", "a@b.c");
    expect(t).toContain('name = "Test Author"');
    expect(t).toContain('email = "a@b.c"');
    expect(t).toMatch(/\[gc\]\n\tauto = 0/);
    expect(t).not.toMatch(/credential/);
  });
  it.each([["a\n[core]", "a@b"], ["a", "x\"y"], ["", "a@b"]])("refuses an identity that could inject config: %j", (n, e) => {
    expect(() => gitConfigText(n, e)).toThrow(/identity/);
  });
});

describe("the MCP is for agents; people use the UI", () => {
  // send_message left this list on the human's word (2026-11-12): every delegation to a watched session must go through it.
    it("offers no second way to do what native peer messaging or the UI does", async () => {
    const { buildMcp } = await import("./mcp.js");
    const names = Object.keys((buildMcp({} as any) as any)._registeredTools);
    for (const gone of ["send_prompt", "list_agents", "set_model", "list_background", "read_background", "stop_background", "sync_status"]) expect(names).not.toContain(gone);
    for (const kept of ["search_sessions", "watch_session", "unwatch_session", "subscribe", "list_watched", "get_session", "interrupt_session", "sync_session_to_local", "start_vm", "terminate_vm", "vm_status", "debug_log"]) expect(names).toContain(kept);
  });
  const ev = (seq: number, extra = {}) => ({ seq, ts: "t", role: "assistant", text: "x", ...extra });
  it("returns only the latest events and says how many it left out", async () => {
    const { transcriptDigest } = await import("./digest.js");
    const d = transcriptDigest({ events: Array.from({ length: 100 }, (_, i) => ev(i + 1)), next: 100 }, 3);
    expect(d.events.map((e) => e.seq)).toEqual([98, 99, 100]);
    expect(d.omitted).toBe(97);
    expect(d.next).toBe(100);
  });
  it("bounds long text and tool input and says so, so one call cannot fill a context", async () => {
    const { transcriptDigest } = await import("./digest.js");
    const [e] = transcriptDigest({ events: [ev(1, { text: "a".repeat(5000), toolInput: { c: "b".repeat(5000) } })], next: 1 }).events;
    expect(e!.text!.length).toBeLessThan(1600);
    expect(e!.text).toMatch(/3500 more characters/);
    expect(e!.toolInput!.length).toBeLessThan(400);
  });
  it.each([[0, 30], [-5, 1], [9999, 200]])("keeps limit %d within range", async (limit, want) => {
    const { transcriptDigest } = await import("./digest.js");
    expect(transcriptDigest({ events: Array.from({ length: 300 }, (_, i) => ev(i)), next: 1 }, limit).events.length).toBe(want);
  });
  it("handles an empty transcript", async () => {
    const { transcriptDigest } = await import("./digest.js");
    expect(transcriptDigest({ events: [], next: 0 })).toEqual({ events: [], next: 0, omitted: 0 });
  });
});

