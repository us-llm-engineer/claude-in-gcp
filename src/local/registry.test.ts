import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WatchedSession } from "../shared/protocol.js";
import { WatchRegistry } from "./registry.js";

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cgcp-registry-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function session(id: string, patch: Partial<WatchedSession> = {}): WatchedSession {
  return {
    sessionId: id,
    folder: "/home/user/app",
    title: `title ${id}`,
    model: "sonnet",
    state: "idle",
    addedAt: "2026-11-08T10:00:00.000Z",
    lastActivity: null,
    ...patch,
  };
}

describe("WatchRegistry", () => {
  it("treats a missing file as an empty registry", () => {
    const reg = new WatchRegistry(join(root, "missing", "watch.json"));
    expect(reg.list()).toEqual([]);
    expect(reg.get("nope")).toBeUndefined();
  });

  it("round-trips upsert, get, patch and remove through the file", () => {
    const file = join(root, "round-trip", "watch.json");
    const reg = new WatchRegistry(file);
    reg.upsert(session("a"));
    reg.upsert(session("b"));
    reg.upsert(session("a", { title: "renamed" }));

    const again = new WatchRegistry(file);
    expect(again.list().map((s) => s.sessionId)).toEqual(["a", "b"]);
    expect(again.get("a")?.title).toBe("renamed");

    const patched = again.patch("b", { state: "running", lastActivity: "2026-11-08T11:00:00.000Z" });
    expect(patched.state).toBe("running");
    expect(new WatchRegistry(file).get("b")).toEqual(patched);

    expect(new WatchRegistry(file).remove("a")).toBe(true);
    expect(new WatchRegistry(file).remove("a")).toBe(false);
    expect(new WatchRegistry(file).list().map((s) => s.sessionId)).toEqual(["b"]);
  });

  it("writes the file with mode 0600 and leaves no temp files behind", () => {
    const dir = join(root, "perms");
    const file = join(dir, "watch.json");
    new WatchRegistry(file).upsert(session("p"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["watch.json"]);
  });

  it("throws an Error naming the file when the file is corrupt, and does not reset it", () => {
    const dir = join(root, "corrupt");
    mkdirSync(dir);
    const file = join(dir, "watch.json");
    writeFileSync(file, "{ this is not json");
    const reg = new WatchRegistry(file);
    expect(() => reg.list()).toThrow(new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(() => reg.upsert(session("x"))).toThrow(/corrupt/);
    expect(() => reg.get("x")).toThrow(/corrupt/);
    expect(readFileSync(file, "utf8")).toBe("{ this is not json");
  });

  it("throws when the JSON is not an array of sessions", () => {
    const dir = join(root, "wrong-shape");
    mkdirSync(dir);
    const file = join(dir, "watch.json");
    writeFileSync(file, JSON.stringify({ sessions: [] }));
    expect(() => new WatchRegistry(file).list()).toThrow(/corrupt/);
  });

  it("throws when patching an unknown id", () => {
    const file = join(root, "patch-unknown", "watch.json");
    const reg = new WatchRegistry(file);
    reg.upsert(session("known"));
    expect(() => reg.patch("unknown", { state: "stopped" })).toThrow(/unknown/);
    expect(reg.get("known")?.state).toBe("idle");
  });
});
