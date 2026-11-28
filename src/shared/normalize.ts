// Converts one Claude Code message (an SDK message or a transcript JSONL line) into transcript events.
// No Node imports: the UI may share this module. Odd input yields no events instead of throwing.

import { classifyError, isApiErrorMessage, isRetryMessage, messageText, retryAlert } from "./alerts.js";
import type { AlertKind, TranscriptEvent, TranscriptRole } from "./protocol.js";

type JsonObject = Record<string, unknown>;

interface Draft {
  role: TranscriptRole;
  text?: string;
  toolName?: string;
  toolInput?: unknown;
  toolUseId?: string;
  isError?: boolean;
  errorKind?: AlertKind;
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is JsonObject => isObject(p) && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("\n");
  }
  return "";
}

function draftsFor(m: unknown): Draft[] {
  if (!isObject(m)) return [];
  const drafts: Draft[] = [];

  if (isApiErrorMessage(m)) {
    const text = messageText(m) || `API error: ${String(m.error)}`;
    return [{ role: "system", text, isError: true, errorKind: classifyError(m.error, text) }];
  }

  if (isRetryMessage(m)) {
    const a = retryAlert(m, "");
    return [{ role: "system", text: a.message, isError: true, errorKind: a.kind }];
  }

  if (m.type === "system") {
    const subtype = m.subtype;
    if (typeof subtype === "string" && subtype !== "init" && subtype !== "status") {
      drafts.push({ role: "system", text: subtype });
    }
    return drafts;
  }

  // A development-channel message is stored as a queued_command attachment, not as a user entry. It is the user-side text of the turn it starts.
  if (m.type === "attachment" && isObject(m.attachment) && m.attachment.type === "queued_command" && typeof m.attachment.prompt === "string" && m.attachment.prompt.trimStart().startsWith("<channel ")) {
    return [{ role: "user", text: m.attachment.prompt }];
  }

  if (m.type !== "user" && m.type !== "assistant") return drafts;
  const textRole: TranscriptRole = m.type === "user" ? "user" : "assistant";
  const content = isObject(m.message) ? m.message.content : undefined;

  if (typeof content === "string") {
    drafts.push({ role: textRole, text: content });
    return drafts;
  }
  if (!Array.isArray(content)) return drafts;

  for (const block of content) {
    if (!isObject(block)) continue;
    switch (block.type) {
      case "text":
        if (typeof block.text === "string") drafts.push({ role: textRole, text: block.text });
        break;
      case "tool_use":
        drafts.push({
          role: "tool_use",
          toolName: typeof block.name === "string" ? block.name : undefined,
          toolInput: block.input,
          toolUseId: typeof block.id === "string" ? block.id : undefined,
        });
        break;
      case "tool_result":
        drafts.push({
          role: "tool_result",
          text: toolResultText(block.content),
          isError: block.is_error === true,
          toolUseId: typeof block.tool_use_id === "string" ? block.tool_use_id : undefined,
        });
        break;
      default:
        // Thinking and other block types are dropped.
        break;
    }
  }
  return drafts;
}

export function normalizeMessage(m: unknown, nextSeq: () => number, ts: string): TranscriptEvent[] {
  // Claude Code's compaction summary is stored as a user record, but nobody wrote it. The human does not want to see it (2026-11-09).
  if ((m as { isCompactSummary?: boolean } | null)?.isCompactSummary) return [];
  let drafts: Draft[];
  try {
    drafts = draftsFor(m);
  } catch {
    return [];
  }
  return drafts.map((d) => {
    const ev: TranscriptEvent = { seq: nextSeq(), ts, role: d.role };
    if (d.text !== undefined) ev.text = d.text;
    if (d.toolName !== undefined) ev.toolName = d.toolName;
    if (d.toolInput !== undefined) ev.toolInput = d.toolInput;
    if (d.toolUseId !== undefined) ev.toolUseId = d.toolUseId;
    if (d.isError !== undefined) ev.isError = d.isError;
    if (d.errorKind !== undefined) ev.errorKind = d.errorKind;
    return ev;
  });
}
