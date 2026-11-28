// File movement. Project folders sync live both ways with Mutagen; skills and config sync live one way; the session's own state moves only on request.
import { indexedSystemDirs } from "./qrsystems.js";
import { obsConfig } from "./observe.js";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CONFIG, HOME, RUN_DIR } from "./config.js";
import { SSH_BIN_DIR, SSH_HOST, rsync, ssh, tunnelReady, writeSshConfig } from "./remote.js";
import { projectSlug } from "./sessions.js";
import type { SyncConflict, SyncFolder } from "../shared/protocol.js";

const execFileP = promisify(execFile);
export const MUTAGEN = path.join(RUN_DIR, "mutagen", "mutagen");

/** Never leaves this computer. Applied to every Mutagen session and every rsync. */
export const SECRET_IGNORES = [".env", ".env.*", ".envrc", "*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx", "id_rsa*", "id_ed25519*", "*service-account*.json", "*service_account*.json", "credentials.json", ".credentials.json", ".ssh", "run/secrets"];
// Any depth: a sync root ABOVE the payments app checkout must keep its run folder out as well.
const PAYMENTS_RUN_IGNORES = ["**/payments-app/run", "**/payments-app-qa/run"];
const BULK_IGNORES = ["node_modules", ".venv", "__pycache__", ".playwright-mcp", ".mypy_cache", ".pytest_cache"];

const DENIED_PREFIXES = ["/mnt/c/Data/keys", "/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/run"];
// .perch and .perch-accounts hold Perch logins: Perch credentials stay on this computer (the VM reaches them through the SSH forwards), so that folder is never mirrored.
const DENIED_SEGMENTS = [".ssh", ".gnupg", ".perch", ".perch-accounts"];

/** Pure: may this folder be mirrored to the cloud? Only strictly below the home directory, and never a key store or the payments app's run folder. */
export function checkFolder(folder: string, home = HOME): string | null {
  const p = path.posix.normalize(folder).replace(/\/$/, "");
  if (!p.startsWith("/")) return "the folder must be an absolute path";
  if (DENIED_PREFIXES.some((d) => p === d || p.startsWith(`${d}/`))) return `${p} is a system or secret location and is never mirrored`;
  if (p === home || !p.startsWith(`${home}/`)) return `only folders below ${home} can be mirrored (strict path mirroring needs the same path on the VM)`;
  const segs = p.split("/");
  if (segs.some((s) => DENIED_SEGMENTS.includes(s)) || p === `${home}/.claude` || p.startsWith(`${home}/.claude/`)) return `${p} holds credentials or Claude's own state and is never mirrored`;
  if (/(^|\/)payments-app\/run(\/|$)/.test(p)) return `${p} holds secrets and is never mirrored`;
  return null;
}

/** Service-account keys are recognised by content, because their file names are arbitrary. Returns ignore paths relative to the folder. */
export function findServiceAccountFiles(folder: string, maxFiles = 200_000): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (dir: string, rel: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > maxFiles) return;
      if (BULK_IGNORES.includes(e.name) || e.name === ".git") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && e.name.endsWith(".json")) {
        try {
          if (fs.statSync(p).size > 64 * 1024) continue;
          const t = fs.readFileSync(p, "utf8");
          if (/"private_key"\s*:/.test(t) || /"type"\s*:\s*"(service_account|authorized_user)"/.test(t)) found.push(`/${r}`);
        } catch { /* unreadable: left to the name rules */ }
      }
    }
  };
  walk(folder, "");
  return found;
}

/** cloud agents never touch the workflow page's databases. Every project folder in the page's registry,
 * and any folder named workflow-ui, stays on this computer. */
export const WORKFLOW_UI_REGISTRY = path.join(HOME, ".claude", "mcp-servers", "visualize-work-flow", "data", "registry.json");
export const WORKFLOW_UI_MARK = "**/workflow-ui";

export function workflowUiDirs(registry = WORKFLOW_UI_REGISTRY): string[] {
  try {
    const projects = (JSON.parse(fs.readFileSync(registry, "utf8")).projects ?? []) as { dir?: unknown }[];
    return projects.map((p) => p.dir).filter((d): d is string => typeof d === "string" && d.startsWith("/")).map((d) => path.posix.normalize(d).replace(/\/$/, ""));
  } catch { return []; }
}

