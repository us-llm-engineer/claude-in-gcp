// Finds the local Claude Code sessions of a project folder by reading their transcript files.
// Claude Code keeps one <projectsDir>/<slug>/<sessionId>.jsonl per session.

import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import type { SearchHit, SearchResult } from "../shared/protocol.js";

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const TITLE_MAX_CHARS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SearchDeps {
  projectsDir: string;
  isRunningLocally: (sessionId: string) => boolean;
  isWatched: (sessionId: string) => boolean;
}

type JsonObject = Record<string, unknown>;

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Claude Code's project directory name: every character outside [A-Za-z0-9] becomes "-". Pure. */
export function projectSlug(folder: string): string {
  const trimmed = folder.endsWith("/") ? folder.slice(0, -1) : folder;
  return trimmed.replace(/[^A-Za-z0-9]/g, "-");
}

/** Normalises an absolute folder path (no trailing slash). Throws on empty, relative or NUL-containing input. */
export function requireAbsoluteFolder(folder: string): string {
  if (folder === "") {
    throw new Error("folder is required (got an empty string)");
  }
  if (folder.includes("\0")) {
    throw new Error("folder must not contain NUL bytes");
  }
  if (!isAbsolute(folder)) {
    throw new Error(`folder must be an absolute path, got "${folder}"`);
  }
  const normalized = normalize(folder);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function readRange(fd: number, start: number, length: number): string {
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buf, offset, length - offset, start + offset);
    if (n === 0) break;
    offset += n;
  }
  return buf.subarray(0, offset).toString("utf8");
}

/**
 * Returns the lines to scan. Small files are read whole; large ones contribute only the first 64 KiB
 * and the last 256 KiB. The partial line at each cut is not valid JSON, so the parser skips it.
 */
function scanLines(path: string): string[] {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      return readRange(fd, 0, size).split("\n");
    }
    const head = readRange(fd, 0, HEAD_BYTES).split("\n");
    const tail = readRange(fd, size - TAIL_BYTES, TAIL_BYTES).split("\n");
    return [...head, ...tail];
  } finally {
    closeSync(fd);
  }
}

/** The text of a user message: its string content, or the first text block of its content array. */
function firstLineOfUserText(obj: JsonObject): string | undefined {
  const message = obj.message;
  const content = isObject(message) ? message.content : undefined;
  let text: string | undefined;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const block = content.find(
      (b): b is JsonObject => isObject(b) && b.type === "text" && typeof b.text === "string",
    );
    text = block ? (block.text as string) : undefined;
  }
  if (text === undefined) return undefined;
  const line = text.split("\n")[0]!.trim().slice(0, TITLE_MAX_CHARS);
  return line === "" ? undefined : line;
}

/**
 * Title precedence: last "custom-title", else last "agent-name", else the first user message
 * (60 characters, one line), else the file's base name without ".jsonl".
 */
export function readTitle(jsonlPath: string): string {
  const fallback = basename(jsonlPath, ".jsonl");
  let lines: string[];
  try {
    lines = scanLines(jsonlPath);
  } catch {
    return fallback;
  }

  let customTitle: string | undefined;
  let agentName: string | undefined;
  let firstUser: string | undefined;
  for (const line of lines) {
    if (line.trim() === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(obj)) continue;
    if (obj.type === "custom-title") {
      if (typeof obj.customTitle === "string" && obj.customTitle.trim() !== "") {
        customTitle = obj.customTitle.trim();
      }
    } else if (obj.type === "agent-name") {
      if (typeof obj.agentName === "string" && obj.agentName.trim() !== "") {
        agentName = obj.agentName.trim();
      }
    } else if (obj.type === "user" && firstUser === undefined) {
      firstUser = firstLineOfUserText(obj);
    }
  }
  return customTitle ?? agentName ?? firstUser ?? fallback;
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Lists the sessions of a folder, most recent first. A missing project directory gives an empty list. */
export function searchSessions(folder: string, deps: SearchDeps): SearchResult {
  requireAbsoluteFolder(folder);
  const dir = join(deps.projectsDir, projectSlug(folder));

  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err)) return { folder, sessions: [] };
    throw err;
  }

  const candidates: { sessionId: string; path: string; mtime: Date }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const sessionId = entry.name.slice(0, -".jsonl".length);
    if (!UUID_RE.test(sessionId)) continue;
    const path = join(dir, entry.name);
    try {
      candidates.push({ sessionId, path, mtime: statSync(path).mtime });
    } catch {
      // The file vanished between readdir and stat; skip it.
    }
  }
  candidates.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

  const sessions: SearchHit[] = candidates.map((c) => ({
    sessionId: c.sessionId,
    title: readTitle(c.path),
    lastActivity: c.mtime.toISOString(),
    runningLocally: deps.isRunningLocally(c.sessionId),
    watched: deps.isWatched(c.sessionId),
  }));
  return { folder, sessions };
}
