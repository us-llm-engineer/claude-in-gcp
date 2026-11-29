import { describe, expect, it } from "vitest";
import { loadTab, saveTab, sessionsOf, tabCounts } from "./tabs";
import type { WatchedSession } from "./contract";

const row = (id: string, model: WatchedSession["model"]): WatchedSession => ({ sessionId: id, folder: "/f", title: id, model, state: "idle", addedAt: "t", lastActivity: null });
const all = [row("a", "sonnet"), row("p1", "perch-deepseek-flash"), row("b", "opencode-go"), row("p2", "perch-deepseek-flash")];

describe("session tabs", () => {
  it("each session shows in exactly one tab, in order, and the counts agree", () => {
    expect(sessionsOf(all, "claude").map((s) => s.sessionId)).toEqual(["a", "b"]);
    expect(sessionsOf(all, "perch").map((s) => s.sessionId)).toEqual(["p1", "p2"]);
    expect(tabCounts(all)).toEqual({ claude: 2, perch: 2 });
    expect(tabCounts([])).toEqual({ claude: 0, perch: 0 });
  });
  it("the chosen tab is remembered, and a missing, broken or unknown value gives the Claude tab", () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    saveTab(store, "perch");
    expect(loadTab(store)).toBe("perch");
    saveTab(store, "claude");
    expect(loadTab(store)).toBe("claude");
    mem.set("cgcp.sessionTab", "nonsense");
    expect(loadTab(store)).toBe("claude");
    expect(loadTab(undefined)).toBe("claude");
    expect(loadTab({ getItem: () => { throw new Error("blocked"); } })).toBe("claude");
  });
});
