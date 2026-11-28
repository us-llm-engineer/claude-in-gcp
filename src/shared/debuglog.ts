// Debug logs for maintaining this MCP. One JSON object per line, rotated by size. Tool arguments and results are never passed in; values are scrubbed anyway.
import fs from "node:fs";
import path from "node:path";

const SECRET_FIELD = /token|secret|password|authorization|api[-_]?key|credential|cookie/i;
const MAX_VALUE = 600;

/** Pure: removes anything shaped like a credential from free text such as an error message. */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted-key]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b(sk|ghp|gho|xox[abp]|hf)[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[redacted]")
    .replace(/((?:token|secret|password|api[-_]?key)["']?\s*[:=]\s*["']?)[^\s"',&]+/gi, "$1[redacted]")
    .replace(/\b[a-f0-9]{40,}\b/gi, "[redacted-hex]");
}

const clean = (fields: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (SECRET_FIELD.test(k)) { out[k] = "[redacted]"; continue; }
    out[k] = typeof v === "number" || typeof v === "boolean" || v === null ? v : redact(typeof v === "string" ? v : JSON.stringify(v)).slice(0, MAX_VALUE);
  }
  return out;
};

/** The sections a line can belong to. Each has its own file, so one noisy section cannot rotate away another's history. */
export const SECTIONS = ["link", "gateway", "relay", "session", "move", "mcp", "other"] as const;
export type Section = (typeof SECTIONS)[number];

/** Pure: the section of an event name. Derived, not stored by callers, so old lines without a section still sort correctly. */
export function sectionOf(event: string): Section {
  if (/^(link$|vm_|sync_|events_reattached|agentd_)/.test(event)) return "link";
  if (/^gateway_/.test(event)) return "gateway";
  if (/^relay/.test(event)) return "relay";
  if (/^(state$|session_|runner_)/.test(event)) return "session";
  if (/^move_/.test(event)) return "move";
  if (/^mcp_/.test(event)) return "mcp";
  return "other";
}

export interface DebugLog {
  write(event: string, fields?: Record<string, unknown>): void;
  tail(lines: number): string[];
}

const READ_CAP = 4 * 1024 * 1024;

function readTail(f: string): string[] {
  try {
    const size = fs.statSync(f).size;
    const take = Math.min(size, READ_CAP);
    const fd = fs.openSync(f, "r");
    const buf = Buffer.alloc(take);
    fs.readSync(fd, buf, 0, take, size - take);
    fs.closeSync(fd);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    return take < size ? lines.slice(1) : lines; // the first line is cut
  } catch { return []; }
}

const tsOf = (l: string) => l.slice(0, 40).match(/"ts":"([^"]+)"/)?.[1] ?? "";

/** Logging must never be the thing that breaks a session, so every failure here is swallowed. `file` names the set: `x.jsonl` writes `x.<section>.jsonl`. */
export function makeDebugLog(file: string, maxBytes = 5 * 1024 * 1024): DebugLog {
  let ready = false;
  const sectionFile = (s: Section) => file.replace(/\.jsonl$/, `.${s}.jsonl`);
  return {
    write(event, fields = {}) {
      try {
        if (!ready) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); ready = true; }
        const section = sectionOf(event);
        const f = sectionFile(section);
        try { if (fs.statSync(f).size >= maxBytes) fs.renameSync(f, `${f}.1`); } catch { /* first write */ }
        fs.appendFileSync(f, `${JSON.stringify({ ts: new Date().toISOString(), section, event, ...clean(fields) })}\n`, { mode: 0o600 });
      } catch { /* see above */ }
    },
    /** The newest lines across every section, in time order. Includes rotated files and the single file older versions wrote. */
    tail(lines) {
      const n = Math.min(Math.max(1, Math.floor(lines) || 1), 5000);
      const files = [file, ...SECTIONS.flatMap((s) => [`${sectionFile(s)}.1`, sectionFile(s)])];
      return files.flatMap(readTail).map((l) => [tsOf(l), l] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(-n).map(([, l]) => l);
    },
  };
}

export type LogLine = Record<string, any> & { ts: string; event: string };

