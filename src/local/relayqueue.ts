// Peer messages that could not be delivered yet (the target session has no channel receiver right now). They wait here, on disk, and go out when it has one.
import fs from "node:fs";
import path from "node:path";

/** observe: what to record as the sender's reply once the message is actually delivered (never when it is only queued). */
export interface QueuedMessage { id: string; fromId: string; to: string; message: string; trace?: string; at: number; attempts: number; nextAt: number; observe?: { to: string; closed: boolean } }
export interface RelayOutcome { delivered: boolean; detail?: string; retry?: boolean }

const MAX_AGE_MS = 24 * 3600_000;

/** Pure: one minute, doubling, at most ten. */
export const retryDelayMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 600_000);

export class RelayQueue {
  private items: QueuedMessage[] = [];
  private draining = false;
  private counter = 0;

  constructor(
    private readonly file: string | null,
    private readonly send: (m: QueuedMessage) => Promise<RelayOutcome>,
    private readonly delivered: (m: QueuedMessage) => void,
    private readonly gaveUp: (m: QueuedMessage, reason: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    if (file) try { this.items = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* nothing queued yet */ }
  }

  get size() { return this.items.length; }

  /** Is an earlier message on this path still waiting? A later one must then wait behind it, so messages arrive in the order they were sent. */
  waiting(fromId: string, to: string) { return this.items.some((m) => m.fromId === fromId && m.to === to); }

  add(fromId: string, to: string, message: string, trace?: string, observe?: { to: string; closed: boolean }): QueuedMessage {
    const at = this.now();
    const m: QueuedMessage = { id: `${at}-${++this.counter}`, fromId, to, message, trace, at, attempts: 1, nextAt: at + retryDelayMs(1), ...(observe ? { observe } : {}) };
    this.items.push(m);
    this.persist();
    return m;
  }

  private remove(m: QueuedMessage) { this.items = this.items.filter((x) => x.id !== m.id); this.persist(); }

  private persist() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.items), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch { /* the in-memory queue still works */ }
  }

  /** One pass, oldest first. A path that is still refused stops for this pass, which keeps its order. */
  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      const stopped = new Set<string>();
      for (const m of [...this.items]) {
        const path_ = `${m.fromId}>${m.to}`;
        if (stopped.has(path_)) continue;
        if (this.now() - m.at > MAX_AGE_MS) { this.remove(m); this.gaveUp(m, "it waited 24 hours"); continue; }
        if (m.nextAt > this.now()) { stopped.add(path_); continue; }
        let r: RelayOutcome;
        try { r = await this.send(m); } catch (e) { r = { delivered: false, detail: String((e as Error).message ?? e) }; }
        if (r.delivered) { this.remove(m); this.delivered(m); continue; }
        if (r.retry) {
          m.attempts += 1;
          m.nextAt = this.now() + retryDelayMs(m.attempts);
          this.persist();
          stopped.add(path_);
          continue;
        }
        this.remove(m);
        this.gaveUp(m, r.detail ?? "the relay failed");
      }
    } finally { this.draining = false; }
  }
}
