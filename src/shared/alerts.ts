// Why a session cannot work right now: a usage limit, an API error or a lost connection. Pure, so the VM and the tests share it.
// No Node imports. Odd input yields no change instead of throwing.
import type { AlertKind, SessionAlert } from "./protocol.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const USAGE = /hit your .*limit|usage limit|out of (extra )?usage|credit balance/i;
const CONNECTION = /fetch failed|connection (error|refused|reset)|econn|enotfound|etimedout|socket hang up|timed? ?out|model route is unavailable/i;

/**
 * Three kinds, named as Claude Code names them (https://code.claude.com/docs/en/errors):
 *   usage limit: "You've hit your session limit", "Request rejected (429)", a spent credit balance;
 *   connection:  "Unable to connect to API", no response at all, a gateway that cannot reach the model (502, 504);
 *   API error:   everything else the API answers with, such as 500 or 529 Overloaded, which do not count against usage.
 * A code from the SDK, the text the person would read, and the HTTP status when there was one.
 */
export function classifyError(code: unknown, text: string, status?: number | null): AlertKind {
  if (USAGE.test(text) || code === "rate_limit" || code === "billing_error" || status === 429) return "usage_limit";
  if (CONNECTION.test(text) || status === null || status === 502 || status === 504) return "connection_error";
  return "api_error";
}

export function messageText(m: Obj): string {
  const content = isObj(m.message) ? m.message.content : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b): b is Obj => isObj(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
}

export function isApiErrorMessage(m: Obj): boolean {
  return m.type === "assistant" && (m.isApiErrorMessage === true || (typeof m.error === "string" && m.error !== ""));
}

/** A failed request Claude Code will retry. The live stream calls it api_retry; the transcript file calls it api_error. */
export function isRetryMessage(m: Obj): boolean {
  return m.type === "system" && (m.subtype === "api_retry" || m.subtype === "api_error");
}

/** The API's own sentence out of "429 {"type":"error","error":{"message":"..."}}". */
function apiSentence(raw: string): string {
  const at = raw.indexOf("{");
  if (at >= 0) {
    try {
      const body = JSON.parse(raw.slice(at));
      if (isObj(body) && isObj(body.error) && typeof body.error.message === "string") return body.error.message;
    } catch { /* not JSON: the text as it came */ }
  }
  return raw;
}

/** The one line a retrying request shows, in either form. */
export function retryAlert(m: Obj, at: string): SessionAlert {
  const e = isObj(m.error) ? m.error : null;
  const code = e ? undefined : m.error;
  const status = e ? (typeof e.status === "number" ? e.status : null) : typeof m.error_status === "number" ? m.error_status : null;
  const text = e && typeof e.message === "string" ? apiSentence(e.message) : "";
  const kind = classifyError(code, text, status);
  const what = text || (status === null ? "No response from the API" : `The API answered ${status}`);
  const attempt = m.attempt ?? m.retryAttempt;
  const max = m.max_retries ?? m.maxRetries;
  const delay = m.retry_delay_ms ?? m.retryInMs;
  const wait = typeof delay === "number" ? ` in ${Math.ceil(delay / 1000)}s` : "";
  return { kind, at, retrying: true, message: `${what} · retry ${attempt}/${max}${wait}` };
}

const LIMIT_NAMES: Record<string, string> = { five_hour: "5-hour", seven_day: "7-day", seven_day_opus: "7-day Opus", seven_day_sonnet: "7-day Sonnet", overage: "extra usage" };

function rateLimitAlert(info: Obj, at: string): SessionAlert | null {
  const name = typeof info.rateLimitType === "string" ? LIMIT_NAMES[info.rateLimitType] ?? info.rateLimitType : "usage";
  const resetsAt = typeof info.resetsAt === "number" ? new Date(info.resetsAt * 1000).toISOString() : undefined;
  if (info.status === "rejected") return { kind: "usage_limit", at, resetsAt, message: `Hit the ${name} limit` };
  if (info.status === "allowed_warning") {
    const pct = typeof info.utilization === "number" ? ` (${Math.round(info.utilization * 100)}% used)` : "";
    return { kind: "usage_warning", at, resetsAt, message: `Close to the ${name} limit${pct}` };
  }
  return null;
}

/** The alert after this message. Returns `current` itself when the message says nothing new about the session's health. */
export function nextAlert(current: SessionAlert | undefined, m: unknown, at: string): SessionAlert | undefined {
  if (!isObj(m)) return current;
  if (m.type === "assistant") {
    if (!isApiErrorMessage(m)) return undefined; // the model answered, so whatever stopped it is over
    const text = messageText(m);
    return { kind: classifyError(m.error, text), at, message: text || `API error: ${String(m.error)}` };
  }
  if (isRetryMessage(m)) return retryAlert(m, at);
  if (m.type === "rate_limit_event" && isObj(m.rate_limit_info)) {
    const alert = rateLimitAlert(m.rate_limit_info, at);
    if (alert) return alert.kind === "usage_warning" && current?.kind === "usage_limit" ? current : alert;
    return current?.kind === "usage_limit" || current?.kind === "usage_warning" ? undefined : current;
  }
  if (m.type === "result" && m.is_error === true) {
    const errors = Array.isArray(m.errors) ? m.errors.filter((e): e is string => typeof e === "string") : [];
    const text = errors.join("; ") || (typeof m.result === "string" ? m.result : "");
    if (!text) return current; // an interrupted turn has no error text and is not a failure
    if (current && !current.retrying && current.message === text) return current;
    return { kind: classifyError(undefined, text), at, message: text };
  }
  if (m.type === "result" && current?.retrying) return undefined; // the turn is over, so nothing is retrying any more
  return current;
}
