// What a Receiver touched, from the tool calls in its transcript (Code attempts, ). Pure: events in, file touches out.
// Reads give their own line range (offset and limit); edits give the new text so the workflow server can find its lines in the file there.
import fs from "node:fs";
import path from "node:path";

export type Range = [number, number];
export interface Touch { file: string; ranges?: Range[]; snippets?: string[]; bash?: boolean }
export interface Touches { reads: Touch[]; edits: Touch[]; unseen?: number }
export interface ToolCall { toolName?: string; toolInput?: unknown }

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);

function add(list: Touch[], t: Touch) {
  const hit = list.find((x) => x.file === t.file);
  if (!hit) { list.push({ file: t.file, ranges: t.ranges ? [...t.ranges] : undefined, snippets: t.snippets ? [...t.snippets] : undefined, ...(t.bash ? { bash: true } : {}) }); return; }
  if (!t.bash) hit.bash = undefined;   // a located touch (Edit, heredoc text) makes the file's edit known
  // A whole-file touch (no ranges) stays whole.
  if (!hit.ranges || !t.ranges) hit.ranges = undefined; else hit.ranges.push(...t.ranges);
  if (t.snippets) hit.snippets = [...(hit.snippets ?? []), ...t.snippets];
}

/** cat <file>, head/tail <file>, sed -n 'S,Ep' <file> in a Bash command: the reads that bypass the Read tool. Best effort; a pipeline with several files reads each. */
export function bashReads(cmd: string): Touch[] {
  const out: Touch[] = [];
  for (const part of cmd.split(/&&|\|\||;|\n/)) {
    const sed = part.match(/\bsed\s+-n\s+['"]?(\d+),(\d+)p['"]?\s+(\S+)/);
    if (sed) { out.push({ file: sed[3]!.replace(/['"]/g, ""), ranges: [[Number(sed[1]), Number(sed[2])]] }); continue; }
    const cat = part.match(/^\s*(?:cat|nl|bat)\s+(?:-\S+\s+)*([^\s|<>]+)/);
    if (cat) out.push({ file: cat[1]!.replace(/['"]/g, "") });
  }
  return out.filter((t) => path.extname(t.file) !== "" && !t.file.startsWith("-"));
}

const clean = (f: string) => f.replace(/^['"]|['"]$/g, "");
const isFile = (f: string) => f.length > 0 && !f.startsWith("-") && !f.startsWith("&") && f !== "/dev/null" && path.extname(clean(f)) !== "";

/** Edits made through Bash (bug order 2026-11-13: a modify made with sed -i or a heredoc was never seen). A heredoc appended with >> or tee -a gives its text, so the server can find its lines; sed -i, > without text, cp and mv name the file only (`bash: true`: the lines are not known). git apply, patch, perl -i and python file writes name no file: they are only counted as `unseen`. Best effort, never throws. */
export function bashEdits(cmd: string): { edits: Touch[]; unseen: number } {
  const edits: Touch[] = [];
  let unseen = 0;
  const lines = cmd.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const here = line.match(/<<-?\s*(['"]?)(\w+)\1/);
    let body: string | undefined;
    if (here) { const end = lines.findIndex((l, j) => j > i && l.trim() === here[2]); const stop = end < 0 ? lines.length : end; body = lines.slice(i + 1, stop).join("\n"); i = stop; }
    for (const part of line.split(/&&|\|\||;/)) {
      const sed = part.match(/\bsed\s+(?:-[a-zA-Z]*i\S*|--in-place\S*)\s+(.*)$/);
      if (sed) {
        const args = sed[1]!.split(/\s+/).filter(Boolean);
        let script = false;
        for (let k = 0; k < args.length; k++) { const a = args[k]!; if (a === "-e" || a === "-f") { script = true; k++; continue; } if (a.startsWith("-")) continue; if (!script) { script = true; continue; } if (isFile(a)) edits.push({ file: clean(a), bash: true }); }
        continue;
      }
      const append = part.match(/(?:>>|\btee\s+-a\s+)\s*([^\s|<>&;]+)/), write = part.match(/(?:^|[^>0-9&])>\s*([^\s|<>&;]+)/) ?? part.match(/\btee\s+(?!-)([^\s|<>&;]+)/);
      if (append && isFile(append[1]!)) { edits.push(body ? { file: clean(append[1]!), snippets: [body] } : { file: clean(append[1]!), bash: true }); continue; }
      if (write && isFile(write[1]!)) { edits.push({ file: clean(write[1]!), ...(body ? {} : { bash: true }) }); continue; }
      const mv = part.match(/\b(?:cp|mv)\s+(?:-\S+\s+)*\S+\s+([^\s|<>&;]+)\s*$/);
      if (mv && isFile(mv[1]!)) { edits.push({ file: clean(mv[1]!), bash: true }); continue; }
      if (/\bgit\s+apply\b|(?:^|\s)patch\s|\bperl\s+-\S*i|\.write_text\(|\.write\(|open\([^)]*['"][wa]b?['"]/.test(part)) unseen++;
    }
  }
  return { edits, unseen };
}

export function extractTouches(calls: ToolCall[]): Touches {
  const t: Touches = { reads: [], edits: [], unseen: 0 };
  for (const c of calls) {
    const input = (c.toolInput ?? {}) as Record<string, unknown>;
    const file = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
    switch (c.toolName) {
      case "Read": {
        if (!file) break;
        const off = num(input.offset), lim = num(input.limit);
        add(t.reads, { file, ranges: off !== undefined || lim !== undefined ? [[Math.max(1, off ?? 1), Math.max(1, off ?? 1) + (lim ?? 2000) - 1]] : undefined });
        break;
      }
      case "Edit": if (file) add(t.edits, { file, snippets: [str(input.new_string) ?? ""].filter(Boolean) }); break;
      case "MultiEdit": if (file && Array.isArray(input.edits)) add(t.edits, { file, snippets: (input.edits as { new_string?: unknown }[]).map((e) => str(e.new_string) ?? "").filter(Boolean) }); break;
      case "Write": case "NotebookEdit": if (file) add(t.edits, { file }); break;
      case "Bash": {
        const cmd = str(input.command);
        if (cmd) { for (const r of bashReads(cmd)) add(t.reads, r); const b = bashEdits(cmd); for (const e of b.edits) add(t.edits, e); t.unseen = (t.unseen ?? 0) + b.unseen; }
        break;
      }
      default: break;
    }
  }
  return t;
}

/** Tool calls of a local Claude Code session from its jsonl transcript, between two instants. */
export function localCalls(sessionId: string, fromIso: string, toIso: string, configDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME ?? "", ".claude")): ToolCall[] {
  const root = path.join(configDir, "projects");
  let file: string | undefined;
  try { for (const d of fs.readdirSync(root)) { const f = path.join(root, d, `${sessionId}.jsonl`); if (fs.existsSync(f)) { file = f; break; } } } catch { return []; }
  if (!file) return [];
  const out: ToolCall[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"tool_use"')) continue;
    try {
      const j = JSON.parse(line) as { timestamp?: string; message?: { content?: { type?: string; name?: string; input?: unknown }[] } };
      if (!j.timestamp || j.timestamp <= fromIso || j.timestamp > toIso) continue;
      for (const c of j.message?.content ?? []) if (c.type === "tool_use") out.push({ toolName: c.name, toolInput: c.input });
    } catch { /* a partial line */ }
  }
  return out;
}
