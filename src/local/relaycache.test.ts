import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RelayQueue, retryDelayMs, type QueuedMessage, type RelayOutcome } from "./relayqueue.js";
import { TranscriptCache, FIRST_PAGE, type RemoteQuery } from "./transcripts.js";
import type { TranscriptEvent, TranscriptPage } from "../shared/protocol.js";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-"));

describe("relay queue", () => {
  function setup(outcome: (m: QueuedMessage) => RelayOutcome) {
    let t = 1_000_000;
    const sent: string[] = [], done: string[] = [], failed: [string, string][] = [];
    const q = new RelayQueue(null, async (m) => { sent.push(m.message); return outcome(m); }, (m) => done.push(m.message), (m, r) => failed.push([m.message, r]), () => t);
    return { q, sent, done, failed, advance: (ms: number) => { t += ms; } };
  }

  it("backs off from one minute to at most ten", () => {
    expect([1, 2, 3, 4, 5, 9].map(retryDelayMs)).toEqual([60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
  });

  it("does not retry before the delay, delivers after it, exactly once", async () => {
    const s = setup(() => ({ delivered: true }));
    s.q.add("a", "lcr", "m1");
    await s.q.drain();
    expect(s.sent).toEqual([]);
    s.advance(60_000);
    await s.q.drain();
    await s.q.drain();
    expect(s.done).toEqual(["m1"]);
    expect(s.sent).toEqual(["m1"]);
    expect(s.q.size).toBe(0);
  });

  it("keeps order on a path: a refused head stops the messages behind it", async () => {
    let open = false;
    const s = setup(() => (open ? { delivered: true } : { delivered: false, detail: "no receiver yet", retry: true }));
    s.q.add("a", "lcr", "m1");
    s.q.add("a", "lcr", "m2");
    s.advance(60_000);
    await s.q.drain();
    expect(s.sent).toEqual(["m1"]);
    expect(s.q.size).toBe(2);
    open = true;
    s.advance(120_000);
    await s.q.drain();
    expect(s.done).toEqual(["m1", "m2"]);
  });

  it("after a refusal it waits the longer delay before asking again", async () => {
    const s = setup(() => ({ delivered: false, detail: "no receiver yet", retry: true }));
    s.q.add("a", "lcr", "m1");
    s.advance(60_000);
    await s.q.drain();
    await s.q.drain();
    expect(s.sent).toHaveLength(1);
    s.advance(119_000);
    await s.q.drain();
    expect(s.sent).toHaveLength(1);
    s.advance(1_000);
    await s.q.drain();
    expect(s.sent).toHaveLength(2);
  });

  it("one sender's refusal does not hold another's path", async () => {
    const s = setup((m) => (m.fromId === "a" ? { delivered: false, detail: "429" } : { delivered: true }));
    s.q.add("a", "lcr", "m1");
    s.q.add("b", "lcr", "m2");
    s.advance(60_000);
    await s.q.drain();
    expect(s.done).toEqual(["m2"]);
  });

  it("a permanent failure is dropped and reported; retry keeps it", async () => {
    const s = setup((m) => (m.message === "bad" ? { delivered: false, detail: "gone" } : { delivered: false, retry: true }));
    s.q.add("a", "x", "bad");
    s.q.add("a", "y", "later");
    s.advance(60_000);
    await s.q.drain();
    expect(s.failed).toEqual([["bad", "gone"]]);
    expect(s.q.size).toBe(1);
  });

  it("a send that throws is reported, not left stuck, and drain stays usable", async () => {
    const failed: string[] = [];
    let t = 0;
    const q = new RelayQueue(null, async () => { throw new Error("boom"); }, () => {}, (_, r) => failed.push(r), () => t);
    q.add("a", "x", "m");
    t = 60_000;
    await q.drain();
    expect(failed).toEqual(["boom"]);
    q.add("a", "x", "n");
    t = 120_001;
    await q.drain();
    expect(failed).toHaveLength(2);
  });

  it("gives up after 24 hours and tells the sender", async () => {
    const s = setup(() => ({ delivered: false, detail: "no receiver yet", retry: true }));
    s.q.add("a", "x", "m");
    s.advance(24 * 3600_000 + 1);
    await s.q.drain();
    expect(s.sent).toEqual([]);
    expect(s.failed[0]![1]).toMatch(/24 hours/);
  });

  it("survives a restart of the daemon", async () => {
    const f = path.join(dir(), "q.json");
    const t = 5_000_000;
    new RelayQueue(f, async () => ({ delivered: true }), () => {}, () => {}, () => t).add("a", "x", "kept");
    const done: string[] = [];
    const again = new RelayQueue(f, async () => ({ delivered: true }), (m) => done.push(m.message), () => {}, () => t + 60_000);
    expect(again.waiting("a", "x")).toBe(true);
    await again.drain();
    expect(done).toEqual(["kept"]);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });
});

describe("transcript cache", () => {
  const ev = (seq: number): TranscriptEvent => ({ seq, ts: "t", role: "assistant", text: `e${seq}` });
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => ev(a + i));

  function vm(total: number, epoch = "e1") {
    const state = { events: range(1, total), epoch, up: true };
    const fetch = vi.fn(async (_id: string, q: RemoteQuery): Promise<TranscriptPage> => {
      const m = q.before !== undefined ? state.events.filter((e) => e.seq < q.before!) : state.events.filter((e) => e.seq > (q.since ?? 0));
      const events = q.limit ? m.slice(-q.limit) : m;
      return { events, next: state.events.at(-1)?.seq ?? 0, epoch: state.epoch, hasOlder: events[0] !== undefined && events[0].seq > state.events[0]!.seq };
    });
    return { state, fetch };
  }
  const seqs = (p: TranscriptPage | null) => p!.events.map((e) => e.seq);

  it("the first open pulls only the newest page", async () => {
    const v = vm(5000);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    const p = await c.read("s", { since: 0, limit: FIRST_PAGE });
    expect(p!.events).toHaveLength(FIRST_PAGE);
    expect(p!.events[0]!.seq).toBe(4701);
    expect(p!.hasOlder).toBe(true);
    expect(v.fetch).toHaveBeenCalledTimes(1);
    expect(v.fetch.mock.calls[0]![1]).toEqual({ since: 0, limit: FIRST_PAGE });
  });

  it("a second open asks the VM only for what is new", async () => {
    const v = vm(1000);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0, limit: 300 });
    v.state.events.push(ev(1001), ev(1002));
    const p = await c.read("s", { since: 0, limit: 300 });
    expect(v.fetch.mock.calls[1]![1]).toEqual({ since: 999 });
    expect(p!.events.at(-1)!.seq).toBe(1002);
    expect(p!.events).toHaveLength(300);
    expect(new Set(seqs(p)).size).toBe(300);
  });

  it("a catch-up from a cursor returns only later events", async () => {
    const v = vm(100);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0, limit: 50 });
    expect(seqs(await c.read("s", { since: 98 }))).toEqual([99, 100]);
  });

  it("load older fetches the page before the oldest held, contiguously, and ends", async () => {
    const v = vm(1000);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0, limit: 300 });
    const p1 = await c.read("s", { since: 0, before: 701, limit: 500 });
    expect(seqs(p1)).toEqual(range(201, 700).map((e) => e.seq));
    expect(p1!.hasOlder).toBe(true);
    const p2 = await c.read("s", { since: 0, before: 201, limit: 500 });
    expect(seqs(p2)).toEqual(range(1, 200).map((e) => e.seq));
    expect(p2!.hasOlder).toBe(false);
  });

  it("older events already held are served without asking the VM for them", async () => {
    const v = vm(1000);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0, limit: 300 });
    await c.read("s", { since: 0, before: 701, limit: 500 });
    v.fetch.mockClear();
    await c.read("s", { since: 0, before: 500, limit: 100 });
    expect(v.fetch.mock.calls.every(([, q]) => q.before === undefined)).toBe(true);
  });

  it("when the VM renumbers, the cache starts again rather than mixing numberings", async () => {
    const v = vm(1000);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0, limit: 300 });
    v.state.epoch = "e2";
    v.state.events = range(1, 40);
    const p = await c.read("s", { since: 0, limit: 300 });
    expect(p!.epoch).toBe("e2");
    expect(seqs(p)).toEqual(range(1, 40).map((e) => e.seq));
  });

  it("serves the saved copy, marked stale, while the VM is down or failing; with nothing saved it returns null", async () => {
    const v = vm(100);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0, limit: 50 });
    v.state.up = false;
    const down = await c.read("s", { since: 0, limit: 50 });
    expect(down!.stale).toBe(true);
    expect(down!.events).toHaveLength(50);
    expect(await c.read("other", { since: 0 })).toBeNull();
    v.state.up = true;
    v.fetch.mockRejectedValueOnce(new Error("reset"));
    expect((await c.read("s", { since: 0, limit: 50 }))!.stale).toBe(true);
    v.fetch.mockRejectedValueOnce(new Error("reset"));
    await expect(c.read("fresh", { since: 0 })).rejects.toThrow("reset");
  });

  it("concurrent reads do not append the same events twice", async () => {
    const v = vm(10);
    const c = new TranscriptCache(v.fetch, null, () => v.state.up);
    await c.read("s", { since: 0 });
    v.state.events.push(ev(11));
    await Promise.all([c.read("s", { since: 0 }), c.read("s", { since: 0 }), c.read("s", { since: 0 })]);
    expect(seqs(await c.read("s", { since: 0 }))).toEqual(range(1, 11).map((e) => e.seq));
  });

  it("survives a daemon restart on disk, privately, and forget removes it", async () => {
    const d = dir();
    const v = vm(10);
    await new TranscriptCache(v.fetch, d, () => true).read("s", { since: 0 });
    v.fetch.mockClear();
    const again = new TranscriptCache(v.fetch, d, () => true);
    expect(seqs(await again.read("s", { since: 0 }))).toHaveLength(10);
    expect(v.fetch.mock.calls[0]![1]).toEqual({ since: 9 });
    expect(fs.statSync(path.join(d, "s.json")).mode & 0o777).toBe(0o600);
    again.forget("s");
    expect(fs.existsSync(path.join(d, "s.json"))).toBe(false);
  });

  it("a corrupt saved file is treated as nothing saved", async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, "s.json"), "{not json");
    const v = vm(5);
    expect(seqs(await new TranscriptCache(v.fetch, d, () => true).read("s", { since: 0 }))).toHaveLength(5);
  });

  it("keeps at most 5000 events on append and then reports older ones exist", async () => {
    const v = vm(4990);
    const c = new TranscriptCache(v.fetch, null, () => true);
    await c.read("s", { since: 0, limit: 300 });
    await c.read("s", { since: 0, before: 4691, limit: 4690 }); // the reader paged back to the start
    v.state.events.push(...range(4991, 5020));
    const p = await c.read("s", { since: 0 });
    expect(p!.events).toHaveLength(5000);
    expect(p!.hasOlder).toBe(true);
  });
});


