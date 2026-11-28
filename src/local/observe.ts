// The observation routing side. Every delegation to a watched session goes through send_message: it carries the peer's private
// work-hash and its references, blurs any work-hash in message text, and reports to the Workflow UI, whose rule engine answers with the delegator's warnings.
// Cloud sessions read extractions only through the broker below, which checks the work-hash. The UI being down never stops a message.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { RUN_DIR } from "./config.js";
import { debug } from "./debug.js";
import { oneQr, qrEnv, registeredSystems, subscribedSystems, systemDirOf, systemOfRef, systemOfWorkHash, systemsOfPeer } from "./qrsystems.js";

const run = promisify(execFile);

export interface ObsConfig { url: string; slug: string; qr: string; coordinator: string; enforce: boolean; mirror_ban: boolean; demo_slugs: string[] }

const DEFAULT: ObsConfig = {
  url: "http://127.0.0.1:18640",
  slug: "auto", // one daemon serves every project: "auto" lets the Workflow server find the project from the delegator (its Creator) or the coder
  qr: "", // "" = no qr is built in: a delegation's qr is the ONE system that holds its references, a broker call's is the one that issued the work-hash (the global index, qr systems). A path here pins one qr (tests, a lone system).
  coordinator: "late-code-review",
  enforce: false, // native SendMessage to watched sessions is refused only once every delegator has the send_message tool
  mirror_ban: false, // originals and the qr databases leave the VM mirror only by an explicit step, because it re-creates the live sync
  demo_slugs: [], // extra projects whose alerts are delivered too; used only to try the alert path on mock data
};

export function obsConfig(file = path.join(RUN_DIR, "observability.json")): ObsConfig {
  try { return { ...DEFAULT, ...(JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ObsConfig>) }; }
  catch { return DEFAULT; }
}

/** The alert system's own channel. It writes to delegators; nothing can write to it. */
/** A Receiver's first line that closes the delegation: "FINAL REPORT closed=true" (LCR case 3, 2026-11-14: a session whose send_message schema predates the closed flag writes it). */
export const FINAL_FIRST_LINE = /^\s*FINAL REPORT closed=true\b/i;
/** The closed flag of a message: an explicit closed=true, or, for a Receiver's message (never one sent to an Authority, which may not close), the first-line form above. Pure. */
export function effectiveClosed(explicit: boolean | undefined, message: string, toAuthority: boolean): boolean {
  if (explicit === true) return true;
  if (toAuthority) return false;
  return FINAL_FIRST_LINE.test((message ?? "").split("\n")[0] ?? "");
}
export const ALERT_CHANNEL = "project-alert-system";

/** The role name behind a session name. list_agents disambiguates a reused name with a " (N)" suffix (a restarted session becomes
 * "late-code-review (3)"), but delegations record the name the delegator gave as reply_to. Observability matches a reply to the last
 * send by name, so both sides are recorded under this canonical form; without it every reply to a suffixed session was dropped. */
export const canonicalAgent = (name: string): string => name.replace(/ \[[0-9a-f]{4,12}\]$/i, "").replace(/ \(\d+\)$/, "");   // ListAgents names carry " (2)" and/or " [1e0a74]" (live run 11)

/** Pure: any work-hash shaped string, whole or cut short, becomes a placeholder. */
export const blurWorkHash = (text: string): string => text.replace(/whs-gia-duc-[0-9a-fA-F-]*/g, "[work-hash removed]");

export interface Ref { doc: string; uuid: string; box?: number; box_desc?: string; desrc?: string }

/** Pure: "DOC~UUID" into its parts. A document name may itself hold a colon or dots, so the last ~ splits them. */
export function parseRef(ref: string): Ref {
  const i = ref.lastIndexOf("~");
  const doc = i > 0 ? ref.slice(0, i) : "";
  const uuid = i > 0 ? ref.slice(i + 1) : "";
  if (!doc || !/^[0-9a-fA-F-]{8,36}$/.test(uuid)) throw new Error(`"${ref}" is not a DOC~UUID reference`);
  return { doc, uuid };
}

