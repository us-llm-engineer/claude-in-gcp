// Perch account failover. Perch's hosted models have small usage limits (a rolling 5-hour window, a week, a month). When one account hits its limit,
// the next turn (or the rest of the running turn) moves to the next signed-in account of the group, in the order the group file lists them.
//
// The group file (group_1.accounts.json next to package.json) lists the accounts: a label, the Google address and the folder that holds that account's
// Perch login (PERCH_CLI_AUTH_DIR). It stays on this computer: the folder is under ~/.claude, which the VM file sync never mirrors. Nothing here reads a
// login file: an account counts as signed in when its cli-auth-session.json exists. Transcripts, logs and messages name an account by its label only.
//
// Pool state (run/perch-accounts.json): which account is limited until when, and which account owns each Perch thread (a thread cannot be resumed under
// another account, because Perch files threads per user).

import fs from "node:fs";
import path from "node:path";

export interface PerchAccount {
  /** Short name used everywhere outside the group file (transcripts, the UI, logs). */
  label: string;
  email: string;
  /** PERCH_CLI_AUTH_DIR of this account (`~` is the home folder). */
  authDir: string;
}

export interface AccountGroup { group: string; accounts: PerchAccount[] }

export type LimitKind = "five_hour" | "weekly" | "daily" | "monthly" | "plan" | "rate" | "transient" | "usage" | "stall" | "auth";

export interface LimitHit {
  kind: LimitKind;
  /** Perch's own sentence, or what the host saw (a silence). */
  message: string;
  /** When the account should be usable again (ISO). */
  until: string;
}

const H = 3_600_000;
const FALLBACK_MS: Record<LimitKind, number> = { auth: 24 * H, five_hour: 5 * H, weekly: 7 * 24 * H, daily: 24 * H, monthly: 30 * 24 * H, plan: 24 * H, rate: 2 * 60_000, transient: 2 * 60_000, usage: 5 * H, stall: 30 * 60_000 };

