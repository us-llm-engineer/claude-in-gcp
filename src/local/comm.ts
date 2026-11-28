// The Communication rules at the place every cloud session's message passes. The same pure decision as the workflow server's
// store/comm.ts (both are tested against fixtures/comm-cases.json there). The rule file is read offline and re-read whenever it changes on disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CommFile { version: 1; projects: Record<string, { alias: string; creator: { session_id: string | null; name: string | null } | null; members: { name: string; session_id: string | null }[]; allow: { from: string; to: string }[]; authority?: { ruler: string; ruled: string }[] }> }
export interface Decision { allow: boolean; reason?: string; project?: string }

const DEFAULT_FILE = path.join(os.homedir(), ".claude", "mcp-servers", "visualize-work-flow", "data", "comm-rules.json");
/** The rule file; CGCP_COMM_RULES overrides it (read at each call, so tests and a moved install both work). */
export const rulesFile = (): string => process.env.CGCP_COMM_RULES || DEFAULT_FILE;
const canonical = (n: string): string => n.replace(/ \(\d+\)$/, "").trim();

export function decide(file: CommFile, fromId: string | null, toRef: string): Decision {
  const to = toRef.trim();
  const toCanon = canonical(to).toLowerCase();
  let involved = false;
  let firstDeny: Decision | undefined;
  for (const p of Object.values(file.projects ?? {})) {
    if (!p.members?.length) continue;
    const idName = (id: string): string | null => {
      if (p.creator?.session_id === id) return p.creator.name ? canonical(p.creator.name) : "creator";
      return p.members.find((m) => m.session_id === id)?.name ?? null;
    };
    const fromName = fromId ? idName(fromId) : null;
    const toName = idName(to) ?? canonical(to);
    const isMember = (n: string | null) => !!n && p.members.some((m) => m.name.toLowerCase() === n.toLowerCase());
    const fromIsCreator = !!fromId && p.creator?.session_id === fromId;
    const toIsCreator = p.creator?.session_id === to || (!!p.creator?.name && canonical(p.creator.name).toLowerCase() === toCanon);
    if (!isMember(fromName) && !isMember(toName)) continue;
    involved = true;
    const opened = !!fromName && p.allow.some((a) => a.from.toLowerCase() === fromName.toLowerCase() && a.to.toLowerCase() === toName.toLowerCase());
    if (fromIsCreator || toIsCreator || opened) return { allow: true, project: p.alias };
    // A name that is not the exact name of any member but is the start of some: say so, instead of "wait for the human" (the direction may well be open for the exact name).
    const near = !isMember(toName) && toName.trim().length >= 3 ? p.members.filter((m) => m.name.toLowerCase().startsWith(toName.trim().toLowerCase())).map((m) => m.name) : [];
    if (near.length && fromName) { firstDeny ??= { allow: false, project: p.alias, reason: `project ${p.alias}: "${toName}" is not the exact name of an invited session. Use the full session name exactly as given: ${near.map((n) => `"${n}"`).join(" or ")}.` }; continue; }
    firstDeny ??= { allow: false, project: p.alias, reason: `project ${p.alias}: ${fromName ?? "this session"} may message only the Creator${p.creator?.name ? ` (${canonical(p.creator.name)})` : ""} until the human opens this direction in the Communication bubble of the Web UI.` };
  }
  return involved ? firstDeny! : { allow: true };
}

let cache: { mtime: number; file: CommFile | null; ok: boolean } = { mtime: -1, file: null, ok: true };

/** The rules, re-read when the file changed. A missing file means nobody was invited (everything passes); an unreadable one keeps the last good rules. */
export function loadRules(file = rulesFile()): CommFile | null {
  let m = 0;
  try { m = fs.statSync(file).mtimeMs; } catch { cache = { mtime: 0, file: null, ok: true }; return null; }
  if (m !== cache.mtime) {
    try { const j = JSON.parse(fs.readFileSync(file, "utf8")) as CommFile; if (j && j.version === 1 && j.projects) cache = { mtime: m, file: j, ok: true }; } catch { cache = { ...cache, mtime: m, ok: false }; }
  }
  return cache.file;
}

export function commDecide(fromId: string | null, to: string, file = rulesFile()): Decision {
  const f = loadRules(file);
  return f ? decide(f, fromId, to) : { allow: true };
}

/** Which tag a peer message carries; the same pure rule as the workflow server's store/comm.ts. "Creator": the sender is a project's Creator and the recipient one of its
 *  invited members. "Authority": the sender rules the recipient. Otherwise null and the message carries no tag. */
export function authorityTag(file: CommFile, fromId: string | null, toRef: string): "Creator" | "Authority" | null {
  if (!fromId) return null;
  const to = toRef.trim();
  const toCanon = canonical(to).toLowerCase();
  for (const p of Object.values(file.projects ?? {})) {
    if (!p.members?.length) continue;
    const toName = (p.members.find((m) => m.session_id === to)?.name ?? toCanon).toLowerCase();
    if (!p.members.some((m) => m.name.toLowerCase() === toName)) continue;
    if (p.creator?.session_id === fromId) return "Creator";
    const from = p.members.find((m) => m.session_id === fromId)?.name;
    if (from && (p.authority ?? []).some((a) => a.ruler.toLowerCase() === from.toLowerCase() && a.ruled.toLowerCase() === toName)) return "Authority";
  }
  return null;
}
// Every spelling of a tag (LCR review 2026-11-14): the text is NFKC-normalised and its format characters (zero-width, soft hyphen, BOM) removed BEFORE matching, so full-width letters and
// invisible characters cannot hide a tag. Text without a forged tag is returned unchanged.
// The OPENER is always neutralised (padding past any bound cannot hide a tag; after the name, ANY characters up to a closing ">" within 200 go with it: the receiving model reads malformed tags (x=y=z, "boss", (from boss)) as tags too . Over-stripping a prose
// fragment is accepted; letting a forged tag through is not.
const FORGED = /<\s*(\/?)\s*(creator|authority)[\s_-]*message\b(?:[^>]{0,200}>)?/giu;
/** A sender cannot forge the tags: any Creator or Authority tag in the text is replaced before the real one is added. */
export const stripTags = (text: string): string => {
  const norm = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  let hit = false;
  const out = norm.replace(FORGED, (_m, slash: string, kind: string) => { hit = true; return `[${slash ? "closing " : ""}${kind.toLowerCase()}-message tag removed]`; });
  return hit ? out : text;
};
export const wrapTag = (tag: "Creator" | "Authority" | null, text: string): string => (tag ? `<${tag}-message>\n${text}\n</${tag}-message>` : text);
/** The text as it reaches the recipient: forged tags removed, the real tag (if any authority applies) added. */
export function tagged(fromId: string | null, to: string, text: string, file = rulesFile()): string {
  const f = loadRules(file);
  return wrapTag(f ? authorityTag(f, fromId, to) : null, stripTags(text));
}

/** Which authority the sender has over the recipient: "Creator", "Authority", or null (none). */
export function authorityBetween(fromId: string | null, to: string, file = rulesFile()): "Creator" | "Authority" | null {
  const f = loadRules(file);
  return f ? authorityTag(f, fromId, to) : null;
}

export function reloadRules(file = rulesFile()): { projects: number } {
  cache = { mtime: -1, file: null, ok: true };
  const f = loadRules(file);
  return { projects: f ? Object.keys(f.projects).length : 0 };
}