/** Pure: which qr commands the broker runs for a cloud session. Everything else, and any write flag, is refused. */
export function brokerAllows(argv: string[]): boolean {
  if (argv.length === 0 || argv.some((a) => a === "--as" || a.startsWith("--as="))) return false;
  const [cmd, action] = argv;
  if (["read", "verify", "check", "audit"].includes(cmd!)) return true;
  if (cmd === "reader") return action === "new";
  if (cmd === "fetch-source") return argv.length === 2 && /^[A-Za-z0-9._:~\/-]{1,300}$/.test(argv[1]!);   // the source only; the file name stays on the cloud side (plan: delegation passes)
  return (cmd === "doc" || cmd === "extract" || cmd === "var" || cmd === "coordinator") && action === "list";
}

export async function obsPost(p: string, body: unknown, cfg = obsConfig(), timeoutMs = 2500): Promise<any | null> {
  const origin = cfg.url.replace(/\/$/, "");
  try {
    const r = await fetch(`${origin}/api/projects/${cfg.slug}/observe/${p}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    // The request and the answer are logged (cut to 4000 characters) so a refusal can be replayed with the Workflow error log.
    const sent = JSON.stringify(body ?? null).slice(0, 4000);
    if (!r.ok) { debug.write("observe_refused", { path: p, status: r.status, body: sent, response: (await r.text().catch(() => "")).slice(0, 1000) }); return null; }
    return await r.json();
  } catch (e) { debug.write("observe_unreachable", { path: p, error: String((e as Error).message), body: JSON.stringify(body ?? null).slice(0, 4000) }); return null; }
}

/** subscribe(project): asks the Workflow server to write the same subscription add_system_of_refs writes. Returns the server's answer, or its refusal text; never throws. */
export async function obsSubscribe(project: string, folder: string, cfg = obsConfig()): Promise<{ ok: boolean; status: number; body: any }> {
  const origin = cfg.url.replace(/\/$/, "");
  try {
    const r = await fetch(`${origin}/api/projects/${encodeURIComponent(project)}/subscribe-refs`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ file_path_to_qr_refs: folder }), signal: AbortSignal.timeout(130_000) });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
  } catch (e) { debug.write("observe_unreachable", { path: "subscribe-refs", error: String((e as Error).message) }); return { ok: false, status: 0, body: { error: `the Workflow server is unreachable: ${String((e as Error).message)}` } }; }
}

/** What a person can see of a text: zero-width characters, the word joiner, the BOM and the Hangul fillers are removed, then it is trimmed. A description made only of those looks blank and counts as blank. */
export const visibleText = (t: string | undefined): string => (t ?? "").replace(/[\u200B-\u200D\u2060\uFEFF\u3164\u115F\u1160]/g, "").trim();
/** At least `min` visible characters and at least one letter or digit (so "-----" or "....." is not a description). */
export const hasText = (t: string | undefined, min: number): boolean => { const v = visibleText(t); return v.length >= min && /[\p{L}\p{N}]/u.test(v); };

/** The closed Code attempts of one coder that are neither verified nor replayed yet (the send gate, ). null when the Workflow server cannot answer: the gate then lets the message through and says so. */
export async function obsUndecided(peer: string, cfg = obsConfig(), by?: { delegator: string; delegator_id?: string }): Promise<{ read_attempt_id: number; attempt_no: number; severity: string }[] | null> {
  try {
    const who = by ? `&delegator=${encodeURIComponent(by.delegator)}${by.delegator_id ? `&delegator_id=${encodeURIComponent(by.delegator_id)}` : ""}` : "";
    const r = await fetch(`${cfg.url.replace(/\/$/, "")}/api/projects/${cfg.slug}/observe/undecided?peer=${encodeURIComponent(peer)}${who}`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) { debug.write("observe_refused", { path: "undecided", status: r.status }); return null; }
    return ((await r.json()) as { undecided?: { read_attempt_id: number; attempt_no: number; severity: string }[] }).undecided ?? [];
  } catch (e) { debug.write("observe_unreachable", { path: "undecided", error: String((e as Error).message) }); return null; }
}

/** The readings assigned to one coder that nothing has read yet (the unread-reading gate, ). null when the Workflow server cannot answer: the gate then lets the message through. */
export async function obsUnread(peer: string, cfg = obsConfig()): Promise<{ doc: string; uuid: string; at: string }[] | null> {
  try {
    const r = await fetch(`${cfg.url.replace(/\/$/, "")}/api/projects/${cfg.slug}/observe/unread?peer=${encodeURIComponent(peer)}`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) { debug.write("observe_refused", { path: "unread", status: r.status }); return null; }
    return ((await r.json()) as { unread?: { doc: string; uuid: string; at: string }[] }).unread ?? [];
  } catch (e) { debug.write("observe_unreachable", { path: "unread", error: String((e as Error).message) }); return null; }
}

/** A work-hash is bound to its addresses: true when DOC~UUID was assigned to this peer in any project the daemon knows, false when none assigned it,
 *  null when no Workflow server answered (the broker then refuses: an address that cannot be checked is not read). */
export async function obsAssigned(peer: string, ref: string, cfg = obsConfig()): Promise<boolean | null> {
  let answered = false;
  for (const slug of new Set([...(cfg.slug === "auto" ? [] : [cfg.slug]), ...cfg.demo_slugs, ...(await obsProjects(cfg).catch(() => [] as string[]))])) {
    try {
      const r = await fetch(`${cfg.url.replace(/\/$/, "")}/api/projects/${encodeURIComponent(slug)}/observe/assigned?peer=${encodeURIComponent(peer)}&ref=${encodeURIComponent(ref)}`, { signal: AbortSignal.timeout(2500) });
      if (!r.ok) continue;
      answered = true;
      if (((await r.json()) as { assigned?: boolean }).assigned === true) return true;
    } catch (e) { debug.write("observe_unreachable", { path: "assigned", error: String((e as Error).message) }); }
  }
  return answered ? false : null;
}

/** The open delegation of a coder (a Receiver's send_message must match one, ): { open } with who opened it, or { open: null } when its channel is closed. null when the Workflow server cannot answer: the check then lets the message through. */
export async function obsDelegation(peer: string, cfg = obsConfig(), delegator?: string): Promise<{ open: { delegator: string; since: string } | null } | null> {
  try {
    const r = await fetch(`${cfg.url.replace(/\/$/, "")}/api/projects/${cfg.slug}/observe/delegation?peer=${encodeURIComponent(peer)}${delegator ? `&delegator=${encodeURIComponent(delegator)}` : ""}`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) { debug.write("observe_refused", { path: "delegation", status: r.status }); return null; }
    return { open: ((await r.json()) as { open?: { delegator: string; since: string } | null }).open ?? null };
  } catch (e) { debug.write("observe_unreachable", { path: "delegation", error: String((e as Error).message) }); return null; }
}

/** Every project the Workflow server shows: each has its own Creator, so each one's alerts and replays are delivered (not only the configured one). */
export async function obsProjects(cfg = obsConfig()): Promise<string[]> {
  try {
    const r = await fetch(`${cfg.url.replace(/\/$/, "")}/api/projects`, { signal: AbortSignal.timeout(2500) });
    return r.ok ? (((await r.json()) as { projects?: { id: string }[] }).projects ?? []).map((p) => p.id) : [];
  } catch { return []; }
}

/** The environment of qr runs made by the routing tool (a read it makes is not a touch). Read per call, not at load: a folder set after start-up (QR_SUBSCRIPTIONS) must reach qr. */
const quiet = () => ({ ...process.env, QR_SOURCE: "system" });

/** Which system serves a delegation, returned as its FOLDER (since 2026-11-25 every system is run by the one qr, so the folder is what names it).
 *  A path in the configuration pins it. Otherwise: the ONE system that holds every reference named; with no reference, the system in which the peer already has
 *  a work-hash, else the only registered system. Anything else is refused with the reason, never guessed: one delegation draws on one system, and an ambiguous reference names no system. */
export function pickQr(rawRefs: string[], peer: string, cfg = obsConfig()): string {
  if (cfg.qr) return systemDirOf(cfg.qr);
  if (rawRefs.length) {
    const dirs = new Set<string>();
    for (const raw of rawRefs) {
      const { doc, uuid } = parseRef(raw.trim());
      const hit = systemOfRef(doc, uuid);
      if (!hit) throw new Error(`no system of references holds ${raw} (is its system listed? qr systems discover ROOT)`);
      if ("error" in hit) throw new Error(hit.error);
      dirs.add(hit.qr_dir);
    }
    if (dirs.size > 1) throw new Error(`these references are in ${dirs.size} different systems of references (${[...dirs].join(", ")}); one delegation draws on one system`);
    return [...dirs][0]!;
  }
  const own = systemsOfPeer(peer);
  if (own.length === 1) return own[0]!.qr_dir;
  const all = registeredSystems();
  const active = all.length > 1 ? subscribedSystems() : all;   // several systems exist: the ones a project subscribed to are the ones in use
  if (!own.length && active.length === 1) return active[0]!.qr_dir;
  throw new Error(own.length > 1 ? `${peer} has a work-hash in ${own.length} systems of references; name a reference so the system is known` : all.length ? `this delegation names no reference and ${all.length} systems of references are registered; name a reference so the system is known` : "no system of references is registered (qr systems discover ROOT)");
}

/** The peer's persisted work-hash, created by qr on first use. Nothing else in this process keeps it. */
export async function workHash(peer: string, cfg = obsConfig(), qr: string = cfg.qr): Promise<string> {
  if (!qr) throw new Error("no system of references was chosen for this work-hash (pickQr)");
  const { stdout } = await run(oneQr(), ["workhash", "ensure", peer, "--as", cfg.coordinator], { env: qrEnv(systemDirOf(qr), { QR_SOURCE: "system" }), timeout: 15_000 });
  return stdout.trim();
}

/** Each reference resolved to its full extraction id; one that does not exist refuses the send, so a typo can never become an assignment nobody can satisfy. */
export async function resolveRefs(refs: string[], cfg = obsConfig(), qr: string = cfg.qr): Promise<Ref[]> {
  const out: Ref[] = [];
  for (const raw of refs) {
    const { doc, uuid } = parseRef(raw.trim());
    const dir = qr ? systemDirOf(qr) : pickQr([raw], "", cfg);
    let stdout = "";
    try { ({ stdout } = await run(oneQr(), ["extract", "list", doc], { env: qrEnv(dir, { QR_SOURCE: "system" }), timeout: 15_000, maxBuffer: 4_000_000 })); }
    catch { throw new Error(`no document ${doc} in the system of references`); }
    const full = stdout.split("\n").map((l) => l.split("\t")[0]!).filter((l) => l.startsWith(`${doc}~${uuid}`));
    if (full.length !== 1) throw new Error(full.length ? `${raw} matches more than one extraction` : `no extraction ${raw}`);
    out.push({ doc, uuid: full[0]!.slice(doc.length + 1) });
  }
  return out;
}

/** The part of a delegation only the peer sees: its work-hash, what to read, and how. */
export function privateBlock(hash: string, refs: Ref[], system: string): string {
  // The command a peer runs is the one qr, the same path inside the container (the skills mirror); its work-hash names the system (`system` is kept for callers).
  void system; const qr = oneQr();
  const lines = [`\n\n---\n[private to you] Your work-hash: ${hash}\nNever repeat it in a message. Pass it to every qr command: ${qr} read DOC~UUID --work-hash <your work-hash>\nqr usage: add -h to a read command to see its flags (${qr} extract list -h --work-hash <your work-hash>). You may run only the read commands: read, verify, check, audit, doc list (the documents), extract list DOC (the extractions of one document), var list. Anything that writes to the system of references is refused: report a needed change to your delegator.`];
  if (refs.some((r) => r.box !== undefined)) {
    // Sets: each is a purposeful group of references with its own description; a set of code sections is one Code attempt, a set of research passages one Research Reading.
    const boxes = [...new Set(refs.map((r) => r.box!))].sort((a, b) => a - b);
    lines.push(`Re-read these sets of extractions before implementing, with qr read (verify also counts). Earlier reads do not count:\n${boxes.map((n) => { const its = refs.filter((r) => r.box === n); return `Set ${n}: ${its[0]!.box_desc}\n${its.map((r) => `- ${r.doc}~${r.uuid} (${r.desrc})`).join("\n")}`; }).join("\n")}`);
  } else if (refs.length) lines.push(`Re-read these extractions before implementing, with qr read (verify also counts). Earlier reads do not count:\n${refs.map((r) => `- ${r.doc}~${r.uuid}`).join("\n")}`);
  else lines.push("This delegation assigns no research reading.");
  return lines.join("\n");
}

/** The broker: a cloud session's read command, run here where the references live. */
export async function runBroker(body: { script?: unknown; argv?: unknown; work_hash?: unknown }, cfg = obsConfig()): Promise<{ status: number; json: unknown }> {
  const argv = Array.isArray(body.argv) && body.argv.every((a) => typeof a === "string") ? (body.argv as string[]) : [];
  const hash = typeof body.work_hash === "string" ? body.work_hash : "";
  if (!/^whs-gia-duc-[0-9a-f-]{36}$/.test(hash)) return { status: 403, json: { error: "a valid work-hash is required" } };
  if (!brokerAllows(argv)) return { status: 403, json: { error: "cloud agents may only run read commands" } };
  // The work-hash names its system (the global index): a hash of one system never reads another's. A pinned system (configuration) overrides. Since 2026-11-25 the script the
  // cloud session ran must be the ONE qr (a mirrored per-folder copy is refused), and the broker runs the one qr on the hash's system folder.
  const dir = cfg.qr ? systemDirOf(cfg.qr) : systemOfWorkHash(hash)?.qr_dir;
  if (!dir) return { status: 403, json: { error: "no system of references issued this work-hash" } };
  // The work-hash is bound to its addresses: a read or verify names one DOC~UUID, and it must be one the delegation assigned to this hash's peer.
  if (argv[0] === "read" || argv[0] === "verify") {
    const ref = argv.slice(1).find((x) => /^[^~\s-][^~\s]*~[0-9a-fA-F-]{8,36}$/.test(x)) ?? "", peer = systemOfWorkHash(hash)?.peer;
    if (!ref || !peer) return { status: 403, json: { error: "a read names one DOC~UUID, and the work-hash must name its peer" } };
    const assigned = await obsAssigned(peer, ref, cfg);
    if (assigned === null) return { status: 503, json: { error: "the Workflow server did not answer, so the addresses of this work-hash cannot be checked; nothing was read" } };
    if (!assigned) { debug.write("broker_wrong_address", { peer, ref }); return { status: 403, json: { error: `this work-hash is not assigned to ${ref}: a work-hash reads only the addresses its delegation assigned to you. Ask the Creator to assign it.` } }; }
  }
  // The full original source for a cloud peer (plan ~/.claude/plans/quick-read-delegation-passes.md): the Workflow server checks the peer's pass and hands out the snapshot text; the thin client writes it into the peer's own jail.
  if (argv[0] === "fetch-source") {
    const peer = systemOfWorkHash(hash)?.peer; if (!peer) return { status: 403, json: { error: "no system of references issued this work-hash" } };
    const reasons: string[] = [];
    for (const slug of new Set([...(cfg.slug === "auto" ? [] : [cfg.slug]), ...cfg.demo_slugs, ...(await obsProjects(cfg).catch(() => []))])) {
      const r = await obsPost("source-text", { peer, source: argv[1] }, { ...cfg, slug }, 15_000);
      if (r?.ok && typeof r.text === "string") return { status: 200, json: { code: 0, stdout: r.text, stderr: "" } };
      if (r?.reason) reasons.push(String(r.reason));
    }
    return { status: 200, json: { code: 1, stdout: "", stderr: `fetch-source refused: ${[...new Set(reasons)].find((x) => !/hold no pass/.test(x)) ?? reasons[0] ?? "you hold no pass for this source"}` } };
  }
  let same = false;
  try { same = fs.realpathSync(String(body.script ?? "")) === fs.realpathSync(oneQr()); } catch { /* an unknown path */ }
  if (!same) return { status: 403, json: { error: `run the one qr, ${oneQr()} (copies of qr are banned since 2026-11-25): ${oneQr()} read DOC~UUID --work-hash <your work-hash>` } };
  try {
    const { stdout, stderr } = await run(oneQr(), [...argv, "--work-hash", hash], { env: qrEnv(dir, { QR_SOURCE: "cloud" }), timeout: 60_000, maxBuffer: 8_000_000 });
    return { status: 200, json: { code: 0, stdout, stderr } };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { status: 200, json: { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? err.message ?? "" } };
  }
}