/** Perch's limit sentences (perch CLI 2.4.x, its `limits.*` strings), most specific first. Matched only on a short message, so a review that merely discusses limits is not taken for one. */
const PATTERNS: [RegExp, LimitKind][] = [
  [/Steps still running are using the rest of your 5-hour limit/i, "five_hour"],
  [/Steps still running are using the rest of your weekly limit/i, "weekly"],
  [/Steps still running are using the rest of your (monthly usage|usage)/i, "monthly"],
  [/5-hour usage limit reached|limit reached for now\. It frees up|fair-use limit reached for now/i, "five_hour"],
  [/weekly (usage|fair-use) limit reached|weekly limit reached/i, "weekly"],
  [/Usage limit reached for today/i, "daily"],
  [/Allowance reached\.|allowance reached \(/i, "monthly"],
  [/Pick a plan to start using Perch|Perch needs a plan on this account|This account needs a plan before Perch can answer/i, "plan"],
  [/turn rate limit has been reached|is rate limited on Starter/i, "rate"],
  [/Usage metering is temporarily unavailable|Usage can't be verified right now/i, "transient"],
  [/\busage limit reached\b|\busage_limit_reached\b|monthly allowance reached|pilot capacity/i, "usage"],
];
const MAX_LIMIT_MESSAGE = 600;

/** Perch's "in about 2 hours 10 minutes" (or "3 days"), in ms; null when the sentence has no duration. */
export function parseDuration(text: string): number | null {
  const m = /in about ([^.]+)/i.exec(text);
  if (!m) return null;
  let ms = 0;
  for (const [, n, unit] of m[1]!.matchAll(/(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/gi)) {
    const u = unit!.toLowerCase();
    ms += Number(n) * (u.startsWith("d") ? 24 * H : u.startsWith("h") ? H : 60_000);
  }
  return ms > 0 ? ms : null;
}

/** Is this message (an assistant message or an error) Perch saying the account hit a limit? Null for anything else, including a long text that only mentions limits. */
export function classifyLimit(text: string, now: Date = new Date()): LimitHit | null {
  const t = text.trim();
  if (!t || t.length > MAX_LIMIT_MESSAGE) return null;
  const hit = PATTERNS.find(([re]) => re.test(t));
  if (!hit) return null;
  const kind = hit[1];
  const ms = parseDuration(t) ?? FALLBACK_MS[kind];
  return { kind, message: t, until: new Date(now.getTime() + ms).toISOString() };
}

/** Perch refused the account's login (an expired or revoked refresh token): the account is unusable until it is signed in again. Only for an error, never for assistant text. */
export function authHit(error: string, now: Date = new Date()): LimitHit | null {
  return /Authentication required|Not signed in|refresh token|sign in again/i.test(error) ? { kind: "auth", message: error.slice(0, 200), until: new Date(now.getTime() + FALLBACK_MS.auth).toISOString() } : null;
}

/** A silence the host noticed (no update from Perch for a while, no tool running): the usual sign of a limit that Perch did not put into words. */
export function stallHit(seconds: number, now: Date = new Date()): LimitHit {
  return { kind: "stall", message: `Perch sent nothing for ${seconds} s with no tool running`, until: new Date(now.getTime() + FALLBACK_MS.stall).toISOString() };
}

export const KIND_TEXT: Record<LimitKind, string> = {
  auth: "signed out (Perch refused its login; sign it in again with bin/perch-login-account)",
  five_hour: "5-hour usage limit", weekly: "weekly usage limit", daily: "daily usage limit", monthly: "monthly allowance", plan: "no Perch plan on this account",
  rate: "turn rate limit", transient: "usage metering unavailable", usage: "usage limit", stall: "no answer (suspected usage limit)",
};

const expand = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

/** Reads and checks a group file. Throws with the reason for a malformed file; null when the file does not exist. */
export function loadGroup(file: string, home: string): AccountGroup | null {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${path.basename(file)} is not valid JSON`);
  }
  const g = raw as { group?: unknown; accounts?: unknown };
  if (!Array.isArray(g.accounts) || g.accounts.length === 0) throw new Error(`${path.basename(file)} lists no accounts`);
  const labels = new Set<string>();
  const accounts = g.accounts.map((a: any, i: number) => {
    if (!a || typeof a.email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(a.email)) throw new Error(`account ${i + 1} in ${path.basename(file)} has no valid email`);
    const label = typeof a.label === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(a.label) ? a.label : `acct-${i + 1}`;
    if (labels.has(label)) throw new Error(`label ${label} appears twice in ${path.basename(file)}`);
    labels.add(label);
    if (typeof a.authDir !== "string" || !a.authDir.trim()) throw new Error(`account ${label} has no authDir`);
    const authDir = path.resolve(expand(a.authDir.trim(), home));
    if (authDir !== home && !authDir.startsWith(home + path.sep)) throw new Error(`account ${label}: authDir must be below the home folder`);
    return { label, email: a.email, authDir };
  });
  return { group: typeof g.group === "string" ? g.group : path.basename(file).split(".")[0]!, accounts };
}

interface PoolState {
  limited: Record<string, { until: string; kind: LimitKind; message: string; at: string }>;
  /** Perch thread id -> label of the account that created it. */
  threads: Record<string, string>;
  /** Account label -> the folder name Perch keeps that account's threads in (~/.perch/threads/<folder>), learned from a turn the account ran. */
  scopes: Record<string, string>;
}

export interface AccountRow { label: string; signedIn: boolean; limitedUntil: string | null; kind: LimitKind | null }

export type Pick = { ok: true; account: PerchAccount; index: number } | { ok: false; reason: string };

export interface PoolDeps {
  groupFile: string;
  stateFile: string;
  home: string;
  exists?: (p: string) => boolean;
  now?: () => Date;
}

export class AccountPool {
  constructor(private readonly d: PoolDeps) {}

  private now() { return this.d.now?.() ?? new Date(); }
  private exists(p: string) { return (this.d.exists ?? fs.existsSync)(p); }

  /** The group, read fresh on every call so an edit to the file (or a new login) counts at the next turn. Null when there is no group file. */
  group(): AccountGroup | null { return loadGroup(this.d.groupFile, this.d.home); }

  private read(): PoolState {
    try {
      const s = JSON.parse(fs.readFileSync(this.d.stateFile, "utf8")) as Partial<PoolState>;
      return { limited: s.limited ?? {}, threads: s.threads ?? {}, scopes: s.scopes ?? {} };
    } catch { return { limited: {}, threads: {}, scopes: {} }; }
  }

  private write(s: PoolState) {
    fs.mkdirSync(path.dirname(this.d.stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.d.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.d.stateFile);
  }

  signedIn(a: PerchAccount): boolean { return this.exists(path.join(a.authDir, "cli-auth-session.json")); }

  private limitedUntil(s: PoolState, label: string): string | null {
    const l = s.limited[label];
    return l && Date.parse(l.until) > this.now().getTime() ? l.until : null;
  }

  rows(): AccountRow[] {
    const g = this.group();
    if (!g) return [];
    const s = this.read();
    return g.accounts.map((a) => { const until = this.limitedUntil(s, a.label); return { label: a.label, signedIn: this.signedIn(a), limitedUntil: until, kind: until ? s.limited[a.label]!.kind : null }; });
  }

  /** The first account, in the group's order, that is signed in and not limited; `skip` labels are passed over (accounts already tried in this turn). */
  pick(skip: ReadonlySet<string> = new Set(), prefer?: string | null): Pick {
    const g = this.group();
    if (!g) return { ok: false, reason: "no account group file" };
    const s = this.read();
    // The account that owns the thread first: the conversation stays where it is unless that account cannot run.
    const order = [...g.accounts.entries()].sort(([, a], [, b]) => Number(b.label === prefer) - Number(a.label === prefer));
    for (const [index, a] of order) {
      if (skip.has(a.label) || !this.signedIn(a) || this.limitedUntil(s, a.label)) continue;
      return { ok: true, account: a, index };
    }
    return { ok: false, reason: this.why(g, s, skip) };
  }

  /** Why no account is usable, in labels and times (never addresses). */
  private why(g: AccountGroup, s: PoolState, skip: ReadonlySet<string>): string {
    const limited = g.accounts.filter((a) => this.limitedUntil(s, a.label));
    const out = g.accounts.filter((a) => !this.signedIn(a));
    const tried = g.accounts.filter((a) => skip.has(a.label) && !this.limitedUntil(s, a.label) && this.signedIn(a));
    const parts: string[] = [];
    if (limited.length) {
      const next = limited.map((a) => s.limited[a.label]!.until).sort()[0]!;
      parts.push(`limited: ${limited.map((a) => `${a.label} (${KIND_TEXT[s.limited[a.label]!.kind]})`).join(", ")}; the first frees up about ${next}`);
    }
    if (out.length) parts.push(`not signed in: ${out.map((a) => a.label).join(", ")}`);
    if (tried.length) parts.push(`already tried in this turn: ${tried.map((a) => a.label).join(", ")}`);
    return `no usable Perch account in ${g.group} (${parts.join("; ") || "empty group"})`;
  }

  markLimited(label: string, hit: LimitHit): void {
    const s = this.read();
    s.limited[label] = { until: hit.until, kind: hit.kind, message: hit.message.slice(0, 300), at: this.now().toISOString() };
    this.write(s);
  }

  /** Lifts a limit early (the human knows the account is usable again). */
  clear(label: string): void { const s = this.read(); delete s.limited[label]; this.write(s); }

  ownerOf(thread: string | undefined): string | null { return thread ? this.read().threads[thread] ?? null : null; }

  /** The thread folder of an account, once learned (null until the account has run a turn). */
  scopeOf(label: string): string | null { return this.read().scopes[label] ?? null; }

  /** Record the thread folder an account's turn was saved in. */
  setScope(label: string, folder: string): void {
    const s = this.read();
    if (s.scopes[label] === folder) return;
    s.scopes[label] = folder;
    this.write(s);
  }

  own(thread: string, label: string): void {
    const s = this.read();
    s.threads[thread] = label;
    const keys = Object.keys(s.threads);
    for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete s.threads[k]; // keep the newest 500 threads
    this.write(s);
  }
}
