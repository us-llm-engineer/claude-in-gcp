// A local copy of each cloud session's transcript. Opening a session asks the VM only for what is new, and works while the VM is unreachable.
import fs from "node:fs";
import path from "node:path";
import type { TranscriptEvent, TranscriptPage } from "../shared/protocol.js";

export interface RemoteQuery { since?: number; before?: number; limit?: number }
export interface ReadQuery { since: number; before?: number; limit?: number }
interface Entry { epoch?: string; events: TranscriptEvent[]; hasOlder: boolean }

export const FIRST_PAGE = 300;
const OLDER_PAGE = 500;
const MAX_KEPT = 5000;

export class TranscriptCache {
  private entries = new Map<string, Entry>();
  private chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly fetchPage: (id: string, q: RemoteQuery) => Promise<TranscriptPage>,
    private readonly dir: string | null,
    private readonly linkUp: () => boolean,
  ) {}

  /** One read at a time per session, so two callers cannot append the same events. Null: nothing cached and the VM is unreachable. */
  read(id: string, q: ReadQuery): Promise<TranscriptPage | null> {
    const run = () => this.readNow(id, q);
    const result = (this.chains.get(id) ?? Promise.resolve()).then(run, run);
    this.chains.set(id, result.catch(() => undefined));
    return result;
  }

  forget(id: string) {
    this.entries.delete(id);
    if (this.dir) fs.rmSync(this.fileOf(id), { force: true });
  }

  private fileOf(id: string) { return path.join(this.dir!, `${encodeURIComponent(id)}.json`); }

  private load(id: string): Entry | undefined {
    const inMemory = this.entries.get(id);
    if (inMemory || !this.dir) return inMemory;
    try {
      const e = JSON.parse(fs.readFileSync(this.fileOf(id), "utf8")) as Entry;
      if (!Array.isArray(e.events)) return undefined;
      this.entries.set(id, e);
      return e;
    } catch { return undefined; }
  }

  private save(id: string, e: Entry) {
    this.entries.set(id, e);
    if (!this.dir) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const f = this.fileOf(id);
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(e), { mode: 0o600 });
      fs.renameSync(`${f}.tmp`, f);
    } catch { /* the memory copy still serves */ }
  }

  private async fresh(id: string): Promise<Entry> {
    const p = await this.fetchPage(id, { since: 0, limit: FIRST_PAGE });
    const e = { epoch: p.epoch, events: p.events, hasOlder: p.hasOlder === true };
    this.save(id, e);
    return e;
  }

  private async update(id: string, cached: Entry | undefined, q: ReadQuery): Promise<Entry> {
    let e = cached ?? await this.fresh(id);
    if (cached) {
      const tail = e.events.at(-1);
      const last = tail?.seq ?? 0;
      // Ask from one before our newest event, so the answer must contain it. If it is missing or differs, the VM renumbered its events and
      // what we hold no longer lines up; `seq > last` would drop every new event and a running session would look frozen.
      // This also covers an agent image older than the epoch field, whose `next` only echoes the request.
      const p = await this.fetchPage(id, { since: Math.max(0, last - 1) });
      const anchor = tail && p.events.find((x) => x.seq === last);
      if (p.epoch !== e.epoch || (tail && anchor?.ts !== tail.ts)) e = await this.fresh(id);
      else {
        const added = p.events.filter((x) => x.seq > last);
        if (added.length) {
          e.events.push(...added);
          if (e.events.length > MAX_KEPT) { e.events.splice(0, e.events.length - MAX_KEPT); e.hasOlder = true; }
          this.save(id, e);
        }
      }
    }
    const first = e.events[0]?.seq;
    if (q.before !== undefined && e.hasOlder && first !== undefined && e.events.filter((x) => x.seq < q.before!).length < (q.limit ?? OLDER_PAGE)) {
      const p = await this.fetchPage(id, { before: first, limit: Math.max(q.limit ?? 0, OLDER_PAGE) });
      if (p.epoch === e.epoch) {
        e.events = [...p.events.filter((x) => x.seq < first), ...e.events];
        e.hasOlder = p.hasOlder === true;
        this.save(id, e);
      }
    }
    return e;
  }

  private async readNow(id: string, q: ReadQuery): Promise<TranscriptPage | null> {
    let e = this.load(id);
    let stale = !this.linkUp();
    if (!stale) {
      try { e = await this.update(id, e, q); }
      catch (err) { if (!e) throw err; stale = true; }
    }
    if (!e) return null;
    const matching = e.events.filter((x) => (q.before !== undefined ? x.seq < q.before : x.seq > q.since));
    const events = q.limit ? matching.slice(-q.limit) : matching;
    const first = e.events[0]?.seq;
    return {
      events,
      next: e.events.at(-1)?.seq ?? q.since,
      epoch: e.epoch,
      hasOlder: e.hasOlder || (events[0] !== undefined && first !== undefined && events[0].seq > first),
      ...(stale ? { stale: true } : {}),
    };
  }
}