describe("transcript cache after the VM renumbers", () => {
  const ev = (seq: number, text: string) => ({ seq, ts: "t", role: "assistant", text }) as any;
  it("an agent with no epoch whose head fell below the cache is reloaded, and new events show", async () => {
    let cloud = [ev(9, "old")];
    const fetch = async (_: string, q: any) => {
      const events = q.before !== undefined ? cloud.filter((e) => e.seq < q.before) : cloud.filter((e) => e.seq > (q.since ?? 0));
      return { events, next: cloud.at(-1)?.seq ?? q.since, hasOlder: false } as any;
    };
    const c = new TranscriptCache(fetch, null, () => true);
    expect((await c.read("s", { since: 0 }))!.events.map((e) => e.text)).toEqual(["old"]);
    cloud = [ev(1, "reloaded"), ev(2, "new after reboot")];
    expect((await c.read("s", { since: 0 }))!.events.map((e) => e.text)).toEqual(["reloaded", "new after reboot"]);
  });
  it("an agent with no epoch that renumbered past the cache is reloaded, not appended", async () => {
    let cloud = [{ ...ev(2, "old"), ts: "t1" }];
    const fetch = async (_: string, q: any) => ({ events: cloud.filter((e) => e.seq > (q.since ?? 0)), next: q.since, hasOlder: false }) as any;
    const c = new TranscriptCache(fetch, null, () => true);
    await c.read("s", { since: 0 });
    cloud = [{ ...ev(1, "a"), ts: "t2" }, { ...ev(2, "b"), ts: "t3" }, { ...ev(3, "c"), ts: "t4" }];
    expect((await c.read("s", { since: 0 }))!.events.map((e) => e.text)).toEqual(["a", "b", "c"]);
  });
  it("a head at or past the cache appends as before, and no reload happens", async () => {
    const calls: any[] = [];
    let cloud = [ev(1, "a")];
    const fetch = async (_: string, q: any) => { calls.push(q); return { events: cloud.filter((e) => e.seq > (q.since ?? 0)), next: cloud.at(-1)!.seq, hasOlder: false } as any; };
    const c = new TranscriptCache(fetch, null, () => true);
    await c.read("s", { since: 0 });
    await c.read("s", { since: 0 });
    cloud = [ev(1, "a"), ev(2, "b")];
    expect((await c.read("s", { since: 0 }))!.events.map((e) => e.text)).toEqual(["a", "b"]);
    expect(calls.filter((q) => q.limit !== undefined)).toHaveLength(1);
  });
});
