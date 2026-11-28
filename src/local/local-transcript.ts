// A session on this computer that is not watched: its transcript, read from its own file, for get_session and view_cli.
// Only callers on this computer reach it: a cloud session comes through the gateway, which offers list_agents and send_message and nothing else.
// Read only. A read is bounded to the last MAX_TAIL bytes, and secrets that look like keys, tokens or passwords are masked (by pattern, so a secret typed as plain prose is not caught).
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../shared/debuglog.js";
import { normalizeMessage } from "../shared/normalize.js";
import type { TranscriptEvent, TranscriptPage } from "../shared/protocol.js";

export const MAX_TAIL = 8 * 1024 * 1024;
const CHUNK = 4 * 1024 * 1024;
const MAX_HITS = 50;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** <projectsDir>/<folder slug>/<session id>.jsonl; the newest when two folders hold one id. The id is checked first, so it can never name another path. */
export function findLocalTranscript(projectsDir: string, sessionId: string): string | null {
  if (!SESSION_ID.test(sessionId)) return null;
  let folders: string[];
  try { folders = readdirSync(projectsDir); } catch { return null; }
  let best: { file: string; at: number } | null = null;
  for (const folder of folders) {
    const file = join(projectsDir, folder, `${sessionId}.jsonl`);
    try { const s = statSync(file); if (s.isFile() && (!best || s.mtimeMs > best.at)) best = { file, at: s.mtimeMs }; } catch { /* not in this folder */ }
  }
  return best?.file ?? null;
}

function masked(e: TranscriptEvent): TranscriptEvent {
  const out = { ...e };
  if (out.text !== undefined) out.text = redact(out.text);
  if (out.toolInput !== undefined) {
    const text = redact(JSON.stringify(out.toolInput) ?? "");
    try { out.toolInput = JSON.parse(text); } catch { out.toolInput = text; }   // a mask can break the JSON: then the masked text is shown
  }
  return out;
}

/** The events of one transcript line. seq is the line's byte offset plus the event's place in it: the file only grows, so a cursor stays valid. */
function eventsOfLine(line: string, offset: number): TranscriptEvent[] {
  let record: unknown;
  try { record = JSON.parse(line); } catch { return []; }
  let n = 0;
  const ts = typeof (record as { timestamp?: unknown })?.timestamp === "string" ? (record as { timestamp: string }).timestamp : "";
  return normalizeMessage(record, () => offset + n++, ts).map(masked);
}

/** Calls `each` for every complete line from byte `from`; a line cut by `from` is skipped. Returns the offset after the last complete line. */
function eachLine(fd: number, from: number, size: number, each: (line: string, offset: number) => void): number {
  let position = Math.max(0, from - 1), skipFirst = from > 0, rest = Buffer.alloc(0), restAt = position;
  while (position < size) {
    const buf = Buffer.alloc(Math.min(CHUNK, size - position));
    const n = readSync(fd, buf, 0, buf.length, position);
    if (n === 0) break;
    position += n;
    const data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
    let start = 0;
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      if (skipFirst) skipFirst = false;   // from byte from-1 the first piece is the cut line, or the empty end of the line before
      else each(data.toString("utf8", start, end), restAt + start);
      start = end + 1;
    }
    rest = Buffer.from(data.subarray(start));
    restAt += start;
  }
  return skipFirst ? from : restAt;
}

function withFile<T>(file: string, fn: (fd: number, size: number) => T): T {
  const fd = openSync(file, "r");
  try { return fn(fd, fstatSync(fd).size); } finally { closeSync(fd); }
}

/** The events at or after `since` (without it: all of the last MAX_TAIL bytes). Null when no session on this computer has this id. */
export function readLocalTranscript(projectsDir: string, sessionId: string, since?: number, maxTail = MAX_TAIL): TranscriptPage | null {
  const file = findLocalTranscript(projectsDir, sessionId);
  if (!file) return null;
  return withFile(file, (fd, size) => {
    const asked = Math.max(0, since ?? 0), from = Math.max(Math.min(asked, size), size - maxTail);
    const events: TranscriptEvent[] = [];
    const next = eachLine(fd, from, size, (line, offset) => { events.push(...eventsOfLine(line, offset)); });
    return { events, next, ...(from > asked ? { hasOlder: true } : {}) };
  });
}

/** Every event of the WHOLE file that mentions `needle` (at most the newest MAX_HITS), for view_cli: a call can be far older than the tail. */
export function findInLocalTranscript(projectsDir: string, sessionId: string, needle: string): TranscriptEvent[] | null {
  const file = findLocalTranscript(projectsDir, sessionId);
  if (!file) return null;
  return withFile(file, (fd, size) => {
    const hits: TranscriptEvent[] = [];
    eachLine(fd, 0, size, (line, offset) => {
      if (!line.includes(needle)) return;
      hits.push(...eventsOfLine(line, offset).filter((e) => JSON.stringify(e).includes(needle)));   // matched after masking, so a search cannot probe for a secret
      if (hits.length > MAX_HITS) hits.splice(0, hits.length - MAX_HITS);
    });
    return hits;
  });
}
