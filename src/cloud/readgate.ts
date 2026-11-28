// The read gate for a CLOUD peer. The local peer has hooks/read-gate.mjs as a Claude Code command hook; a cloud session is driven through the
// Agent SDK, so the same gate is a programmatic PreToolUse hook passed to query() by agentd. While assigned references are unread ONLY these pass: a plain `qr read DOC~UUID`, the quick-read
// MCP's tools, and the tools that message another agent (asking the Creator, closing the channel). Everything else is refused with the list and the command for each.
// The unread list is asked of the local daemon through the gateway (GET /read-gate?session=<id>). A daemon that does not answer must not freeze the peer: the hook allows, and the refusals of
// delegate_work and send_message stay the guarantee.
/** An assigned extraction (doc + uuid), or, with `source: true`, an original source on the pass that must still be loaded: stage 2 of the gate, uuid empty. */
export interface Ref { doc: string; uuid: string; source?: boolean; expired?: boolean }
export const MESSAGE_TOOL = /^(mcp__claude-in-gcp__|mcp__claude-science-mcp__|mcp__claude-science-channel__|mcp__codex-opencode-bridge__|mcp__messaging|SendMessage$|CrossSessionMessage$|SendToProject$)/;
export const READ_TOOL = /^mcp__quick-read__/;
const PLAIN_QR_READ = /^\s*(?:\S*\/)?qr\s+read\s+(?:--work-hash\s+[\w-]+\s+)?([^\s;&|<>`$()\\'"-][^\s;&|<>`$()\\'"]*)(?:\s+--(?:work-hash|reader)\s+[\w-]+)*\s*$/;

export function decide(input: { tool_name?: unknown; tool_input?: { command?: unknown } }, unread: Ref[] | null | undefined): { allow: true } | { allow: false; reason: string } {
  // Manual WebFetch is banned for a cloud peer: web and arXiv sources come only through the Creator's delegation (optional_references) and fetch_original_source_content. Always, not only while something is unread.
  if (String(input?.tool_name ?? "") === "WebFetch") return { allow: false, reason: "WebFetch is not available to you. Original sources reach you through your delegation: read the extractions you were given, then load their full source with fetch_original_source_content. If you need another source, ask your Creator to register it and delegate it." };
  if (!unread || unread.length === 0) return { allow: true };
  const tool = String(input?.tool_name ?? "");
  // A pass that ended by the clock (plan decision 5): the channel was closed for the Worker; nothing is allowed, not even messaging, until its next delegation.
  if (unread.some((r) => r.expired)) return { allow: false, reason: "Your delegation's pass expired after 20 minutes and its channel was closed. Do nothing more: stay idle until your Creator sends your next delegation." };
  if (MESSAGE_TOOL.test(tool) || READ_TOOL.test(tool)) return { allow: true };
  if (tool === "Bash" && PLAIN_QR_READ.test(String(input?.tool_input?.command ?? ""))) return { allow: true };
  const reads = unread.filter((r) => !r.source), srcs = unread.filter((r) => r.source);
  const list = [...reads.map((r) => `  qr read ${r.doc}~${r.uuid}`), ...srcs.map((r) => `  fetch_original_source_content source=${r.doc} content_file_path=<a path inside your own folder>`)].join("\n");
  const what = reads.length && srcs.length ? `${reads.length} assigned reference${reads.length === 1 ? "" : "s"} you have not read and ${srcs.length} original source${srcs.length === 1 ? "" : "s"} you have not loaded` : reads.length ? `${reads.length} assigned reference${reads.length === 1 ? "" : "s"} you have not read yet` : `${srcs.length} original source${srcs.length === 1 ? "" : "s"} of your pass you have not loaded yet`;
  return { allow: false, reason: `You have ${what}. Do ${unread.length === 1 ? "it" : "them"} first, one command each:\n${list}\nUntil then only reading, loading sources, asking your Creator and closing the channel are allowed.` };
}

/** The programmatic hook for query({ options: { hooks: { PreToolUse: [{ hooks: [hook] }] } } }). fetchUnread returns null when the daemon cannot answer. */
export function makeReadGateHook(fetchUnread: (sessionId: string) => Promise<Ref[] | null>): (input: any) => Promise<Record<string, unknown>> {
  return async (input) => {
    const session = String(input?.session_id ?? "");
    if (!/^[A-Za-z0-9._-]{8,80}$/.test(session)) return {};
    let unread: Ref[] | null = null;
    try { unread = await fetchUnread(session); } catch { unread = null; }
    const d = decide(input, unread);
    return d.allow ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason } };
  };
}

/** Asks the local daemon's gateway for the session's unread list. */
export function gatewayUnread(port: number, token: string, fetchImpl: typeof fetch = fetch): (sessionId: string) => Promise<Ref[] | null> {
  return async (sessionId) => {
    const r = await fetchImpl(`http://127.0.0.1:${port}/read-gate?session=${encodeURIComponent(sessionId)}`, { headers: { "x-cgcp-token": token }, signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (!r || !r.ok) return null;
    const j = (await r.json().catch(() => null)) as { unread?: Ref[] } | null;
    return Array.isArray(j?.unread) ? j!.unread : null;
  };
}
