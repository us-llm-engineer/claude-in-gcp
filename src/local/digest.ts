// What an agent gets when it reads a cloud session: the latest events, bounded, so one call cannot fill its context. The full transcript is in the UI.
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters]` : s);

export function transcriptDigest(page: { events: any[]; next: number }, limit = 30, maxText = 1500) {
  const n = Math.max(1, Math.min(200, Math.floor(limit) || 30));
  const events = page.events.slice(-n).map((e) => ({
    seq: e.seq,
    ts: e.ts,
    role: e.role,
    ...(e.toolName !== undefined ? { toolName: e.toolName } : {}),
    ...(e.toolInput !== undefined ? { toolInput: cut(JSON.stringify(e.toolInput) ?? "", 300) } : {}),
    ...(e.text !== undefined ? { text: cut(String(e.text), maxText) } : {}),
    ...(e.isError ? { isError: true } : {}),
  }));
  return { events, next: page.next, omitted: page.events.length - events.length };
}