/** Pure: ignores that keep the workflow page's folders inside a root out of the mirror, anchored at the root. */
export function workflowUiIgnores(root: string, dirs: string[]): string[] {
  const r = path.posix.normalize(root).replace(/\/$/, "");
  return [WORKFLOW_UI_MARK, ...dirs.filter((d) => d.startsWith(`${r}/`)).map((d) => "/" + d.slice(r.length + 1))];
}

/** Research originals and the reference databases stay on this computer once the ban is on: a cloud agent reads them only through the qr broker. */
export const QR_IGNORES = ["**/exact-read-v2/originals", "**/quick-read-scripts/*.sqlite*"];

/** Pure: the reference databases of EVERY registered system of refs inside the folder stay on this computer, whatever the folder is called. The two name-based
 *  globs above stay as a floor for a system the index does not know yet. An ignore is anchored to the mirrored folder (a leading slash). */
export function qrIgnoresFor(folder: string, systemDirs: string[] = indexedSystemDirs()): string[] {
  const root = path.posix.normalize(folder).replace(/\/$/, "");
  const own = systemDirs.map((d) => path.posix.normalize(d).replace(/\/$/, "")).filter((d) => d === root || d.startsWith(`${root}/`)).map((d) => (d === root ? "/*.sqlite*" : `/${d.slice(root.length + 1)}/*.sqlite*`));
  return [...QR_IGNORES, ...own];
}

/** Pure: is this root itself a workflow page folder, or inside one? Such a root is never mirrored. */
export function insideWorkflowUi(root: string, dirs: string[]): boolean {
  const r = path.posix.normalize(root).replace(/\/$/, "");
  return r.split("/").includes("workflow-ui") || dirs.some((d) => r === d || r.startsWith(`${d}/`));
}

/** Pure: Mutagen's arguments. A payments-app checkout also keeps its run/ folder out. */
export function ignoreArgs(folder: string, workflowDirs: string[] = workflowUiDirs()): string[] {
  const extra = /(^|\/)payments-app(\/|$)/.test(folder) ? ["run"] : [];
  // A git lock belongs to one running git process; copied across, it would block git on the other side.
  if (/\/\.git$/.test(folder.replace(/\/$/, ""))) extra.push("*.lock");
  const qr = obsConfig().mirror_ban ? qrIgnoresFor(folder) : [];
  return [...SECRET_IGNORES, ...PAYMENTS_RUN_IGNORES, ...BULK_IGNORES, ...workflowUiIgnores(folder, workflowDirs), ...qr, ...extra].flatMap((i) => ["--ignore", i]);
}

/** The path as given and where it really leads: a symlink below home must not smuggle a key store into the mirror. */
export function checkResolved(folder: string, home = HOME): string | null {
  const direct = checkFolder(folder, home);
  if (direct) return direct;
  let real: string;
  try { real = fs.realpathSync(folder); } catch { return `${folder} does not exist`; }
  return checkFolder(real, fs.realpathSync(home));
}

/** Pure: what really syncs for a folder. Its scope when one is configured, otherwise the folder itself. */
export function syncRoots(folder: string, scopes: Record<string, string[]> = CONFIG.syncScopes): string[] {
  const scoped = scopes[folder.replace(/\/$/, "")];
  return scoped?.length ? scoped : [folder];
}

/** Why a folder cannot be synced, or null. Runs before a local session is shut down. Each root is checked on its own, and a root directly above the payments app's run folder is refused outright. */
export function checkSyncRoots(folder: string, scopes: Record<string, string[]> = CONFIG.syncScopes, home = HOME): string | null {
  for (const root of syncRoots(folder, scopes)) {
    const refused = checkResolved(root, home);
    if (refused) return refused;
    if (insideWorkflowUi(root, workflowUiDirs())) return `${root} holds the workflow page's database; cloud agents never touch it`;
    if (["payments-app", "payments-app-qa"].some((b) => fs.existsSync(path.join(root, b, "run")))) {
      return `${root} contains the payments app's run folder, so it cannot be mirrored whole. Add a syncScopes entry naming only the folders the session needs.`;
    }
  }
  return null;
}

