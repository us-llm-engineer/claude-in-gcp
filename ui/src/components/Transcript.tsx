import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { UIEvent } from "react";
import { api, errorMessage } from "../api";
import type { TranscriptEvent } from "../contract";
import { useDaemon } from "../daemon";
import { ALERT_LABELS, alertTone, formatClock } from "../format";
import { useServerEvents } from "../socket";
import { groupEvents, parsePeerMessages, toolDescription } from "../transcriptView";

/** Merges incoming events into a list sorted by seq, dropping any seq already present. */
export function mergeEvents(prev: TranscriptEvent[], incoming: TranscriptEvent[]): TranscriptEvent[] {
  const last = prev.length > 0 ? (prev[prev.length - 1]?.seq ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY;

  // Events past the end are new by definition; only the rest need a membership check.
  const fresh = incoming.filter((e) => e.seq > last);
  const older = incoming.filter((e) => e.seq <= last);
  let extra: TranscriptEvent[] = fresh;
  if (older.length > 0) {
    const known = new Set(prev.map((e) => e.seq));
    extra = [...older.filter((e) => !known.has(e.seq)), ...fresh];
  }

  const bySeq = new Map<number, TranscriptEvent>();
  for (const e of extra) bySeq.set(e.seq, e);
  if (bySeq.size === 0) return prev;

  const added = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  if (prev.length === 0 || (added[0]?.seq ?? 0) > last) return prev.concat(added);
  return [...prev, ...added].sort((a, b) => a.seq - b.seq);
}

function formatJson(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function PeerMessageRow({ from, body, ts }: { from: string; body: string; ts: string }) {
  return (
    <details className="peer-msg">
      <summary>
        <span className="peer-badge">Peer message</span>
        <span className="peer-from">from {from}</span>
        <time dateTime={ts}>{formatClock(ts)}</time>
      </summary>
      <div className="msg-text peer-body">{body}</div>
    </details>
  );
}

function ToolRow({ call, result }: { call: TranscriptEvent; result: TranscriptEvent | null }) {
  const description = toolDescription(call.toolInput);
  const failed = result?.isError === true;
  return (
    <div className="tool-group">
      <details className="tool-call">
        <summary>
          <span className="tool-call-line">
            <span className="tool-call-label">Tool call</span>
            <code className="tool-call-name">{call.toolName ?? "unknown tool"}</code>
            <time dateTime={call.ts}>{formatClock(call.ts)}</time>
          </span>
          {description !== null && <span className="tool-desc">{description}</span>}
        </summary>
        <pre className="tool-body">{formatJson(call.toolInput)}</pre>
      </details>
      {result !== null && (
        <div className="tool-result-nest">
          <details className={failed ? "tool-block is-error" : "tool-block"}>
            <summary>
              <span className="msg-role">{failed ? "Tool error" : "Tool result"}</span>{" "}
              <time dateTime={result.ts}>{formatClock(result.ts)}</time>
            </summary>
            <pre className="tool-body">{result.text ?? ""}</pre>
          </details>
        </div>
      )}
    </div>
  );
}

function MessageRow({ event, text }: { event: TranscriptEvent; text: string }) {
  return (
    <article className={`msg msg-${event.role}`}>
      <header className="msg-head">
        <span className="msg-role">{event.role === "user" ? "You" : "Claude"}</span>
        <time dateTime={event.ts}>{formatClock(event.ts)}</time>
      </header>
      <div className="msg-text">{text}</div>
    </article>
  );
}

function AlertRow({ first, last, count }: { first: TranscriptEvent; last: TranscriptEvent; count: number }) {
  const kind = last.errorKind ?? "api_error";
  return (
    <p className={`msg-alert msg-alert-${alertTone(kind)}`} role="alert">
      <strong>{ALERT_LABELS[kind]}</strong>
      {count > 1 && ` ×${count}`}{" "}
      <time dateTime={last.ts}>{count > 1 ? `${formatClock(first.ts)} to ${formatClock(last.ts)}` : formatClock(last.ts)}</time> {last.text}
    </p>
  );
}

function EventRow({ event }: { event: TranscriptEvent }) {
  const text = event.text ?? "";
  switch (event.role) {
    case "user": {
      const peers = parsePeerMessages(text);
      if (peers === null) return <MessageRow event={event} text={text} />;
      return (
        <>
          {peers.messages.map((m, i) => (
            <PeerMessageRow key={i} from={m.from} body={m.body} ts={event.ts} />
          ))}
          {peers.rest !== "" && <MessageRow event={event} text={peers.rest} />}
        </>
      );
    }
    case "assistant":
      return <MessageRow event={event} text={text} />;
    case "tool_result":
      return <ToolOrphan event={event} />;
    case "system":
      return (
        <p className="msg-system">
          <time dateTime={event.ts}>{formatClock(event.ts)}</time> {text}
        </p>
      );
    default:
      return <p className="msg-system">{text}</p>;
  }
}

/** A result whose call is not in view, as when the history starts in the middle of a turn. */
function ToolOrphan({ event }: { event: TranscriptEvent }) {
  const failed = event.isError === true;
  return (
    <div className="tool-result-nest">
      <details className={failed ? "tool-block is-error" : "tool-block"}>
        <summary>
          <span className="msg-role">{failed ? "Tool error" : "Tool result"}</span> <time dateTime={event.ts}>{formatClock(event.ts)}</time>
        </summary>
        <pre className="tool-body">{event.text ?? ""}</pre>
      </details>
    </div>
  );
}

const NEAR_BOTTOM_PX = 48;
const FIRST_PAGE = 300;
const OLDER_PAGE = 500;

export function Transcript({ sessionId }: { sessionId: string }) {
  const { socket } = useDaemon();
  const [events, setEvents] = useState<TranscriptEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [atBottom, setAtBottom] = useState(true);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [stale, setStale] = useState(false);
  const epochRef = useRef<string | undefined>(undefined);

  // Highest seq seen, and the server's `next` cursor. Both feed the `since` of the next fetch.
  const cursorRef = useRef(0);
  const stickRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  const applyEvents = useCallback((incoming: TranscriptEvent[]) => {
    for (const e of incoming) {
      if (e.seq > cursorRef.current) cursorRef.current = e.seq;
    }
    setEvents((prev) => mergeEvents(prev, incoming));
  }, []);

  // Initial load, and a catch-up from the cursor after every reconnect.
  const restart = useCallback(() => {
    // The VM renumbered its events, so what the page holds no longer lines up.
    epochRef.current = undefined;
    cursorRef.current = 0;
    setEvents([]);
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let alive = true;
    const since = cursorRef.current;
    api.transcript(sessionId, since, since === 0 ? { limit: FIRST_PAGE } : {}).then(
      (page) => {
        if (!alive) return;
        if (since !== 0 && epochRef.current !== undefined && page.epoch !== undefined && page.epoch !== epochRef.current) {
          restart();
          return;
        }
        epochRef.current = page.epoch ?? epochRef.current;
        if (since === 0) setHasOlder(page.hasOlder === true);
        setStale(page.stale === true);
        applyEvents(page.events);
        cursorRef.current = Math.max(cursorRef.current, page.next);
        setLoaded(true);
        setLoadError(null);
      },
      (err: unknown) => {
        if (alive) setLoadError(errorMessage(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [sessionId, socket.epoch, reloadTick, applyEvents, restart]);

  useServerEvents(
    useCallback(
      (ev) => {
        if (ev.type !== "transcript" || ev.sessionId !== sessionId) return;
        if (ev.epoch !== undefined && epochRef.current !== undefined && ev.epoch !== epochRef.current) restart();
        else applyEvents(ev.events);
      },
      [sessionId, applyEvents, restart],
    ),
  );

  // Keep the view pinned to the newest event unless the reader has scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    stickRef.current = near;
    setAtBottom(near);
  };

  const items = useMemo(() => groupEvents(events), [events]);

  const loadOlder = async () => {
    const first = events[0]?.seq;
    const el = scrollRef.current;
    if (first === undefined || el === null) return;
    const height = el.scrollHeight;
    stickRef.current = false;
    setLoadingOlder(true);
    try {
      const page = await api.transcript(sessionId, 0, { before: first, limit: OLDER_PAGE });
      setEvents((prev) => mergeEvents(prev, page.events));
      setHasOlder(page.hasOlder === true);
      requestAnimationFrame(() => {
        el.scrollTop += el.scrollHeight - height; // the reader stays on the same message
      });
    } catch (err: unknown) {
      setLoadError(errorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el === null) return;
    stickRef.current = true;
    setAtBottom(true);
    el.scrollTop = el.scrollHeight;
  };

  return (
    <section className="card transcript-card" aria-labelledby="transcript-title">
      <div className="section-head">
        <h2 id="transcript-title" className="section-title">
          Transcript
        </h2>
        <span className="muted">
          {events.length} events{stale && " (saved copy, VM not reachable)"}
        </span>
      </div>

      {loadError !== null && (
        <div className="notice" role="alert">
          <p>Could not load the transcript: {loadError}</p>
          <button type="button" className="button" onClick={() => setReloadTick((t) => t + 1)}>
            Try again
          </button>
        </div>
      )}

      {!loaded && loadError === null && <p className="muted">Loading transcript...</p>}

      <div className="transcript-frame">
        <div
          ref={scrollRef}
          className="transcript"
          role="log"
          aria-label="Session transcript"
          tabIndex={0}
          onScroll={onScroll}
        >
          {hasOlder && (
            <button type="button" className="button" onClick={() => void loadOlder()} disabled={loadingOlder}>
              {loadingOlder ? "Loading..." : "Load older"}
            </button>
          )}
          {loaded && events.length === 0 && <p className="muted">No messages yet.</p>}
          {items.map((item) =>
            item.kind === "tool" ? (
              <ToolRow key={item.call.seq} call={item.call} result={item.result} />
            ) : item.kind === "alert" ? (
              <AlertRow key={item.first.seq} first={item.first} last={item.last} count={item.count} />
            ) : (
              <EventRow key={item.event.seq} event={item.event} />
            ),
          )}
        </div>
        {!atBottom && (
          <button type="button" className="button jump-latest" onClick={jumpToLatest}>
            Jump to latest
          </button>
        )}
      </div>
    </section>
  );
}
