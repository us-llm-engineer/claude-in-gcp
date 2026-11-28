// The persisted list of watched sessions. One JSON file, rewritten atomically on every change.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { WatchedSession } from "../shared/protocol.js";

function isWatchedSession(v: unknown): v is WatchedSession {
  return typeof v === "object" && v !== null && typeof (v as { sessionId?: unknown }).sessionId === "string";
}

export class WatchRegistry {
  constructor(private readonly file: string) {}

  list(): WatchedSession[] {
    return this.load();
  }

  get(id: string): WatchedSession | undefined {
    return this.load().find((s) => s.sessionId === id);
  }

  upsert(s: WatchedSession): void {
    const items = this.load();
    const i = items.findIndex((x) => x.sessionId === s.sessionId);
    if (i >= 0) {
      items[i] = s;
    } else {
      items.push(s);
    }
    this.save(items);
  }

  patch(id: string, p: Partial<WatchedSession>): WatchedSession {
    const items = this.load();
    const i = items.findIndex((x) => x.sessionId === id);
    if (i < 0) {
      throw new Error(`cannot patch unknown watched session ${id} in ${this.file}`);
    }
    const updated: WatchedSession = { ...items[i]!, ...p, sessionId: id };
    items[i] = updated;
    this.save(items);
    return updated;
  }

  remove(id: string): boolean {
    const items = this.load();
    const kept = items.filter((x) => x.sessionId !== id);
    if (kept.length === items.length) return false;
    this.save(kept);
    return true;
  }

  /** A missing file is an empty registry. A file that is not a JSON array of sessions throws; it is never reset. */
  private load(): WatchedSession[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`watch registry ${this.file} is corrupt (not JSON): ${(err as Error).message}`);
    }
    if (!Array.isArray(parsed) || !parsed.every(isWatchedSession)) {
      throw new Error(`watch registry ${this.file} is corrupt: expected a JSON array of watched sessions`);
    }
    return parsed;
  }

  /** Writes a temp file in the same directory, then renames it over the target. Mode 0600. */
  private save(items: WatchedSession[]): void {
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${basename(this.file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(items, null, 2) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}