const sessionName = (kind: string, p: string) => `cgcp-${kind}-${crypto.createHash("sha256").update(p).digest("hex").slice(0, 12)}`;
const remoteUrl = (p: string) => `${SSH_HOST}:${CONFIG.disk.mountDir}${p}`;

const mutagen = (args: string[], timeout = 300_000) => {
  writeSshConfig();
  return execFileP(MUTAGEN, args, { timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, MUTAGEN_SSH_PATH: SSH_BIN_DIR } });
};

async function exists(name: string) {
  try { await mutagen(["sync", "list", name]); return true; } catch { return false; }
}

const creating = new Map<string, Promise<void>>();

/** Local-side rescan period. On Linux mutagen re-walks every synced tree each polling
 * interval (default 10 s; ~66k files across the roots here), with inotify on recently changed folders for fast pickup in between. 60 s
 * cuts the walks six-fold; a change in a folder inotify is not watching reaches the VM within a minute. Applies to sessions created from now on. */
export const WATCH_POLLING_ALPHA_S = 60;
export const WATCH_ARGS = [`--watch-polling-interval-alpha=${WATCH_POLLING_ALPHA_S}`];

/** Pure: was this session created before WATCH_ARGS (mutagen omits the field when it is the 10 s default)? Mutagen cannot change a
 * session's settings, so such a session is recreated (terminate deletes no file; the new session reconciles both sides, and safe mode
 * leaves any real difference as a conflict instead of overwriting). */
export function needsWatchUpgrade(session: any): boolean {
  return Number(session?.alpha?.watch?.pollingInterval ?? 0) !== WATCH_POLLING_ALPHA_S;
}

async function sessionJson(name: string): Promise<any | null> {
  try {
    const { stdout } = await mutagen(["sync", "list", name, "--template={{ json . }}"], 30_000);
    const d = JSON.parse(stdout || "null");
    return Array.isArray(d) ? d[0] ?? null : d;
  } catch { return null; }
}

/** Two moves can need the same root at once: the second waits for the first instead of creating a duplicate. */
function ensure(name: string, mode: string, local: string, ignores: string[]): Promise<void> {
  const running = creating.get(name);
  if (running) return running;
  const job = (async () => {
    await tunnelReady();
    const current = await sessionJson(name);
    if (current && !needsWatchUpgrade(current)) { await mutagen(["sync", "resume", name]).catch(() => {}); return; }
    if (current) await mutagen(["sync", "terminate", name]);
    await mutagen(["sync", "create", `--name=${name}`, `--label=cgcp=1`, `--mode=${mode}`, ...WATCH_ARGS, ...ignores, local, remoteUrl(local)], 1_800_000);
  })().finally(() => creating.delete(name));
  creating.set(name, job);
  return job;
}

/** Runs fn over items with at most `size` running at once. */
export async function inPool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const worker = async () => { while (queue.length) await fn(queue.shift() as T); };
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, worker));
}

const SYNC_START_CONCURRENCY = 6;

/** Live, two-way, conflicts kept for the human. */
export async function syncProject(folder: string) {
  const refused = checkSyncRoots(folder);
  if (refused) throw new Error(refused);
  const roots = syncRoots(folder);
  // Mutagen cannot create a root whose parent is missing, and reports that only as a per-path problem.
  const dirs = [...new Set([folder, ...roots.map((r) => path.dirname(r))])].map((d) => `'${(CONFIG.disk.mountDir + d).replace(/'/g, "'\\''")}'`);
  await ssh(`mkdir -p ${dirs.join(" ")}`, 60_000);
  await inPool(roots, SYNC_START_CONCURRENCY, async (root) => {
    await dropQrCopies(root);
    await dropWorkflowUiCopies(root);
    const keys = findServiceAccountFiles(root);
    await ensure(sessionName("project", root), "two-way-safe", root, [...ignoreArgs(root), ...keys.flatMap((f) => ["--ignore", f])]);
    knownKeys.set(root, keys);
  });
  const memory = path.join(HOME, ".claude", "projects", projectSlug(folder), "memory");
  if (fs.existsSync(memory)) await ensure(sessionName("memory", memory), "two-way-safe", memory, ignoreArgs(memory));
}

