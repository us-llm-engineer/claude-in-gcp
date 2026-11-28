// compact_after_usage_limit: after a usage-limit stop, compact every watched session whose context window is too full, and wait until each one has finished.
import type { WatchedSession } from "../shared/protocol.js";

export interface ContextUsage { percentage: number; totalTokens: number; maxTokens: number; model: string }

export interface CompactRow {
  sessionId: string;
  title: string;
  state: WatchedSession["state"];
  /** Context window use in percent before any compaction, or null when it could not be read. */
  percentage: number | null;
  /** "compacted" means the session finished compacting, not that /compact was sent. */
  action: "compacted" | "would_compact" | "below_threshold" | "skipped" | "failed";
  /** Context window use after the compaction finished, when it could be read. */
  percentageAfter?: number | null;
  seconds?: number;
  reason?: string;
}

export interface CompactWaitDeps {
  /** The newest transcript seq before /compact is sent, so an older compaction cannot count. */
  head: () => Promise<number>;
  send: () => Promise<unknown>;
  eventsSince: (seq: number) => Promise<{ role: string; text?: string }[]>;
  state: () => WatchedSession["state"] | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  timeoutMs?: number;
}

const COMPACT_DONE = (e: { role: string; text?: string }) => e.role === "system" && e.text === "compact_boundary";

/**
 * Sends /compact and returns once the session's transcript shows the compaction boundary. A failed transcript read is a
 * link blip and is retried. The session stopping, going idle after running without a boundary, or the time limit is a failure.
 */
export async function waitForCompact(d: CompactWaitDeps): Promise<{ seconds: number }> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = d.pollMs ?? 3000;
  const timeoutMs = d.timeoutMs ?? 600_000;
  const since = await d.head();
  try { await d.send(); }
  catch (e) { throw new Error(`could not send /compact: ${String((e as Error).message ?? e)}`); }
  const started = now();
  let sawRunning = false;
  let idleSeen = false;
  for (;;) {
    const events = await d.eventsSince(since).catch(() => null);
    if (events?.some(COMPACT_DONE)) return { seconds: Math.round((now() - started) / 1000) };
    const state = d.state();
    if (state === "stopped" || state === "error") throw new Error(`session became ${state} while compacting`);
    if (state === "running") { sawRunning = true; idleSeen = false; }
    else if (state === "idle" && sawRunning && events) {
      // One more read first: the boundary can land between the read and the state check.
      if (idleSeen) throw new Error("session went idle without a compaction boundary");
      idleSeen = true;
    }
    if (now() - started >= timeoutMs) throw new Error(`/compact sent, not finished after ${Math.round(timeoutMs / 1000)} s`);
    await sleep(pollMs);
  }
}

/**
 * Only an idle session is compacted: a /compact queued into a running turn arrives as plain text between tool calls,
 * and a stopped or failed session has no process to run it. Strictly above the threshold, so a session exactly at the threshold stays as it is.
 * `compact` must resolve only when the compaction has finished; the sessions run side by side and this returns after the last one.
 */
export async function compactOverThreshold(
  sessions: WatchedSession[],
  usageOf: (id: string) => Promise<ContextUsage>,
  compact: (id: string) => Promise<{ seconds?: number } | unknown>,
  threshold: number,
  dryRun: boolean,
): Promise<{ threshold: number; dryRun: boolean; compacted: number; rows: CompactRow[] }> {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 100) throw new Error("threshold must be a percentage between 0 and 100");
  const rows = await Promise.all(sessions.map(async (s): Promise<CompactRow> => {
    const base = { sessionId: s.sessionId, title: s.title, state: s.state };
    if (s.state !== "idle") return { ...base, percentage: null, action: "skipped", reason: s.state === "running" ? "busy; run again when it is idle" : `session is ${s.state}` };
    let pct: number;
    try { pct = (await usageOf(s.sessionId)).percentage; }
    catch (e) { return { ...base, percentage: null, action: "failed", reason: `context usage unreadable: ${String((e as Error).message ?? e)}` }; }
    if (!Number.isFinite(pct)) return { ...base, percentage: null, action: "failed", reason: "context usage unreadable: no percentage" };
    if (pct <= threshold) return { ...base, percentage: pct, action: "below_threshold" };
    if (dryRun) return { ...base, percentage: pct, action: "would_compact" };
    let seconds: number | undefined;
    try { seconds = ((await compact(s.sessionId)) as { seconds?: number } | undefined)?.seconds; }
    catch (e) { return { ...base, percentage: pct, action: "failed", reason: String((e as Error).message ?? e) }; }
    const percentageAfter = await usageOf(s.sessionId).then((u) => u.percentage).catch(() => null);
    return { ...base, percentage: pct, action: "compacted", percentageAfter, seconds };
  }));
  return { threshold, dryRun, compacted: rows.filter((r) => r.action === "compacted").length, rows };
}
