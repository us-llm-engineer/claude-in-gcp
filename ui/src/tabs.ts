// The two session tabs of the home page: Claude Code sessions (hosted on the VM) and Perch sessions (Perch's own binary, on this computer).
import { runtimeOf } from "./contract";
import type { Runtime, WatchedSession } from "./contract";

export const TABS: readonly { id: Runtime; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "perch", label: "Perch" },
];

/** The sessions of one tab, in their given order. */
export function sessionsOf(sessions: readonly WatchedSession[], tab: Runtime): WatchedSession[] {
  return sessions.filter((s) => runtimeOf(s.model) === tab);
}

export function tabCounts(sessions: readonly WatchedSession[]): Record<Runtime, number> {
  return { claude: sessionsOf(sessions, "claude").length, perch: sessionsOf(sessions, "perch").length };
}

const KEY = "cgcp.sessionTab";
export function loadTab(storage: Pick<Storage, "getItem"> | undefined): Runtime {
  try {
    const v = storage?.getItem(KEY);
    return v === "perch" ? "perch" : "claude";
  } catch {
    return "claude";
  }
}
export function saveTab(storage: Pick<Storage, "setItem"> | undefined, tab: Runtime): void {
  try { storage?.setItem(KEY, tab); } catch { /* private mode: the tab just is not remembered */ }
}