/** Same order as the workflow ban below: stop the session first, so deleting on the VM cannot travel back here; the caller recreates the session with the ignores. */
async function dropQrCopies(root: string) {
  if (!obsConfig().mirror_ban) return;
  const name = sessionName("project", root);
  if (await exists(name)) {
    const { stdout } = await mutagen(["sync", "list", "--long", name]);
    if (stdout.includes(QR_IGNORES[0]!)) return;
    await mutagen(["sync", "terminate", name]);
  }
  const q = `'${(CONFIG.disk.mountDir + root).replace(/'/g, "'\\''")}'`;
  await ssh(`[ -d ${q} ] && find ${q} -maxdepth 8 -type d -path '*/exact-read-v2/originals' -prune -exec rm -rf -- {} + ; [ -d ${q} ] && find ${q} -maxdepth 8 -type f -path '*/quick-read-scripts/*.sqlite*' -delete ; true`, 120_000);
}

/** A session made before the workflow ban still mirrors the page's database. Stop it first (so a deletion on the VM can never
 * travel back to this computer), then delete the copies on the VM; the caller recreates the session with the ban. */
async function dropWorkflowUiCopies(root: string) {
  const name = sessionName("project", root);
  if (await exists(name)) {
    const { stdout } = await mutagen(["sync", "list", "--long", name]);
    if (stdout.includes(WORKFLOW_UI_MARK)) return; // already banned: ignored paths never sync, nothing to clean
    await mutagen(["sync", "terminate", name]); // throws on failure, so no VM deletion runs against a live two-way session
  }
  const q = (p: string) => `'${(CONFIG.disk.mountDir + p).replace(/'/g, "'\\''")}'`;
  const dirs = workflowUiDirs().filter((d) => d.startsWith(`${root}/`));
  await ssh(`[ -d ${q(root)} ] && find ${q(root)} -maxdepth 8 -type d -name workflow-ui -prune -exec rm -rf -- {} + ; ${dirs.length ? `rm -rf -- ${dirs.map(q).join(" ")}` : "true"}`, 120_000);
}

const knownKeys = new Map<string, string[]>();

/** Pure: key files not yet excluded from a folder's sync. */
export const newKeyFiles = (known: string[], current: string[]) => current.filter((k) => !known.includes(k));

/** A key file can appear after sync began, and Mutagen cannot ignore by content. So: stop that sync, delete the copies on the VM, restart with the file excluded. */
export async function rescanProject(folder: string): Promise<string[]> {
  const all: string[] = [];
  for (const root of syncRoots(folder)) {
    const keys = findServiceAccountFiles(root);
    const added = newKeyFiles(knownKeys.get(root) ?? [], keys);
    if (!added.length) continue;
    await mutagen(["sync", "terminate", sessionName("project", root)]).catch(() => {});
    const quoted = added.map((k) => `'${(CONFIG.disk.mountDir + root + k).replace(/'/g, "'\\''")}'`).join(" ");
    await ssh(`rm -f -- ${quoted}`, 60_000);
    await ensure(sessionName("project", root), "two-way-safe", root, [...ignoreArgs(root), ...keys.flatMap((f) => ["--ignore", f])]);
    knownKeys.set(root, keys);
    all.push(...added);
  }
  return all;
}

/** Live, one way: the cloud session reads the same skills and agents as a local one. */
export async function syncHomeConfig() {
  const home = path.join(HOME, ".claude");
  for (const sub of ["skills", "agents", "commands"]) {
    const p = path.join(home, sub);
    if (fs.existsSync(p)) await ensure(sessionName("home", p), "one-way-replica", p, SECRET_IGNORES.flatMap((i) => ["--ignore", i]));
  }
  const md = path.join(home, "CLAUDE.md");
  if (fs.existsSync(md)) await rsync([md, `${SSH_HOST}:${CONFIG.disk.mountDir}${home}/`]);
  await syncGateHook(home);
  await syncGitIdentity();
}

/** The research gate. Mirrors the hook script and a settings file
 * that holds only the gate's hook entries, so no local-only hook (a path that does not exist on the VM) reaches the cloud. Runs on every start. */
