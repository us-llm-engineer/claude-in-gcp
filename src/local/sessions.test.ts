import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectSlug, readTitle, requireAbsoluteFolder, searchSessions } from "./sessions.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_C = "33333333-3333-4333-8333-333333333333";

const root = mkdtempSync(join(tmpdir(), "cgcp-sessions-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeJsonl(path: string, lines: unknown[]): string {
  writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  return path;
}

describe("projectSlug", () => {
  it("replaces every non-alphanumeric character, underscores included", () => {
    expect(projectSlug("/home/user/a_b/c-d")).toBe("-home-user-a-b-c-d");
  });

  it("replaces dots", () => {
    expect(projectSlug("/home/user/my.app/v1.2")).toBe("-home-user-my-app-v1-2");
  });

  it("drops one trailing slash before replacing", () => {
    expect(projectSlug("/home/user/a/")).toBe("-home-user-a");
    expect(projectSlug("/home/user/a")).toBe("-home-user-a");
  });
});

describe("requireAbsoluteFolder", () => {
  it("refuses a relative folder", () => {
    expect(() => requireAbsoluteFolder("work/app")).toThrow(/absolute/);
    expect(() => requireAbsoluteFolder("./app")).toThrow(/absolute/);
  });

  it("refuses an empty folder", () => {
    expect(() => requireAbsoluteFolder("")).toThrow(/empty/);
  });

  it("refuses a folder containing NUL", () => {
    expect(() => requireAbsoluteFolder("/home/user/\0x")).toThrow(/NUL/);
  });

  it("normalises an absolute folder and strips the trailing slash", () => {
    expect(requireAbsoluteFolder("/home/user//app/")).toBe("/home/user/app");
    expect(requireAbsoluteFolder("/")).toBe("/");
  });
});

describe("readTitle", () => {
  it("prefers the last custom-title over agent-name and user text", () => {
    const path = writeJsonl(join(root, "title-precedence.jsonl"), [
      { type: "user", message: { content: "first question" } },
      { type: "agent-name", agentName: "old agent" },
      { type: "custom-title", customTitle: "old custom" },
      { type: "custom-title", customTitle: "final custom" },
      { type: "agent-name", agentName: "later agent" },
    ]);
    expect(readTitle(path)).toBe("final custom");
  });

  it("falls back to the last agent-name when there is no custom-title", () => {
    const path = writeJsonl(join(root, "agent-name.jsonl"), [
      { type: "user", message: { content: "hello" } },
      { type: "agent-name", agentName: "first name" },
      { type: "agent-name", agentName: "second name" },
    ]);
    expect(readTitle(path)).toBe("second name");
  });

  it("uses the first user string message, cut to 60 characters on one line", () => {
    const long = "x".repeat(100);
    const path = writeJsonl(join(root, "user-string.jsonl"), [
      { type: "user", message: { content: `${long}\nsecond line` } },
    ]);
    expect(readTitle(path)).toBe("x".repeat(60));
  });

  it("uses the first text block of a content array", () => {
    const path = writeJsonl(join(root, "user-array.jsonl"), [
      { type: "assistant", message: { content: [{ type: "text", text: "not a user" }] } },
      { type: "user", message: { content: [{ type: "image", source: {} }, { type: "text", text: "build the thing" }] } },
      { type: "user", message: { content: "later message" } },
    ]);
    expect(readTitle(path)).toBe("build the thing");
  });

  it("skips corrupt JSON lines", () => {
    const path = writeJsonl(join(root, "corrupt.jsonl"), [
      "{not json",
      { type: "custom-title", customTitle: "survives" },
      "}}}",
    ]);
    expect(readTitle(path)).toBe("survives");
  });

  it("falls back to the base name when nothing usable exists", () => {
    const path = writeJsonl(join(root, "base-name-only.jsonl"), [{ type: "system", subtype: "init" }]);
    expect(readTitle(path)).toBe("base-name-only");
  });

  it("finds a custom-title at the end of a large file", () => {
    const filler = JSON.stringify({ type: "assistant", message: { content: "y".repeat(1000) } });
    const lines: string[] = [JSON.stringify({ type: "user", message: { content: "early prompt" } })];
    for (let i = 0; i < 1200; i++) lines.push(filler);
    lines.push(JSON.stringify({ type: "custom-title", customTitle: "late title" }));
    const path = join(root, "large.jsonl");
    writeFileSync(path, lines.join("\n") + "\n");
    expect(readTitle(path)).toBe("late title");
  });
});

describe("searchSessions", () => {
  const folder = "/home/user/work/app_v1.2/";
  const projectsDir = join(root, "projects-search");
  const dir = join(projectsDir, projectSlug(folder));

  beforeAll(() => {
    mkdirSync(dir, { recursive: true });
    const older = writeJsonl(join(dir, `${ID_A}.jsonl`), [{ type: "user", message: { content: "older" } }]);
    const newest = writeJsonl(join(dir, `${ID_B}.jsonl`), [{ type: "custom-title", customTitle: "newest" }]);
    const middle = writeJsonl(join(dir, `${ID_C}.jsonl`), [{ type: "user", message: { content: "middle" } }]);
    writeJsonl(join(dir, "not-a-uuid.jsonl"), [{ type: "user", message: { content: "skip me" } }]);
    writeJsonl(join(dir, `${ID_A}.txt`), [{ type: "user", message: { content: "skip txt" } }]);
    mkdirSync(join(dir, `${ID_C}-dir.jsonl`));
    utimesSync(older, 1_700_000_000, 1_700_000_000);
    utimesSync(middle, 1_700_000_100, 1_700_000_100);
    utimesSync(newest, 1_700_000_200, 1_700_000_200);
  });

  it("lists top-level UUID transcripts, most recent first, with flags and ISO times", () => {
    const result = searchSessions(folder, {
      projectsDir,
      isRunningLocally: (id) => id === ID_B,
      isWatched: (id) => id === ID_C,
    });
    expect(result.folder).toBe(folder);
    expect(result.sessions.map((s) => s.sessionId)).toEqual([ID_B, ID_C, ID_A]);
    expect(result.sessions[0]).toEqual({
      sessionId: ID_B,
      title: "newest",
      lastActivity: new Date(1_700_000_200 * 1000).toISOString(),
      runningLocally: true,
      watched: false,
    });
    expect(result.sessions[1]).toMatchObject({ sessionId: ID_C, title: "middle", runningLocally: false, watched: true });
    expect(result.sessions[2]).toMatchObject({ sessionId: ID_A, title: "older", watched: false });
  });

  it("returns an empty list when the project directory is missing", () => {
    const result = searchSessions("/home/user/never/existed", {
      projectsDir,
      isRunningLocally: () => false,
      isWatched: () => false,
    });
    expect(result).toEqual({ folder: "/home/user/never/existed", sessions: [] });
  });

  it("refuses a relative folder", () => {
    expect(() =>
      searchSessions("relative/app", { projectsDir, isRunningLocally: () => false, isWatched: () => false }),
    ).toThrow(/absolute/);
  });
});
