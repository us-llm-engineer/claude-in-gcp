// The local side of the cloud read gate: which assigned references has this session not read yet? Asked of every project's Workflow server (the back-end names the peer from the session id).
import { obsConfig, obsProjects, type ObsConfig } from "./observe.js";
import type { Ref } from "../cloud/readgate.js";

/** null when no project answered (the cloud hook then allows); an empty list when the session is nobody's peer or has read everything. */
export async function unreadForSession(session: string, cfg: ObsConfig = obsConfig(), fetchImpl: typeof fetch = fetch, projects: string[] | null = null): Promise<Ref[] | null> {
  const origin = cfg.url.replace(/\/$/, "");
  const slugs = projects ?? [...new Set([cfg.slug, ...cfg.demo_slugs, ...(await obsProjects(cfg).catch(() => []))].filter((x) => x !== "auto"))];
  let answered = false; const out: Ref[] = [];
  for (const slug of slugs) {
    const r = await fetchImpl(`${origin}/api/projects/${encodeURIComponent(slug)}/read-gate?session_id=${encodeURIComponent(session)}`, { signal: AbortSignal.timeout(2500) }).catch(() => null);
    if (!r || !r.ok) continue;
    const j = (await r.json().catch(() => null)) as { peer?: string | null; unread?: { doc: string; uuid: string }[]; sources?: string[]; expired?: boolean } | null;
    if (!j || !Array.isArray(j.unread)) continue;
    answered = true; for (const u of j.unread) out.push({ doc: u.doc, uuid: u.uuid });
    for (const doc of j.sources ?? []) out.push({ doc, uuid: "", source: true });
    if (j.expired) out.push({ doc: "", uuid: "", expired: true });   // the pass ended by the clock: every tool is blocked until the next delegation   // stage 2: original sources of the pass not yet loaded
  }
  return answered ? out : null;
}