export async function syncGateHook(home: string) {
  const hook = path.join(home, "hooks", "ask-result-gate.py");
  const localSettings = path.join(home, "settings.json");
  if (!fs.existsSync(hook) || !fs.existsSync(localSettings)) return;
  const remoteHome = `${CONFIG.disk.mountDir}${home}`;
  const settings = JSON.parse(fs.readFileSync(localSettings, "utf8"));
  // The folder ban is mirrored with the gate. Its hook is standalone (node builtins only), so the VM gets a copy at a stable path.
  const banSource = path.join(HOME, ".claude", "mcp-servers", "visualize-work-flow", "hooks", "folder-ban.mjs");
  const banRemoteCommand = `node ${home}/hooks/folder-ban.mjs`;
  const mirrored = ["ask-result-gate.py", "folder-ban.mjs"];
  const pick = (groups: any[] = []) => groups
    .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => mirrored.some((m) => String(h.command ?? "").includes(m))).map((h: any) => (String(h.command ?? "").includes("folder-ban.mjs") ? { ...h, command: banRemoteCommand } : h)) }))
    .filter((g) => g.hooks.length > 0);
  const gateOnly = { hooks: { PreToolUse: pick(settings.hooks?.PreToolUse), PostToolUse: pick(settings.hooks?.PostToolUse) } };
  const tmp = path.join(RUN_DIR, "settings-gate-for-vm.json");
  fs.writeFileSync(tmp, JSON.stringify(gateOnly, null, 2));
  try {
    await ssh(`mkdir -p ${remoteHome}/hooks`, 60_000);
    await rsync([hook, `${SSH_HOST}:${remoteHome}/hooks/`]);
    if (fs.existsSync(banSource)) await rsync([banSource, `${SSH_HOST}:${remoteHome}/hooks/folder-ban.mjs`]);
    await rsync([tmp, `${SSH_HOST}:${remoteHome}/settings.json`]);
  } finally { fs.rmSync(tmp, { force: true }); }
}

/** Stops the sync of a folder's roots, except roots another watched folder still uses. */
/** Commits on the VM need the same author as commits here. */
/** The folder the containers' git should take hooks from (the git gate, ), or null: set by the daemon's gate once the human has switched it on and the first push has worked. */
let gateHooks: () => string | null = () => null;
export function setGateHooks(f: () => string | null) { gateHooks = f; }

export async function syncGitIdentity() {
  const get = (k: string) => execFileP("git", ["config", "--global", k]).then((r) => r.stdout.trim());
  const hooksDir = gateHooks();
  const text = gitConfigText(await get("user.name"), await get("user.email"), hooksDir ? { hooksDir } : undefined);
  const tmp = path.join(RUN_DIR, ".gitconfig-for-vm");
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  try { await rsync([tmp, `${SSH_HOST}:${CONFIG.disk.mountDir}${HOME}/.gitconfig`]); }
  finally { fs.rmSync(tmp, { force: true }); }
}

export async function stopProject(folder: string, stillWatched: string[] = []) {
  const kept = new Set(stillWatched.flatMap((f) => syncRoots(f)));
  for (const root of syncRoots(folder)) {
    if (!kept.has(root)) await mutagen(["sync", "terminate", sessionName("project", root)]).catch(() => {});
  }
}

