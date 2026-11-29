// Pure view logic for the transcript: tool call descriptions, pairing results with their calls, and peer messages.
import type { TranscriptEvent } from "./contract";

const MAX_DESCRIPTION = 200;
const DESCRIPTION_KEYS = ["description", "summary", "file_path", "notebook_path", "path", "pattern", "query", "url", "command", "prompt", "to"];

const oneLine = (s: string) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > MAX_DESCRIPTION ? `${line.slice(0, MAX_DESCRIPTION - 1)}…` : line;
};

/** What a tool call is doing, in one line: its own description when it has one, otherwise its main argument. */
export function toolDescription(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const fields = input as Record<string, unknown>;
  for (const key of DESCRIPTION_KEYS) {
    const v = fields[key];
    if (typeof v === "string" && v.trim() !== "") return oneLine(v);
  }
  for (const v of Object.values(fields)) {
    if (typeof v === "string" && v.trim() !== "") return oneLine(v);
  }
  return null;
}

export type TranscriptItem =
  | { kind: "event"; event: TranscriptEvent }
  | { kind: "tool"; call: TranscriptEvent; result: TranscriptEvent | null }
  | { kind: "alert"; first: TranscriptEvent; last: TranscriptEvent; count: number };

const COMPACT_SUMMARY = "This session is being continued from a previous conversation that ran out of context.";

/** Pure: Claude Code's compaction summary, which is stored as a user message but was written by nobody. Never shown. */
export function isCompactSummary(event: TranscriptEvent): boolean {
  return event.role === "user" && (event.text ?? "").trimStart().startsWith(COMPACT_SUMMARY);
}

/** Puts each tool result directly under its call: by id when the events carry one, otherwise under the oldest call still waiting. */
export function groupEvents(events: TranscriptEvent[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const open: Extract<TranscriptItem, { kind: "tool" }>[] = [];
  for (const event of events) {
    if (isCompactSummary(event)) continue;
    if (event.role === "tool_use") {
      const item = { kind: "tool" as const, call: event, result: null };
      items.push(item);
      open.push(item);
      continue;
    }
    if (event.role === "tool_result") {
      let at = event.toolUseId === undefined ? -1 : open.findIndex((o) => o.call.toolUseId === event.toolUseId);
      if (at < 0 && (event.toolUseId === undefined || open.every((o) => o.call.toolUseId === undefined))) at = open.length > 0 ? 0 : -1;
      const owner = at >= 0 ? open.splice(at, 1)[0] : undefined;
      if (owner) {
        owner.result = event;
        continue;
      }
    }
    if (event.errorKind) {
      // A retry repeats the same failure up to ten times: one line, with how many and over which minutes.
      const prev = items[items.length - 1];
      if (prev?.kind === "alert" && prev.last.errorKind === event.errorKind) {
        prev.last = event;
        prev.count++;
      } else {
        items.push({ kind: "alert", first: event, last: event, count: 1 });
      }
      continue;
    }
    items.push({ kind: "event", event });
  }
  return items;
}

export interface PeerMessage {
  from: string;
  body: string;
}

// Two shapes carry a message from another session: the development channel's event (what local sessions receive) and claude-in-gcp's own
// envelope for cloud sessions. Nothing else counts as a peer message.
const PEER_TAG = /<cross-session-message\b([^>]*)>([\s\S]*?)(?:<\/cross-session-message>|$)/g;
const CHANNEL_TAG = /<channel\b([^>]*)>([\s\S]*?)(?:<\/channel>|$)/g;

function senderName(attrs: string): string {
  const read = (key: string) => new RegExp(`(?:^|\\s)${key}="([^"]*)"`).exec(attrs)?.[1]?.trim();
  return read("from-name") || read("from") || "another session";
}

/** Splits a message into the peer messages it wraps and any other text. Null when it wraps none. */
export function parsePeerMessages(text: string): { messages: PeerMessage[]; rest: string } | null {
  const found = [
    ...[...text.matchAll(PEER_TAG)].map((m) => ({ from: senderName(m[1] ?? ""), body: (m[2] ?? "").trim() })),
    // The channel adds a "Message from <name>:" first line; the card already names the sender.
    ...[...text.matchAll(CHANNEL_TAG)].map((m) => ({ from: senderName(m[1] ?? ""), body: (m[2] ?? "").trim().replace(/^Message from [^\n]*:\n/, "") })),
  ];
  if (found.length === 0) return null;
  return { messages: found, rest: text.replace(PEER_TAG, "").replace(CHANNEL_TAG, "").trim() };
}