export interface LogQuery {
  section?: string[];
  /** Session id or its first 8 characters. Names are resolved by the caller. */
  session?: string;
  event?: string;
  server?: string;
  tool?: string;
  /** claude_code or claude_science (the target a merged tool was called with); a row with no target field is claude_code. */
  target?: string;
  trace?: string;
  text?: string;
  since?: string;
  until?: string;
  errorsOnly?: boolean;
  collapse?: boolean;
  lines?: number;
}

/** Pure: an absolute time from an ISO string, or from "15m", "2h", "1d" counted back from now. */
export function parseWhen(v: string | undefined, now = Date.now()): string | undefined {
  if (!v) return undefined;
  const m = v.match(/^(\d+)([smhd])$/);
  if (m) return new Date(now - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as "s"]).toISOString();
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`a time must be ISO, or relative like 15m, 2h, 1d: ${v}`);
  return new Date(t).toISOString();
}

/** Pure: did this line report something going wrong? */
export function isFailure(l: LogLine): boolean {
  return l.ok === false || l.error != null || l.delivered === false || /_failed$/.test(l.event) || l.event === "session_alert" || (l.event === "link" && l.to === "down");
}

const REPEATING = new Set(["gateway_connect_failed", "gateway_connected", "session_alert", "sync_restored"]);
const normalized = (v: unknown) => String(v ?? "").replace(/\d+/g, "#");

/** Pure: folds repeats of a noisy event per subject (server or session), keeping first time, last time and count. Any other line about that subject ends the run, so a recovery or a new error is never hidden. */
function collapseRepeats(lines: LogLine[]): LogLine[] {
  const out: LogLine[] = [];
  const open = new Map<string, { sig: string; row: LogLine }>();
  for (const l of lines) {
    const subject = String(l.server ?? l.session ?? l.event);
    const sig = `${l.src ?? ""}|${l.event}|${l.kind ?? ""}|${normalized(l.error ?? l.message)}`;
    const cur = open.get(subject);
    if (REPEATING.has(l.event) && cur?.sig === sig) {
      cur.row.count = (cur.row.count ?? 1) + 1;
      cur.row.last = l.ts;
      continue;
    }
    const row = { ...l };
    out.push(row);
    if (REPEATING.has(l.event)) open.set(subject, { sig, row });
    else open.delete(subject);
  }
  return out;
}

/** Pure: one filtered read. `nameOf` maps an 8-character session id to its name, so a reader sees names, not ids. */
export function queryLog(lines: LogLine[], q: LogQuery, nameOf: (id8: string) => string | undefined = () => undefined) {
  const since = parseWhen(q.since);
  const until = parseWhen(q.until);
  const sections = q.section?.length ? new Set(q.section) : null;
  const session = q.session?.slice(0, 8);
  const text = q.text?.toLowerCase();
  const matched = lines
    .map((l): LogLine & { section: Section } => ({ ...l, section: sectionOf(l.event), ...(l.session && nameOf(String(l.session)) ? { name: nameOf(String(l.session)) } : {}) }))
    .filter((l) => (!sections || sections.has(l.section))
      && (!session || String(l.session ?? "").startsWith(session))
      && (!q.event || l.event.includes(q.event))
      && (!q.server || l.server === q.server)
      && (!q.tool || String(l.tool ?? "").includes(q.tool))
      && (!q.target || String(l.target ?? "claude_code") === q.target)
      && (!q.trace || l.trace === q.trace)
      && (!since || l.ts >= since)
      && (!until || l.ts <= until)
      && (!q.errorsOnly || isFailure(l))
      && (!text || JSON.stringify(l).toLowerCase().includes(text)))
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const rows = q.collapse === false ? matched : collapseRepeats(matched);
  const n = Math.min(Math.max(1, Math.floor(q.lines ?? 50) || 50), 1000);
  const bySection: Record<string, number> = {};
  for (const l of matched) bySection[l.section] = (bySection[l.section] ?? 0) + 1;
  return { lines: rows.slice(-n), matched: matched.length, rows: rows.length, omitted: Math.max(0, rows.length - n), bySection };
}