/** Pure: the ~/.gitconfig a cloud session gets. Identity only: credential helpers stay on this computer, and automatic gc is off because .git is synced both ways. */
export function gitConfigText(name: string, email: string, gate?: { hooksDir: string }): string {
  for (const v of [name, email]) if (!v || /[\n\r"\\]/.test(v)) throw new Error("the local git identity cannot be copied as it is");
  if (gate && (!gate.hooksDir || /[\n\r"\\]/.test(gate.hooksDir))) throw new Error("the git gate's hooks folder cannot be written into a git config as it is");
  return `[user]\n\tname = "${name}"\n\temail = "${email}"\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n${gate ? `[core]\n\thooksPath = "${gate.hooksDir}"\n` : ""}`;
}

export interface SyncSummary { state: "ok" | "conflicts" | "down" | "off"; conflicts: number; detail?: string; items?: SyncConflict[]; folders?: SyncFolder[] }

const MAX_CONFLICT_ITEMS = 20;

const short = (digest: unknown) => (typeof digest === "string" && digest ? digest.slice(0, 7) : "?");
const kindWord = (kind: unknown) => (kind === "directory" ? "folder" : kind === "symlink" ? "link" : "file");

/** Pure: one Mutagen change ({path, old, new}; no `old` is a creation, no `new` a deletion) as a plain sentence. */
export function describeChange(change: any): string {
  const { old: before, new: after } = change ?? {};
  if (!before && !after) return "changed it";
  if (!before) return `created the ${kindWord(after.kind)}${after.digest ? ` (content ${short(after.digest)})` : ""}`;
  if (!after) return `deleted the ${kindWord(before.kind)}`;
  if (before.kind !== after.kind) return `replaced the ${kindWord(before.kind)} with a ${kindWord(after.kind)}`;
  if (after.kind === "directory") return "changed something inside the folder";
  return `edited the ${kindWord(after.kind)} (content changed: ${short(before.digest)} → ${short(after.digest)})`;
}

/** Pure: what one side did to a conflicting path, from Mutagen's change list. */
export function describeChanges(changes: any): string {
  if (!Array.isArray(changes) || changes.length === 0) return "made no change of its own";
  if (changes.length > 1) return `made ${changes.length} changes inside it`;
  return describeChange(changes[0]);
}

/** Pure: the conflicts Mutagen lists, one entry per path with what each side did. Capped; the count in the summary stays the full total. */
export function conflictItems(list: any[]): SyncConflict[] {
  return list.flatMap((s) => (s.conflicts ?? []).map((c: any) => ({
    session: String(s.name ?? "sync"),
    path: String(c.root ?? ""),
    local: describeChanges(c.alphaChanges),
    cloud: describeChanges(c.betaChanges),
  }))).slice(0, MAX_CONFLICT_ITEMS);
}

/** Pure: the folder pairs, so a reader sees which two folders are being compared. */
export function syncFolders(list: any[]): SyncFolder[] {
  return list.map((s) => ({ session: String(s.name ?? "sync"), local: String(s.alpha?.path ?? "?"), cloud: String(s.beta?.path ?? "?") }));
}

/** Pure: the health line from Mutagen's JSON list. */
export function summarize(list: any[]): SyncSummary {
  if (!Array.isArray(list) || list.length === 0) return { state: "off", conflicts: 0 };
  const conflicts = list.reduce((n, s) => n + (s.conflicts?.length ?? 0), 0);
  // A path that cannot be applied leaves the session "Watching" with no lastError, so these have to be read separately.
  const problems = list.flatMap((s) => ["alpha", "beta"].flatMap((e) => [...(s[e]?.transitionProblems ?? []), ...(s[e]?.scanProblems ?? [])].map((p: any) => `${s.name}: ${p.error}`)));
  if (problems.length && !conflicts) return { state: "down", conflicts: 0, detail: `${problems.length} path problem(s). ${problems[0]}`.slice(0, 300) };
  const bad = list.filter((s) => s.lastError || s.paused);
  if (conflicts) {
    const items = conflictItems(list);
    const detail = items.slice(0, 5).map((i) => `${i.path}: this computer ${i.local}; cloud ${i.cloud}`).join(" | ");
    return { state: "conflicts", conflicts, detail, items, folders: syncFolders(list) };
  }
  if (bad.length) return { state: "down", conflicts: 0, detail: String(bad[0].lastError ?? "paused").slice(0, 200) };
  return { state: "ok", conflicts: 0, folders: syncFolders(list) };
}

export async function syncStatus(): Promise<SyncSummary> {
  if (!fs.existsSync(MUTAGEN)) return { state: "off", conflicts: 0, detail: "mutagen is not installed" };
  try {
    const { stdout } = await mutagen(["sync", "list", "--label-selector=cgcp=1", "--template={{ json . }}"], 30_000);
    return summarize(JSON.parse(stdout || "[]"));
  } catch (e) {
    return { state: "down", conflicts: 0, detail: String((e as Error).message).slice(0, 200) };
  }
}

const sessionPaths = (folder: string, id: string) => {
  const dir = path.join(HOME, ".claude", "projects", projectSlug(folder));
  return { dir, jsonl: path.join(dir, `${id}.jsonl`), sub: path.join(dir, id), tasks: path.join(os.tmpdir(), `claude-${process.getuid?.() ?? 1000}`, projectSlug(folder), id, "tasks") };
};

/** Once, on Move: the session's state goes to the VM's identical path. */
export async function seedSession(folder: string, id: string) {
  const { dir, jsonl, sub } = sessionPaths(folder, id);
  const remoteDir = `${CONFIG.disk.mountDir}${dir}/`;
  await rsync(["--rsync-path", `mkdir -p ${remoteDir} && rsync`, jsonl, `${SSH_HOST}:${remoteDir}`]);
  if (fs.existsSync(sub)) await rsync([`${sub}`, `${SSH_HOST}:${remoteDir}`]);
}

/** On request only: the cloud's copy of the session comes back, written to a temp name and renamed so a reader never sees half a file. */
export async function pullSession(folder: string, id: string): Promise<number> {
  const { dir, jsonl, sub, tasks } = sessionPaths(folder, id);
  const root = CONFIG.disk.mountDir;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${jsonl}.cgcp-tmp`;
  await rsync([`${SSH_HOST}:${root}${jsonl}`, tmp]);
  fs.renameSync(tmp, jsonl);
  let files = 1;
  const pull = async (from: string, to: string) => {
    fs.mkdirSync(to, { recursive: true });
    try {
      const { stdout } = await rsync(["--stats", `${SSH_HOST}:${from}/`, `${to}/`]);
      files += Number(stdout.match(/Number of regular files transferred:\s*([\d,]+)/)?.[1]?.replace(/,/g, "") ?? 0);
    } catch { /* no such folder on the VM */ }
  };
  await pull(`${root}${sub}`, sub);
  await pull(`${root}/tmp-claude${tasks.replace(os.tmpdir(), "")}`, tasks);
  return files;
}

// ---- Retry cap: "Do not let them keep trying indefinitely. Only retry three times and idle temporarily until a
// request wakes them again." Mutagen reconnects a session forever; every attempt opens an IAP tunnel through gcloud, which pinned the
// local CPU while the VM was stopped. The guard counts consecutive checks on which an unpaused session is failing to connect; at the
// third it pauses every cgcp session and idles. A request that needs the VM (start_vm, a sync or move) wakes it.
export const SYNC_MAX_FAILED_CHECKS = 3;
/** After a VM start's resume, failing checks are not counted for this long: ~35 sessions need minutes to finish their first connect and scan. */
export const SYNC_WAKE_GRACE_MS = 5 * 60_000;

/** Pure: the unpaused sessions that are failing to connect (a lastError, or still connecting). */
export function failingSessions(list: any[]): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((s) => !s.paused && (s.lastError || /^connecting/.test(String(s.status ?? "")))).map((s) => String(s.name));
}

/** Pure: must the sessions be paused because the VM is down? Yes when the VM is known stopped or absent and any cgcp session is not paused.
 * Mutagen reconnects an unpaused session forever, so without this a VM that stopped on its own (or a computer restart with sessions left
 * unpaused) retried every session indefinitely. The VM start resumes them. */
export function shouldPauseForStoppedVm(vmState: string, list: any[]): boolean {
  return (vmState === "stopped" || vmState === "absent") && Array.isArray(list) && list.some((s) => s && s.paused !== true);
}

/** Pure: does a wake have to resume mutagen? Yes when this daemon's guard paused sync, or when mutagen reports any cgcp session paused (a daemon restart loses the in-memory guard, so the paused state on disk is the truth). */
export function needsResume(guardIdle: boolean, list: any[]): boolean {
  return guardIdle || (Array.isArray(list) && list.some((s) => s && s.paused === true));
}

/** Pure state machine: observe() returns "pause" exactly once, on the third consecutive failing check; wake() starts over. */
export class SyncGuard {
  failed = 0;
  idle = false;
  /** Until this instant (ms) failing checks do not count: sessions just resumed after a VM start are still connecting (LCR case 4, 2026-11-14:
   * a start_vm wake at 09:53:03 was paused again at 09:53:51 because three 20 s checks saw the ~35 sessions "connecting"). */
  graceUntil = 0;
  constructor(readonly max = SYNC_MAX_FAILED_CHECKS) {}
  observe(list: any[], now = Date.now()): "pause" | "none" {
    if (this.idle) return "none";
    if (now < this.graceUntil) { this.failed = 0; return "none"; }
    if (failingSessions(list).length === 0) { this.failed = 0; return "none"; }
    this.failed += 1;
    if (this.failed < this.max) return "none";
    this.idle = true;
    return "pause";
  }
  /** Starts over; with graceMs > 0 the checks of the next graceMs do not count (a resume after a VM start needs time to connect). */
  wake(now = Date.now(), graceMs = 0): void { this.idle = false; this.failed = 0; this.graceUntil = graceMs > 0 ? now + graceMs : 0; }
  /** Starts the count over without changing idle (used while the VM is down: its checks are not failures). */
  reset(): void { this.failed = 0; }
}

export async function listSyncSessions(): Promise<any[]> {
  if (!fs.existsSync(MUTAGEN)) return [];
  const { stdout } = await mutagen(["sync", "list", "--label-selector=cgcp=1", "--template={{ json . }}"], 30_000);
  return JSON.parse(stdout || "[]");
}
/** How long start_vm waits for the file sync to be set up before it fails loudly. */
export const SYNC_READY_TIMEOUT_MS = 8 * 60_000;

export interface SyncReadiness { ready: boolean; total: number; waiting: string[]; halted: string[]; stale: string[]; conflicts: number }

/** Pure: is the file sync set up? Every cgcp session is connected on both sides, not paused, has no error, and has finished at least
 * one sync cycle. Conflicts do not block (they are reported). A session halted because its LOCAL root no longer exists is stale (its
 * folder was deleted here, e.g. a removed test session's memory folder) and listed apart, so the caller can terminate it; a session
 * halted while its local root exists needs a person and keeps `ready` false. */
export function syncReadiness(list: any[], localExists: (p: string) => boolean = (p) => fs.existsSync(p)): SyncReadiness {
  const out: SyncReadiness = { ready: false, total: 0, waiting: [], halted: [], stale: [], conflicts: 0 };
  if (!Array.isArray(list)) return out;
  for (const s of list) {
    if (!s) continue;
    out.total += 1;
    out.conflicts += Array.isArray(s.conflicts) ? s.conflicts.length : 0;
    const name = String(s.name);
    const root = s.alpha?.path ?? s.alpha?.url?.path;
    if (/^halted/.test(String(s.status ?? ""))) { (typeof root === "string" && !localExists(root) ? out.stale : out.halted).push(name); continue; }
    const fine = !s.paused && !s.lastError && s.alpha?.connected === true && s.beta?.connected === true && Number(s.successfulCycles ?? 0) >= 1;
    if (!fine) out.waiting.push(name);
  }
  out.ready = out.waiting.length === 0 && out.halted.length === 0;
  return out;
}

/** Pure: the sync summary that start_vm returns. It is derived from the same readiness result the wait used, so the returned state cannot disagree with the wait (LCR 2026-11-14: start_vm returned sync "down" after the sessions had reconnected). */
export function summaryFromReadiness(r: SyncReadiness): SyncSummary {
  if (!r.ready) {
    const waiting = r.waiting.length ? `${r.waiting.length} of ${r.total} sessions still connecting or erroring` : "";
    const halted = r.halted.length ? `${r.halted.length} halted` : "";
    return { state: "down", conflicts: r.conflicts, detail: [waiting, halted].filter(Boolean).join("; ") || "not ready" };
  }
  return { state: r.conflicts > 0 ? "conflicts" : "ok", conflicts: r.conflicts, detail: "" };
}

/** Ends the named sync sessions (mutagen terminate stops syncing; it deletes no file on either side). */
export async function terminateSyncSessions(names: string[]): Promise<void> { if (names.length && fs.existsSync(MUTAGEN)) await mutagen(["sync", "terminate", ...names], 120_000); }

/** The local mutagen daemon, started if it is not running (idempotent: `daemon start` returns at once when one already runs). */
export async function ensureMutagenDaemon(): Promise<void> { if (fs.existsSync(MUTAGEN)) await mutagen(["daemon", "start"], 60_000); }
export async function pauseAllSync(): Promise<void> { if (fs.existsSync(MUTAGEN)) await mutagen(["sync", "pause", "--label-selector=cgcp=1"], 120_000); }
export async function resumeAllSync(): Promise<void> { if (fs.existsSync(MUTAGEN)) await mutagen(["sync", "resume", "--label-selector=cgcp=1"], 120_000); }
