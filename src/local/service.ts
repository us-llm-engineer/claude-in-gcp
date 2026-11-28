import { execFile } from "node:child_process";
// The daemon's logic, shared by the REST API and the MCP tools. It keeps working with the VM off: the VM is connected to whenever it is alive.
import { queryLog, type LogQuery } from "../shared/debuglog.js";
import { debug } from "./debug.js";
import fs from "node:fs";
import path from "node:path";
import { CONFIG, HOME, ROOT, RUN_DIR, controlToken } from "./config.js";
import { AccountPool } from "./perch-accounts.js";
import { McpGateway, type BuiltinTool } from "./gateway.js";
import { agentsList, localProcesses, originOf, peerEnvelope, shutdownLocal } from "./peers.js";
import { authorityBetween, commDecide, tagged } from "./comm.js";
import { jailEnabled } from "../cloud/jail.js";
import { grantSources } from "./jailbroker.js";
import { ALERT_CHANNEL, blurWorkHash, canonicalAgent, effectiveClosed, obsConfig, obsPost, obsDelegation, obsProjects, obsSubscribe, obsUndecided, obsUnread, hasText, visibleText, privateBlock, resolveRefs, pickQr, workHash } from "./observe.js";
import { defaultChannelEnv, pushToSession } from "./devchannel.js";
import { IapTunnel, Link, RetryGate, hotDeploy, provision, rsync, writeImageStamp, setVmIp, ssh, SSH_HOST, waitForSsh, writeSshConfig } from "./remote.js";
import { GitGateSync, SshGateTransport } from "./gitgate.js";
import { WatchRegistry } from "./registry.js";
import { callScience, type ScienceTarget } from "./science.js";
import { projectSlug, readTitle, requireAbsoluteFolder, searchSessions } from "./sessions.js";
import { findInLocalTranscript, readLocalTranscript } from "./local-transcript.js";
import { summaryFromReadiness, checkSyncRoots, ensureMutagenDaemon, SYNC_WAKE_GRACE_MS, SYNC_READY_TIMEOUT_MS, syncReadiness, terminateSyncSessions, type SyncReadiness, listSyncSessions, needsResume, pauseAllSync, pullSession, rescanProject, resumeAllSync, seedSession, stopProject, SyncGuard, setGateHooks, shouldPauseForStoppedVm, syncGitIdentity, syncHomeConfig, syncProject, syncStatus, type SyncSummary } from "./sync.js";
import { makeVm } from "./vm.js";
import { unreadForSession } from "./readgate.js";
import { compactOverThreshold, waitForCompact, type ContextUsage } from "./compact.js";
import { RelayQueue, type QueuedMessage, type RelayOutcome } from "./relayqueue.js";
import { TranscriptCache } from "./transcripts.js";
import { extractTouches, type Touches } from "./touches.js";
import { PerchHost, PerchRefused } from "./perch.js";
import { perchDir, perchItems, perchMcpNames, perchOutput, stopPerchTask, threadContext } from "./perch-state.js";
import { SHUTDOWN_WARNING, runtimeOf, type AgentInfo, type DaemonStatus, type ModelChoice, type SearchResult, type SendMessageResult, type ServerEvent, type TranscriptPage, type WatchedSession } from "../shared/protocol.js";

/**
 * What a cloud session summary changes in the local registry. The alert is always copied, also when it is absent: agentd
 * drops a cleared alert from its JSON, and a patch without the key would keep the stale one (seen live 2026-11-09:
 * a usage limit stayed on the UI after the session answered again).
 */
export function sessionPatch(s: { state: WatchedSession["state"]; model: ModelChoice; error?: string; alert?: WatchedSession["alert"]; lastActivity: string | null; readGate?: boolean }): Partial<WatchedSession> {
  return { state: s.state, model: s.model, error: s.error, alert: s.alert ?? undefined, lastActivity: s.lastActivity, readGate: s.readGate === true };
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

const PROJECTS = path.join(HOME, ".claude", "projects");
const isoNow = () => new Date().toISOString();
/** How long a running background job excuses an idle coder from the idle alert. */
const BG_EXEMPT_MAX_MS = 30 * 60_000;

/** Pure: one late health answer is a busy uplink, not a lost VM (found live while transcripts uploaded). Only three misses in a row mean down. */
export function linkAfterProbe(before: "up" | "down", ok: boolean, misses: number): "up" | "down" {
  if (ok) return "up";
  return before === "up" && misses < 3 ? "up" : "down";
}

export class Service {
  readonly token = controlToken();
  /** The git gate inside the cloud containers: off until a human switches it on over REST; pushes the cloud rule file and the hook bundle to the VM on the 20 s sweep. */
  readonly gate: GitGateSync = new GitGateSync({
    workflowDir: path.join(HOME, ".claude", "mcp-servers", "visualize-work-flow"), stateFile: path.join(RUN_DIR, "git-gate.json"), containerDir: path.posix.join(HOME, ".cgcp", "git-gate"),
    transport: new SshGateTransport({ ssh: (c) => ssh(c, 60_000), rsync, host: SSH_HOST, mountDir: CONFIG.disk.mountDir, dir: path.posix.join(HOME, ".cgcp", "git-gate") }),
    linkUp: () => this.status_.link === "up", applyGitConfig: () => syncGitIdentity(), log: (e, d) => debug.write(e, d),
  });

  private transcripts = new TranscriptCache((id, q) => {
    const params = new URLSearchParams(Object.entries(q).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])));
    return this.agentd(`/sessions/${id}/transcript?${params}`) as Promise<TranscriptPage>;
  }, path.join(RUN_DIR, "transcripts"), () => this.status_.link === "up");

  private relayQueue = new RelayQueue(path.join(RUN_DIR, "relay-queue.json"), (m) => this.resend(m), (m) => this.onQueuedDelivered(m), (m, reason) => {
    debug.write("relay_queue_failed", { session: m.fromId.slice(0, 8), to: m.to, trace: m.trace, attempts: m.attempts, error: reason });
    if (this.registry.get(m.fromId)) this.deliverToCloud(m.fromId, `Your queued message to ${m.to} was not delivered: ${reason}. It began: ${m.message.slice(0, 200)}`);
  });
  readonly registry = new WatchRegistry(path.join(RUN_DIR, "watched.json"));
  /** Perch sessions run on this computer with Perch's own binary: they never touch agentd, the VM, the file sync or the peer shadows. */
  private perch = new PerchHost({
    dir: path.join(RUN_DIR, "perch"),
    home: HOME,
    // Failover between Perch accounts: the group file lists them in order; it never leaves this computer.
    accounts: new AccountPool({ groupFile: process.env.PERCH_ACCOUNT_GROUP?.trim() || path.join(ROOT, "group_1.accounts.json"), stateFile: path.join(RUN_DIR, "perch-accounts.json"), home: HOME }),
    store: { get: (id) => this.registry.get(id), patch: (id, p) => { if (this.registry.get(id)) this.registry.patch(id, p); } },
    hooks: { onEvents: (id, events) => this.emit({ type: "transcript", sessionId: id, events, epoch: "perch" }), onSession: () => this.emitSessions(), onTurnDone: (id, r) => void this.replyToPeer(id, r.replyTo, r.error ? `${r.text ? r.text + "\n\n" : ""}[Perch turn failed: ${r.error}]` : r.text || "[Perch answered with no text]") },
  });
  private isPerch(s: WatchedSession) { return runtimeOf(s.model) === "perch"; }
  /** The rows the VM hosts: every watched session that is not a Perch one. */
  private claudeRows() { return this.registry.list().filter((s) => !this.isPerch(s)); }
  /** A Perch call keeps its refusals as 400s, never as a 500. */
  private perchCall<T>(fn: () => T): T {
    try { return fn(); } catch (e) { if (e instanceof PerchRefused) throw new ApiError(400, e.message); throw e; }
  }
  readonly vm = makeVm();
  private pending: { sessionId: string; text: string }[] = [];
  private status_: DaemonStatus = { vm: { state: "unknown", name: CONFIG.vmName, compute: null, zone: CONFIG.zone }, link: "down", sync: { state: "off", conflicts: 0 } };
  private listeners = new Set<(e: ServerEvent) => void>();
  private link = new Link(async () => this.status_.vm.state === "running");
  private tunnel = new IapTunnel(async () => this.status_.vm.state === "running");
  private claudeBin = fs.realpathSync(path.join(HOME, ".local/bin/claude"));
  private events: AbortController | null = null;
  private provisioned = false;
  private readonly moving = new Set<string>();

  private gateway = new McpGateway({ port: CONFIG.gatewayPort, token: this.token, blocked: CONFIG.blockedServers, builtin: this.peerTools(), unread: (session) => unreadForSession(session) });

  subscribe(fn: (e: ServerEvent) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: ServerEvent) { for (const l of this.listeners) l(e); }
  private emitSessions() { this.emit({ type: "sessions", sessions: this.registry.list() }); }

  async start() {
    await this.gateway.start();
    for (const s of this.registry.list()) {
      if (this.isPerch(s)) {
        // A turn that was running when the daemon stopped is gone with its process.
        if (s.state === "running" || s.state === "starting") this.registry.patch(s.sessionId, { state: "idle", error: "The daemon restarted during a turn; send the prompt again." });
      }
    }
    this.tunnel.start();
    this.link.start();
    void this.pollLoop();
    setInterval(() => void this.relayQueue.drain(), 30_000).unref();
    setInterval(() => void this.guardSync(), 20_000).unref();
    setInterval(() => void this.observeSweep(), 20_000).unref();
    setGateHooks(() => this.gate.hooksPath());
    setInterval(() => void this.gateTick(), 20_000).unref();
    // No alert clock: alerts are delivered when woken by a Send (the wake file, a reply closing an attempt, a channel receiver registering) and once at start-up.
    this.watchChannelReceivers();
    setInterval(() => this.pushPerchBackground(), 2_000).unref();
    // A daemon restart (start-workflow --gcp) with the VM already up runs the same local set-up as start_vm, so a restart never
    // leaves the file sync paused (LCR case 4, "integrate local set-up inside start_vm as well").
    void (async () => {
      try {
        const v = await this.vm.describe();
        if (v.state !== "running") return;
        setVmIp(v.ip);
        await this.ensureProvisioned();
        await this.localSetup("daemon_start");
        await this.waitSyncReady();   // logs readiness and ends stale sessions; a daemon restart does not fail on it
      } catch (e) { debug.write("local_setup_error", { reason: "daemon_start", step: "boot", error: String((e as Error)?.message ?? e).slice(0, 200) }); }
    })();
  }

  /** The local half of every VM start:
   * the mutagen daemon up, every cgcp sync session resumed (whatever paused it: the guard, a stopped VM, a daemon restart),
   * the home config and every hosted folder's sync created or resumed, and the shares service started. Each step is idempotent,
   * logged, and never throws, so one failing step cannot stop the others. Returns the sync summary it ends with. */
  /** Waits until every sync session is set up (syncReadiness). Stale sessions (halted, local root gone) are terminated once; a paused
   * session is resumed once more. Returns the last readiness; never throws. */
  async waitSyncReady(timeoutMs = SYNC_READY_TIMEOUT_MS, pollMs = 5_000): Promise<SyncReadiness> {
    const until = Date.now() + timeoutMs;
    let resumed = false, pruned = false;
    for (;;) {
      const list = await listSyncSessions().catch(() => [] as any[]);
      const r = syncReadiness(list);
      if (r.stale.length && !pruned) {
        pruned = true;
        await terminateSyncSessions(r.stale).then(() => debug.write("sync_stale_terminated", { sessions: r.stale }), (e) => debug.write("local_setup_error", { reason: "sync_ready", step: "terminate_stale", error: String((e as Error)?.message ?? e).slice(0, 200) }));
        continue;
      }
      if (!resumed && list.some((s: any) => s?.paused)) { resumed = true; await resumeAllSync().catch(() => {}); }
      if (r.ready || Date.now() >= until) {
        debug.write("sync_ready", { ready: r.ready, total: r.total, waiting: r.waiting.length, halted: r.halted, stale: r.stale, conflicts: r.conflicts });
        return r;
      }
      await new Promise((res) => setTimeout(res, pollMs));
    }
  }

  async localSetup(reason: string): Promise<SyncSummary | null> {
    const step = async (name: string, f: () => Promise<unknown>) => {
      try { await f(); } catch (e) { debug.write("local_setup_error", { reason, step: name, error: String((e as Error)?.message ?? e).slice(0, 200) }); }
    };
    await step("mutagen_daemon", () => ensureMutagenDaemon());
    this.syncGuard.wake(Date.now(), SYNC_WAKE_GRACE_MS);   // the resumed sessions get time to connect before the guard may pause them again
    await step("resume", () => resumeAllSync());
    await step("home_config", () => syncHomeConfig());
    await step("projects", () => this.restoreSyncs());
    await step("shares", () => new Promise<void>((done) => execFile("systemctl", ["--user", "reset-failed", "cloud-shares.service"], () => execFile("systemctl", ["--user", "start", "cloud-shares.service"], () => done()))));
    const s = await syncStatus().catch(() => null);
    debug.write("local_setup", { reason, sync: s?.state ?? "unknown", detail: s?.detail ?? null });
    return s;
  }

  /** Perch's background shells change on disk, not through a stream: every Perch session's list is read again and sent to the UI when it differs from the last one sent. */
  private lastBackground = new Map<string, string>();
  private pushPerchBackground() {
    const dir = perchDir(process.env, HOME);
    for (const s of this.registry.list()) {
      if (!this.isPerch(s)) continue;
      const items = perchItems(dir, s.thread);
      const key = JSON.stringify(items);
      if (this.lastBackground.get(s.sessionId) === key) continue;
      this.lastBackground.set(s.sessionId, key);
      this.emit({ type: "background", sessionId: s.sessionId, items });
    }
  }

  async stop() { this.tunnel.stop(); this.link.stop(); this.events?.abort(); await this.gateway.stop(); }

  status() { return this.status_; }

  private async agentd(p: string, init: RequestInit = {}) {
    const res = await fetch(`http://127.0.0.1:${CONFIG.agentdPort}${p}`, { ...init, headers: { "x-cgcp-token": this.token, "content-type": "application/json", ...(init.headers ?? {}) }, signal: init.signal ?? AbortSignal.timeout(120_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, String((body as any).error ?? `agentd answered ${res.status}`));
    return body as any;
  }

  private following = false;
  private readonly lastSeq = new Map<string, number>();

  private async pollLoop() {
    let tick = 0;
    let misses = 0;
    for (;;) {
      const before = this.status_.link;
      let sync: SyncSummary = this.status_.sync;
      // The VM is read with gcloud only while the retry gate allows it: three failed reads in a row pause the reads until Sync.
      if (tick % 3 === 0 && !this.vmGate.paused) {
        const v = await this.vm.describe().catch(() => ({ state: "unknown" as const, compute: null }));
        if (v.state === "unknown") { this.vmGate.failed("gcloud could not read the VM"); if (this.vmGate.paused) debug.write("vm_read_paused", { reason: this.vmGate.reason }); }
        else this.vmGate.succeeded();
        this.status_.vm = { ...this.status_.vm, state: v.state, compute: v.compute };
        setVmIp((v as any).ip);
        sync = await syncStatus();
      }
      this.status_.retry = this.retryStatus();
      const up = await fetch(`http://127.0.0.1:${CONFIG.agentdPort}/health`, { headers: { "x-cgcp-token": this.token }, signal: AbortSignal.timeout(4000) }).then((r) => r.ok).catch(() => false);
      misses = up ? 0 : misses + 1;
      this.status_ = { ...this.status_, link: linkAfterProbe(before, up, misses), sync };
      if (this.status_.link !== before) debug.write("link", { from: before, to: this.status_.link, misses });
      this.emit({ type: "status", status: this.status_ });
      if (up && tick % 6 === 0) {
        for (const folder of new Set(this.claudeRows().map((s) => s.folder))) {
          await rescanProject(folder).then((a) => { if (a.length) console.error(`[sync] kept ${a.length} key file(s) of ${folder} off the VM`); }).catch((e) => console.error(`[sync] key scan failed: ${e.message}`));
        }
      }
      if (up && before !== "up") void this.restoreSyncs();
      // A container restart ends the event stream while the link stays up, so the stream is watched on its own: without this the UI freezes.
      if (up && (before !== "up" || !this.following)) { if (before === "up") debug.write("events_reattached", {}); void this.followEvents(true); void this.flushPending(); void this.refreshFromCloud(); }
      tick++;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  /** State changes that happened while the link was down never reached us as events. */
  /** Every hosted folder's file sync, again after the link returns: creating what is missing and leaving the rest alone. */
  private async restoreSyncs() {
    for (const folder of new Set(this.claudeRows().map((s) => s.folder))) {
      await syncProject(folder).then(() => debug.write("sync_restored", { folder }), (e) => debug.write("sync_restore_failed", { folder, error: String(e?.message ?? e) }));
    }
  }

  private async refreshFromCloud() {
    const live = (await this.agentd("/sessions").catch(() => null)) as any[] | null;
    if (!live) return;
    // A daemon restart abandons any move in progress; without this its row would say "starting" for ever.
    for (const s of this.registry.list()) {
      if (s.state === "starting" && !this.moving.has(s.sessionId) && !live.some((l) => l.sessionId === s.sessionId)) {
        this.registry.patch(s.sessionId, { state: "error", error: "The move was interrupted. Add it to watch again." });
      }
    }
    for (const s of live) if (this.registry.get(s.sessionId)) this.registry.patch(s.sessionId, sessionPatch(s));
    this.emitSessions();
  }

  /** Every session's events past the last one seen: what happened while the stream was gone. */
  private async catchUp() {
    for (const s of this.claudeRows()) {
      const seen = this.lastSeq.get(s.sessionId);
      if (seen === undefined) continue; // no client has this session's events through us yet; the UI loads the page itself
      const page = await this.agentd(`/sessions/${s.sessionId}/transcript?since=${seen}`).catch(() => null) as { events?: any[] } | null;
      if (page?.events?.length) this.onCloudEvent({ type: "transcript", sessionId: s.sessionId, events: page.events });
    }
  }

  private async followEvents(catchUp = false) {
    this.events?.abort();
    const ac = new AbortController();
    this.events = ac;
    this.following = true;
    try {
      const res = await fetch(`http://127.0.0.1:${CONFIG.agentdPort}/events`, { headers: { "x-cgcp-token": this.token }, signal: ac.signal });
      const reader = res.body!.getReader();
      if (catchUp) void this.catchUp();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          if (frame.startsWith("data: ")) this.onCloudEvent(JSON.parse(frame.slice(6)));
        }
      }
    } catch { /* the link dropped; pollLoop reconnects */ } finally {
      if (this.events === ac) this.following = false; // an aborted older stream must not clear the flag of its replacement
    }
  }

  private onCloudEvent(e: any) {
    if (e.type === "transcript" || e.type === "background") {
      if (e.type === "transcript" && e.events.length) {
        this.lastSeq.set(e.sessionId, e.events.at(-1).seq);
        this.touch(e.sessionId, e.events.at(-1).ts);
      }
      if (e.type === "background") {
        const n = (e.items ?? []).filter((i: { status: string }) => i.status === "running").length;
        if (n > 0) this.bgRunning.set(e.sessionId, { n, since: this.bgRunning.get(e.sessionId)?.since ?? Date.now() }); else this.bgRunning.delete(e.sessionId);
      }
      this.emit(e);
      return;
    }
    if (e.type === "session") {
      const s = e.session;
      if (this.registry.get(s.sessionId)) {
        const before = this.registry.get(s.sessionId)!.state;
        this.registry.patch(s.sessionId, sessionPatch(s)); this.emitSessions();
        // Event-driven idle alert: the moment a working session goes idle it is checked, on this daemon's clock, not on the next 20 s tick.
        // A coder that ended its turn while its OWN background job (a shell, a build, a monitor) still runs is waiting, not idle: its next idle, after the job's wake-up, counts.
        const bg = this.bgRunning.get(s.sessionId), excused = !!bg && bg.n > 0 && Date.now() - bg.since < BG_EXEMPT_MAX_MS;   // capped at 30 minutes, like the hold (LCR review)
        // A coder that stopped on a usage limit is in "error" (or still "running") while it waits; its recovery to idle is still an idle event (LCR, 2026-11-14: a coder stopped at the limit never raised its idle alert).
        if (s.state === "idle" && before !== "idle" && !excused) { this.idleAt.set(s.sessionId, isoNow()); void this.observeSweep(); }
        else if (s.state === "idle" && before !== "idle") this.idleAt.delete(s.sessionId);
        else if (s.state !== "idle") this.idleAt.delete(s.sessionId);
      }
    }
  }

  /** When (this daemon's clock) each session last went from running to idle. A session that was already idle when the daemon started has no entry and raises no idle alert until it runs again. */
  private idleAt = new Map<string, string>();
  /** How many background jobs of each session are running right now (from the cloud agent's background events). */
  private bgRunning = new Map<string, { n: number; since: number }>();

  private touch(id: string, ts: string) { if (this.registry.get(id)) this.registry.patch(id, { lastActivity: ts }); }

  // VM
  private startChain: Promise<unknown> = Promise.resolve();

  /** One at a time: overlapping start requests would otherwise cancel each other's boot. */
  /** Retry cap on mutagen: three consecutive failing checks pause every cgcp session; the daemon then idles. */
  private readonly syncGuard = new SyncGuard();
  private async guardSync(): Promise<void> {
    if (this.syncGuard.idle) return;
    // A stopped VM is not a failure: its sessions cannot connect while it is down, so do not count those checks (human/LCR 2026-11-14).
    if (this.status_.vm.state !== "running") {
      this.syncGuard.reset();
      // ...but a stopped VM must not leave sessions retrying: each retry used to start a gcloud process. Pause them; the VM start resumes them.
      try {
        const list = await listSyncSessions();
        if (shouldPauseForStoppedVm(this.status_.vm.state, list)) {
          await pauseAllSync();
          debug.write("sync_paused_vm_down", { vm: this.status_.vm.state, unpaused: list.filter((s: any) => s && s.paused !== true).length });
        }
      } catch (e) { debug.write("sync_guard_error", { error: String((e as Error).message).slice(0, 200) }); }
      return;
    }
    try {
      if (this.syncGuard.observe(await listSyncSessions()) === "pause") {
        await pauseAllSync();
        debug.write("sync_idle", { after: this.syncGuard.max, reason: "sessions failed to connect on three consecutive checks; paused until a request wakes them" });
      }
    } catch (e) { debug.write("sync_guard_error", { error: String((e as Error).message).slice(0, 200) }); }
  }
  /** A request that needs the VM wakes the paused sessions and restarts the count. */
  async wakeSync(reason: string): Promise<void> {
    // Resume whenever mutagen reports a paused cgcp session, not only when this daemon's in-memory guard paused it (LCR case 4: a restart cleared the guard and left sync paused).
    let list: any[] = [];
    try { list = await listSyncSessions(); } catch (e) { debug.write("sync_guard_error", { error: String((e as Error).message).slice(0, 200) }); }
    if (!needsResume(this.syncGuard.idle, list)) return;
    this.syncGuard.wake();
    debug.write("sync_wake", { reason, guard_idle: this.syncGuard.idle });
    await resumeAllSync().catch((e) => debug.write("sync_guard_error", { error: String((e as Error).message).slice(0, 200) }));
  }

  startVm(compute: string, force = false) {
    const next = this.startChain.catch(() => {}).then(() => this.startVmNow(compute, force));
    this.startChain = next;
    return next;
  }

  private async startVmNow(compute: string, force: boolean) {
    debug.write("vm_start", { compute, force });
    const running = this.claudeRows().filter((s) => s.state === "running").length;
    const did = await this.vm.start(compute, { force, sessionsRunning: running });
    const v = await this.vm.describe();
    setVmIp(v.ip);
    this.status_.vm = { ...this.status_.vm, state: v.state, compute: v.compute };
    debug.write("vm_started", { compute, did, state: v.state });
    if (did !== "unchanged" && did !== "started") this.provisioned = false;
    await this.ensureProvisioned();
    await this.localSetup("start_vm");   // mutagen daemon, resume, home config, project syncs, shares: the whole local half of a start
    // start_vm returns only when the file sync is set up: otherwise a coder's brief or files never reach the VM.
    const ready = await this.waitSyncReady();
    // The returned sync is the readiness result itself, not a probe taken earlier (LCR 2026-11-14).
    this.status_.sync = summaryFromReadiness(ready);
    if (!ready.ready) {
      throw new ApiError(504, `the VM is running, but the file sync is not set up after ${Math.round(SYNC_READY_TIMEOUT_MS / 60_000)} min: ` +
        `${ready.waiting.length} of ${ready.total} sessions still connecting or erroring (${ready.waiting.slice(0, 5).join(", ")})` +
        `${ready.halted.length ? `; halted with their local folder present, needs a person: ${ready.halted.join(", ")}` : ""}. Calling start_vm again re-runs the set-up.`);
    }
    this.link.bounce();
    this.link.start();
    return this.status_;
  }

  private vmGate = new RetryGate(3);

  /** Whether any reconnect or VM read has stopped after three failed tries, and why (shown next to the Sync button). */
  private retryStatus(): { paused: boolean; reason: string | null } {
    const gates = [this.vmGate, this.link.gate, this.tunnel.gate];
    const hit = gates.find((g) => g.paused);
    return { paused: !!hit, reason: hit ? hit.reason : null };
  }

  /** The Sync button: three fresh tries for the VM read, the link and the tunnel, then the file sync is restored. Never loops by itself. */
  async syncNow(): Promise<DaemonStatus> {
    debug.write("sync_button", {});
    this.vmGate.reset();
    const v = await this.vm.describe().catch(() => ({ state: "unknown" as const, compute: null, ip: null }));
    if (v.state === "unknown") this.vmGate.failed("gcloud could not read the VM");
    else this.vmGate.succeeded();
    this.status_.vm = { ...this.status_.vm, state: v.state, compute: v.compute };
    setVmIp((v as any).ip);
    this.link.resume();
    this.tunnel.resume();
    if (v.state === "running") await this.restoreSyncs();
    this.status_.retry = this.retryStatus();
    return this.status_;
  }

  async stopVm() {
    await this.vm.stop(); this.status_.vm.state = "stopped"; this.link.bounce(); this.tunnel.bounce();
    await pauseAllSync().catch((e) => debug.write("sync_guard_error", { error: String((e as Error).message).slice(0, 200) }));
    return this.status_;
  }

  /** Ships the current build to the VM and restarts the container; hosted sessions resume by themselves. */
  /** Most recent lines of the debug log: "local" is this computer's daemon and gateway, "cloud" is agentd on the VM's disk. */
  async debugLog(source: "local" | "cloud", lines = 200): Promise<string[]> {
    if (source === "local") return debug.tail(lines);
    this.requireLink();
    return ((await this.agentd(`/debug?lines=${Math.floor(lines) || 200}`)) as { lines: string[] }).lines;
  }

  /** One filtered read of the logs. A session may be named, or given by id; every line carries its session's name. */
  async debugQuery(a: LogQuery & { source?: "local" | "cloud" | "all"; scan?: number }) {
    const source = a.source ?? "all";
    const scan = Math.min(a.scan ?? 3000, 5000);
    const watched = this.registry.list();
    let session = a.session;
    if (session) {
      const hit = watched.find((s) => s.title === session || s.sessionId.startsWith(session!));
      if (!hit && !/^[0-9a-f-]{4,}$/i.test(session)) return { error: `no session named ${session}`, sessions: watched.map((s) => s.title) };
      session = hit?.sessionId ?? session;
    }
    const parse = (raw: string[], src: string) => raw.flatMap((l) => { try { return [{ ...JSON.parse(l), src }]; } catch { return []; } });
    const lines = source === "cloud" ? [] : parse(debug.tail(scan), "local");
    let cloudError: string | undefined;
    if (source !== "local") {
      try { lines.push(...parse(await this.debugLog("cloud", scan), "cloud")); }
      catch (e) { cloudError = String((e as Error).message ?? e); }
    }
    const names = new Map(watched.map((s) => [s.sessionId.slice(0, 8), s.title]));
    return { ...queryLog(lines, { ...a, session }, (id) => names.get(id)), ...(cloudError ? { cloudError } : {}) };
  }

  /** Hot fix by default (see hotDeploy). full rebuilds the image. Unless force, the swap waits while a cloud session is mid-turn: the candidate is
   *  built and smoke-tested, and the result says who is busy, so the call can be repeated when they are idle. */
  async redeploy(full = false, force = false) {
    this.requireLink();
    const log = (m: string) => console.error(`[provision] ${m}`);
    if (full) { await provision(log); await writeImageStamp(); return { ...this.status_, deploy: { mode: "full" } }; }
    const busy = this.agents().filter((a) => a.location === "cloud" && a.status === "busy").map((a) => a.name);
    const deploy = await hotDeploy(log, { cutover: force || busy.length === 0 });
    return { ...this.status_, deploy: { ...deploy, ...(deploy.mode === "prepared" ? { waiting_for_idle: busy } : {}) } };
  }

  private async ensureProvisioned() {
    if (this.provisioned) return;
    await waitForSsh();
    writeSshConfig();
    const marker = await ssh("sudo docker ps --filter name=cgcp --filter status=running --format '{{.Names}}'", 120_000).then((r) => r.stdout.trim()).catch(() => "");
    if (marker !== "cgcp") { await provision((s) => console.error(`[provision] ${s}`)); await writeImageStamp(); }
    this.provisioned = true;
    await syncHomeConfig();
  }

  // Sessions
  search(folder: string): SearchResult {
    return searchSessions(folder, {
      projectsDir: PROJECTS,
      isRunningLocally: (id) => localProcesses().some((p) => p.sessionId === id),
      isWatched: (id) => { const s = this.registry.get(id); return !!s && s.state !== "error"; },
    });
  }


  list(): WatchedSession[] { return this.registry.list(); }

  async watch(sessionId: string | undefined, folderIn: string, model: ModelChoice = "sonnet", confirmShutdown = false): Promise<WatchedSession> {
    // A Perch model string starts a NEW Perch session in the folder (there is no earlier Claude transcript to move); it never touches the VM.
    if (runtimeOf(model) === "perch") return this.newPerch(folderIn, model);
    const folder = requireAbsoluteFolder(folderIn);
    if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new ApiError(400, "not a session id");
    // A move that failed can be repeated. Its local transcript is intact and the upload resumes from what already arrived.
    const existing = this.registry.get(sessionId);
    if (existing && existing.state !== "error") {
      if (this.status_.link === "up") await this.waitMcpReady(sessionId);   // a repeated call waits again, and moves nothing
      return this.registry.get(sessionId) ?? existing;
    }
    const refused = checkSyncRoots(folder);
    if (refused) throw new ApiError(400, refused);
    await this.wakeSync("move");
    const jsonl = path.join(PROJECTS, projectSlug(folder), `${sessionId}.jsonl`);
    if (!fs.existsSync(jsonl)) throw new ApiError(404, "no such session in that folder");
    const running = localProcesses().filter((p) => p.sessionId === sessionId);
    if (running.length && !confirmShutdown) throw new ApiError(409, SHUTDOWN_WARNING, { needsConfirm: true, warning: SHUTDOWN_WARNING });
    // Checked before anything is shut down: a session must never be stopped locally with nowhere to go.
    // Right after a daemon restart the link needs a few seconds: wait for it (bounded) before refusing.
    for (const t0 = Date.now(); this.status_.link !== "up" && Date.now() - t0 < this.linkWaitMs;) await new Promise((r) => setTimeout(r, this.linkPollMs));
    if (this.status_.link !== "up") throw new ApiError(503, "the VM is not connected. Start it first.");

    if (running.length) await shutdownLocal(sessionId);
    const title = readTitle(jsonl);
    const row: WatchedSession = { sessionId, folder, title, model, state: "starting", addedAt: isoNow(), lastActivity: null };
    this.registry.upsert(row);
    this.emitSessions();
    this.moving.add(sessionId);
    const short = sessionId.slice(0, 8);
    let began = Date.now();
    const stage = (name: string) => { debug.write("move_stage", { session: short, stage: name, ms: Date.now() - began }); began = Date.now(); };
    debug.write("move_start", { session: short, folder, model, wasRunningLocally: running.length > 0 });
    try {
      await seedSession(folder, sessionId);
      stage("upload_transcript");
      await syncProject(folder);
      stage("start_file_sync");
      await this.agentd("/sessions", { method: "POST", body: JSON.stringify({ sessionId, cwd: folder, model }), signal: AbortSignal.timeout(180_000) });
    } catch (e) {
      const error = String((e as Error).message ?? e);
      debug.write("move_failed", { session: short, error });
      this.registry.patch(sessionId, { state: "error", error });
      this.emitSessions();
      throw new ApiError(502, error);
    } finally {
      this.moving.delete(sessionId);
    }
    stage("host_on_vm");
    this.registry.patch(sessionId, { state: "idle" });
    this.emitSessions();
    await this.waitMcpReady(sessionId);
    stage("mcp_ready");
    return this.registry.get(sessionId)!;
  }

  /** How long watch_session waits for the VM link to come up (a fresh daemon needs seconds) before it says the VM is not connected; 0 in tests. */
  linkWaitMs = Number(process.env.CGCP_LINK_WAIT_MS ?? 60_000);
  linkPollMs = 1000;
  readyPollMs = 2000;
  readyTimeoutMs = 120_000;
  /** A session hosted while the daemon is still warming up (its gateway and tunnels just restarted) was often told its tools were disconnected; watch waits until the daemon has been up this long (CGCP_SETTLE_MS, default 120 s). */
  settleMs = Number(process.env.CGCP_SETTLE_MS ?? 120_000);
  startedAt = Date.now();
  /**
   * watch_session returns only when the session is ready: after the upload, the hosting and the link check, every MCP server of the session
   * is connected and claude-in-gcp is among them. Otherwise 504 naming what is not; the session stays watched, and calling watch_session again waits again.
   */
  private async waitMcpReady(sessionId: string): Promise<void> {
    const settle = this.settleMs - (Date.now() - this.startedAt);
    if (settle > 0) { debug.write("watch_settle", { session: sessionId.slice(0, 8), ms: settle }); await new Promise((r) => setTimeout(r, settle)); }
    const deadline = Date.now() + this.readyTimeoutMs;
    let why = "no MCP status yet";
    for (;;) {
      let list: { name: string; status: string }[] | null = null;
      try { const r = await this.mcpStatus(sessionId); list = Array.isArray(r) ? (r as { name: string; status: string }[]) : null; if (!list) why = "the MCP status is not a list"; }
      catch (e) { why = `the MCP status could not be read (${String((e as Error).message ?? e).slice(0, 120)})`; }
      if (list) {
        const bad = list.filter((m) => m.status !== "connected");
        const gcp = list.find((m) => m.name === "claude-in-gcp");
        if (!bad.length && gcp) return;
        why = !list.length ? "the session lists no MCP servers" : !gcp ? "claude-in-gcp is not listed among its MCP servers" : `not connected: ${bad.map((m) => `${m.name} ${m.status}`).join(", ")}`;
      }
      if (Date.now() >= deadline) throw new ApiError(504, `session ${sessionId} was moved and is watched, but it is not ready: ${why}. Call watch_session again to wait again; nothing is moved twice.`);
      await new Promise((r) => setTimeout(r, this.readyPollMs));
    }
  }

  /** A new Perch session in a folder. No VM, no sync: the row is stored and the first prompt starts the first turn. */
  private newPerch(folderIn: string, model: ModelChoice): WatchedSession {
    const folder = requireAbsoluteFolder(folderIn);
    const row = this.perchCall(() => this.perch.create(folder, model));
    this.registry.upsert(row);
    this.emitSessions();
    debug.write("perch_session_created", { session: row.sessionId.slice(0, 14), folder });
    return row;
  }

  async unwatch(id: string) {
    const s = this.need(id);
    if (this.isPerch(s)) { this.perch.forget(id); this.registry.remove(id); this.emitSessions(); return; }
    if (this.status_.link === "up") await this.agentd(`/sessions/${id}`, { method: "DELETE" }).catch(() => {});
    const others = this.claudeRows().filter((o) => o.sessionId !== id).map((o) => o.folder);
    if (!others.includes(s.folder)) await stopProject(s.folder, others);
    this.transcripts.forget(id);
    this.registry.remove(id);
    this.emitSessions();
  }

  private need(id: string): WatchedSession {
    const s = this.registry.get(id);
    if (!s) throw new ApiError(404, "that session is not being watched");
    return s;
  }

  private noPerch(id: string, what: string) { if (this.isPerch(this.need(id))) throw new ApiError(409, `a Perch session has no ${what}`); }
  private requireLink() { if (this.status_.link !== "up") throw new ApiError(503, "the VM is not connected"); }

  /** get_session and view_cli of a session on this computer that is not watched. Null for a watched session or an unknown id (the cloud path then answers). */
  localTranscript(id: string, since?: number) { return this.registry.get(id) ? null : readLocalTranscript(PROJECTS, id, since); }
  localTranscriptHits(id: string, needle: string) { return this.registry.get(id) ? null : findInLocalTranscript(PROJECTS, id, needle); }

  async transcript(id: string, since: number, before?: number, limit?: number) {
    if (this.isPerch(this.need(id))) return this.perch.transcript(id, since, before, limit);
    const page = await this.transcripts.read(id, { since, before, limit });
    if (!page) throw new ApiError(503, "the VM is not connected");
    return page;
  }
  async prompt(id: string, text: string) {
    if (this.isPerch(this.need(id))) { this.perchCall(() => this.perch.prompt(id, text)); return { ok: true as const }; }
    this.requireLink(); return this.agentd(`/sessions/${id}/prompt`, { method: "POST", body: JSON.stringify({ text }) }); }
  interrupt(id: string) {
    if (this.isPerch(this.need(id))) { this.perch.interrupt(id); return Promise.resolve({ ok: true as const }); }
    this.requireLink(); return this.agentd(`/sessions/${id}/interrupt`, { method: "POST" }); }
  async setModel(id: string, model: ModelChoice) {
    const cur = this.need(id);
    if (runtimeOf(cur.model) !== runtimeOf(model)) throw new ApiError(409, "a session keeps its runtime: a Perch session cannot become a Claude one, nor the other way round");
    if (this.isPerch(cur)) { const s = this.registry.patch(id, { model }); this.emitSessions(); return s; }
    this.requireLink();
    await this.agentd(`/sessions/${id}/model`, { method: "POST", body: JSON.stringify({ model }) });
    const s = this.registry.patch(id, { model });
    this.emitSessions();
    return s;
  }
  private perchThread(id: string) { return this.registry.get(id)?.thread; }
  background(id: string) { if (this.isPerch(this.need(id))) return Promise.resolve(perchItems(perchDir(process.env, HOME), this.perchThread(id))); this.requireLink(); return this.agentd(`/sessions/${id}/background`); }
  backgroundOutput(id: string, task: string, offset: number) {
    if (this.isPerch(this.need(id))) return Promise.resolve(this.perchCall(() => perchOutput(perchDir(process.env, HOME), this.perchThread(id), task, offset)));
    this.requireLink(); return this.agentd(`/sessions/${id}/background/${encodeURIComponent(task)}?offset=${offset}`); }
  stopBackground(id: string, task: string) {
    if (this.isPerch(this.need(id))) { try { stopPerchTask(perchDir(process.env, HOME), this.perchThread(id), task); } catch (e) { throw new ApiError(409, String((e as Error).message)); } return Promise.resolve({ ok: true as const }); }
    this.requireLink(); return this.agentd(`/sessions/${id}/background/${encodeURIComponent(task)}/stop`, { method: "POST" }); }
  contextUsage(id: string) { this.noPerch(id, "context usage"); this.requireLink(); return this.agentd(`/sessions/${id}/context`) as Promise<ContextUsage>; }

  /** Sends /compact to one session and resolves when its transcript shows the compaction finished. */
  private compactAndWait(id: string) {
    return waitForCompact({
      head: async () => (await this.transcript(id, 0, undefined, 1)).next,
      send: () => this.prompt(id, "/compact"),
      eventsSince: async (seq) => (await this.transcript(id, seq)).events,
      state: () => this.registry.list().find((s) => s.sessionId === id)?.state,
    });
  }

  /** Compacts every idle watched session whose context window is fuller than the threshold, and waits for all of them to finish. */
  async compactOverThreshold(threshold: number, dryRun: boolean, model?: "perch") {
    if (model === "perch") {
      // Perch sessions run on this computer: no link needed. Usage is Perch's own contextPercentage of the session's thread.
      const rows = this.registry.list().filter((s) => this.isPerch(s));
      const usage = async (id: string): Promise<ContextUsage> => {
        const c = threadContext(perchDir(process.env, HOME), this.perchThread(id));
        if (!c) throw new Error("no Perch thread yet (nothing to compact)");
        return { percentage: c.percentage, totalTokens: c.tokens, maxTokens: c.limit, model: "perch" };
      };
      return compactOverThreshold(rows, usage, async (id) => { const r = await this.perch.compact(id); await this.resetReadsOf(id); return r; }, threshold, dryRun);
    }
    this.requireLink();
    return compactOverThreshold(this.claudeRows(), (id) => this.contextUsage(id), async (id) => { const r = await this.compactAndWait(id); await this.resetReadsOf(id); return r; }, threshold, dryRun);
  }

  /** subscribe(project): the project subscribes to a quick-read folder; asking twice keeps one subscription, an unknown project is refused with the known aliases. */
  async subscribeProject(project: string, folder: string): Promise<{ project: string; system: string; subscription: string; created: boolean }> {
    if (!project?.trim()) throw new ApiError(400, "subscribe needs the project alias");
    const r = await obsSubscribe(project.trim(), folder, obsConfig());
    if (!r.ok) throw new ApiError(r.status === 404 ? 404 : r.status === 0 ? 503 : 400, String(r.body?.error ?? `the Workflow server refused (HTTP ${r.status})`));
    return r.body;
  }

  /** A compacted peer has lost what it read: every project that knows this session resets its Reading references to unread. A page that is down never fails the compaction. */
  async resetReadsOf(sessionId: string): Promise<void> {
    const cfg = obsConfig();
    for (const slug of [...new Set([cfg.slug, ...cfg.demo_slugs, ...(await obsProjects(cfg).catch(() => []))].filter((x) => x !== "auto"))]) await obsPost("read-reset", { session_id: sessionId }, { ...cfg, slug }).catch(() => null);
  }
  mcpStatus(id: string) { const s = this.need(id); if (this.isPerch(s)) return Promise.resolve(perchMcpNames(perchDir(process.env, HOME), s.folder)); this.requireLink(); return this.agentd(`/sessions/${id}/mcp`); }

  async syncToLocal(id: string) {
    const s = this.need(id);
    if (this.isPerch(s)) return { ok: true as const, files: 0 };
    this.requireLink();
    return { ok: true as const, files: await pullSession(s.folder, s.sessionId) };
  }

  resolveWatched(folder: string, nameOrId: string): WatchedSession {
    const f = folder.replace(/\/$/, "");
    const hits = this.registry.list().filter((s) => s.folder.replace(/\/$/, "") === f && (s.sessionId === nameOrId || s.title === nameOrId));
    if (hits.length !== 1) throw new ApiError(hits.length ? 409 : 404, hits.length ? "more than one session matches; use the session id" : "no watched session matches in that folder");
    return hits[0];
  }

  // Peers
  /** send_message: delegates to a watched session. It delivers first, so a refused or failed delegation is never recorded as assigned work. */
  async delegate(a: { tasks?: string[]; model?: string; session: string; message: string; replyTo: string; refs: string[]; requiresNoCommits?: boolean; closed?: boolean; science?: ScienceTarget; sets?: { description: string; references: { ref: string; desrc: string }[] }[] }): Promise<{ delivered: true; session: string; references: number; work_hash: string; warnings: string[] }> {
    if (a.closed === true) throw new ApiError(400, "send_message(closed=true) is refused for the session that delegates: only the Receiver closes a delegation. Use closed=false (the default).");
    // (Sheet 7, rs-send-rules): a message with no visible text opens nothing. Refused before any lookup, so nothing is sent or recorded and the channel stays as it was.
    if (!hasText(a.message, 1)) throw new ApiError(400, "send_message is refused: the message is empty (give the peer a prompt). Nothing was sent.");
    if (a.science) return this.delegateScience({ ...a, science: a.science });
    const hits = this.registry.list().filter((r) => r.sessionId === a.session || r.title === a.session);
    // A local session that is not watched: the message goes over its development channel. When it is the Creator of a project, that project's internal id is added for it.
    if (hits.length === 0) {
      const local = this.agents().filter((x) => x.location === "local" && (x.id === a.session || x.name === a.session));
      if (local.length === 1) return this.deliverLocal(local[0]!, a.message, a.replyTo);
    }
    if (hits.length !== 1) throw new ApiError(hits.length ? 409 : 404, hits.length ? "more than one watched session has that name; use the id" : `no watched session ${a.session}; see list_watched.`);
    const row = hits[0]!;
    if (a.model && a.model !== row.model) throw new ApiError(400, `session ${row.title} runs ${row.model}, not ${a.model}`);
    // Fail-closed: a cloud session that does not report its read gate hook gets no delegation, so an unread reference can never be skipped. Perch sessions have their own gate path. CGCP_READ_GATE=off lifts it.
    if (!this.isPerch(row) && process.env.CGCP_READ_GATE !== "off" && row.readGate !== true) throw new ApiError(409, `send_message to ${row.title} is refused: the session does not report a working read gate hook (restart it so the VM agent installs it, or set CGCP_READ_GATE=off to lift the check). Nothing was sent.`);
    const r = await this.delegateCore(row.title, a, (text) => {
      if (this.isPerch(row)) this.perchCall(() => this.perch.prompt(row.sessionId, text, a.replyTo));
      else { this.requireLink(); this.deliverToCloud(row.sessionId, peerEnvelope("local", a.replyTo, text)); }
    });
    // The delegation opened a pass: with the per-session jail on (CGCP_JAIL=1) and a cloud session, its sources are bound read-only into the session's own sources/ folder (plan: delegation passes, option A). Never fails the send.
    const { pass, ...out } = r;
    if (jailEnabled() && !this.isPerch(row) && pass?.sources.length) {
      const g = await grantSources(row.sessionId, pass.sources).catch((e) => ({ granted: [], failed: pass.sources.map((doc) => ({ doc, reason: String((e as Error).message).slice(0, 200) })) }));
      for (const f of g.failed) out.warnings.push(`The source ${f.doc} could not be put in ${row.title}'s /home/user/sources/ folder: ${f.reason}.`);
      if (g.granted.length) out.warnings.push(`Full sources for ${row.title}, read-only in /home/user/sources/: ${g.granted.map((x) => x.name).join(", ")}.`);
    }
    return out;
  }

  /** The Receiver's send_message(closed=true) through the MCP tool. A Claude Science peer has no registry row, so it names itself in reply_to
   * and the delegator in session. It closes only a delegation that session opened with it; anyone else (a Creator included) is refused. The closing message goes to the delegator and the Workflow server is told. */
  async closeDelegation(a: { session?: string; message: string; replyTo: string }): Promise<{ delivered: true; session: string; references: number; work_hash: string; warnings: string[] }> {
    if (!hasText(a.message, 1)) throw new ApiError(400, "send_message(closed=true) is refused: the message is empty (give the final report). Nothing was sent.");
    const peer = canonicalAgent(a.replyTo), all = this.agents();
    const target = all.find((x) => x.id === a.session || x.name === a.session) ?? all.find((x) => canonicalAgent(x.name) === canonicalAgent(a.session ?? ""));
    if (!target) throw new ApiError(404, `no agent ${a.session}; session is the agent that delegated to you (ListAgents).`);
    const d = await obsDelegation(peer, obsConfig(), canonicalAgent(target.name));
    const mine = !!d?.open && canonicalAgent(d.open.delegator).toLowerCase() === canonicalAgent(target.name).toLowerCase();
    if (!mine) throw new ApiError(409, `send_message(closed=true) is refused: ${canonicalAgent(target.name)} has no open delegation to ${peer}. Only the Receiver of an open delegation closes it; a delegator sends with closed=false.`);
    const r = await this.routeMessage(null, target.id, blurWorkHash(a.message), undefined, { to: canonicalAgent(target.name), closed: true });
    if (!r.delivered) throw new ApiError(502, `the closing message to ${target.name} was not delivered: ${r.detail ?? "unknown"}. The delegation stays open.`);
    await obsPost("reply", { from: peer, to: canonicalAgent(target.name), to_id: target.id, closed: true });
    return { delivered: true, session: target.name, references: 0, work_hash: "none", warnings: [] };
  }

  /** A delegation to a Claude Science frame. The same checks and records as a Claude Code delegation (tasks, send gate, references, work-hash, the Workflow record); only the delivery differs: the prompt goes through claude-science-mcp, which adds the reminder block. A Science peer has no cloud read gate hook, so that one check is not made and the result says so. */
  private async delegateScience(a: { tasks?: string[]; session?: string; message: string; replyTo: string; refs: string[]; requiresNoCommits?: boolean; sets?: { description: string; references: { ref: string; desrc: string }[] }[]; science: ScienceTarget }): Promise<{ delivered: true; session: string; references: number; work_hash: string; warnings: string[] }> {
    const peer = `science-${a.science.frameId.slice(0, 8)}`;
    const r = await this.delegateCore(peer, a, async (text) => { await callScience("ask_claude_science", { prompt: text, project_id: a.science.projectId, frame_id: a.science.frameId, tool_reminders: a.science.toolReminders, skill_reminders: a.science.skillReminders }); });
    return { delivered: true as const, session: r.session, references: r.references, work_hash: r.work_hash, warnings: ["A Science peer reports no read gate hook, so unread references are not blocked by a gate; the delegation is recorded as for any peer.", ...r.warnings] };
  }

  /** The part of a delegation that is the same for every Receiver: the no-work gate, the Workflow task check, the send gate, the references and work-hash, the Workflow record. `deliver` is the one step that differs: how the prepared text reaches the peer. */
  private async delegateCore(peer: string, a: { tasks?: string[]; message: string; replyTo: string; refs: string[]; requiresNoCommits?: boolean; sets?: { description: string; references: { ref: string; desrc: string }[] }[] }, deliver: (text: string) => void | Promise<void>): Promise<{ delivered: true; session: string; references: number; work_hash: string; warnings: string[]; pass?: { sources: string[] } }> {
    // No work assigned: a message that carries no tasks and no references is only allowed inside an open delegation. An interrupt is interrupt_session and a recovery is an alert: neither passes here.
    if (!a.tasks?.length && !a.refs.length && !a.sets?.length) {
      const d = await obsDelegation(peer, obsConfig(), canonicalAgent(a.replyTo));
      if (d && !d.open) throw new ApiError(409, `send_message to ${peer} is refused: no work is assigned to it. Pass \`tasks\` (atomic task ids of one Work item) or optional_references, or send inside an open delegation. An interrupt is interrupt_session and a recovery is an alert; neither goes through this tool. Nothing was sent.`);
    }
    const cfg = obsConfig();
    // Atomic tasks handed over: the Workflow server checks them BEFORE anything is delivered; a server that cannot answer refuses, because the hold could not be recorded.
    const delegatorId = this.agents().find((x) => x.name === a.replyTo)?.id;
    if (a.tasks?.length) {
      const chk = await obsPost("task-check", { tasks: a.tasks, delegator: canonicalAgent(a.replyTo), delegator_id: delegatorId }, cfg);
      if (chk === null) throw new ApiError(503, "the Workflow server could not check the atomic tasks, so nothing was sent. Retry when it is reachable, or send without tasks.");
      if (typeof chk.skipped === "string") throw new ApiError(409, `send_message to ${peer} is refused: the tasks could not be placed on a project (${chk.skipped}). Nothing was sent.`);
      if (chk.ok !== true) throw new ApiError(409, `send_message to ${peer} is refused: ${Array.isArray(chk.problems) ? (chk.problems as string[]).join("; ") : "the Workflow server did not accept the tasks"}`);
    }
    // The send gate: an attempt must be run before anything goes to a coder. Closed Code attempts of this coder that are neither verified nor replayed block the send. Alerts and replays do not pass through here.
    const undecided = await obsUndecided(peer, cfg, { delegator: canonicalAgent(a.replyTo), delegator_id: delegatorId });
    if (undecided?.length) throw new ApiError(409, `send_message to ${peer} is blocked: ${undecided.length} Code attempt(s) of this coder are neither verified nor replayed (read_attempt_id ${undecided.map((u) => u.read_attempt_id).join(", ")}). For each: fetch_diagnosis, then deal_with_mismatch (reject if the reading is fine, replay if not), then send again.`);
    let refs: import("./observe.js").Ref[];
    let qr: string;
    try {
      // ONE qr serves the whole delegation: the system that holds every reference it names (the global index); the work-hash and the brief come from that same system.
      qr = pickQr(a.sets?.length ? a.sets.flatMap((s) => s.references.map((r) => r.ref)) : a.refs, peer, cfg);
      if (a.sets?.length) {
        if (a.refs.length) throw new Error("optional_references is either a list of sets or a flat list, not both");
        // A description can never be blank. Checked BEFORE anything is delivered, so a refused message is never half sent.
        for (const [i, set] of a.sets.entries()) {
          if (!hasText(set.description, 15)) throw new Error(`set ${i + 1} needs a description of at least 15 characters (not blank): what this set of references is for`);
          if (!set.references?.length) throw new Error(`set ${i + 1} has no references`);
          for (const r of set.references) if (!hasText(r.desrc, 5)) throw new Error(`reference ${r.ref} in set ${i + 1} needs a desrc of at least 5 characters (not blank): why this passage`);
        }
        refs = [];
        for (const [i, set] of a.sets.entries()) {
          const got = await resolveRefs(set.references.map((r) => r.ref), cfg, qr);
          got.forEach((g, k) => refs!.push({ ...g, box: i + 1, box_desc: visibleText(set.description), desrc: visibleText(set.references[k]!.desrc) }));
        }
      } else refs = await resolveRefs(a.refs, cfg, qr);
    } catch (e) { throw new ApiError(400, String((e as Error).message)); }
    const hash = await workHash(peer, cfg, qr);
    const text = tagged(delegatorId ?? null, peer, blurWorkHash(a.message)) + privateBlock(hash, refs, qr);
    await deliver(text);
    const sentAt = new Date().toISOString();
    this.sentAt.set(peer, sentAt);
    const seen = await obsPost("send", { delegator: canonicalAgent(a.replyTo), delegator_id: delegatorId, peer: peer, refs, at: sentAt, requires_no_commits: a.requiresNoCommits !== false, ...(a.tasks?.length ? { tasks: a.tasks } : {}) }, cfg);
    const gate = undecided === null ? ["The send gate could not check this coder's Code attempts (the Workflow server is unreachable or too old to know the route): this message was NOT gated."] : [];
    return { delivered: true, session: peer, references: refs.length, work_hash: "sent privately", warnings: [...gate, ...(seen === null ? ["The Workflow server is offline: this delegation was delivered but not recorded."] : seen.skipped ? [`This delegation was delivered but not recorded: ${String(seen.skipped)}.`] : (seen.warnings as string[]))], ...(seen?.pass?.granted && Array.isArray(seen.pass.sources) ? { pass: { sources: seen.pass.sources as string[] } } : {}) };
  }


  /** A message to a local, unwatched session. No reading references and no work-hash: they exist for coders. The Creator of a project gets "[project <id>]" in front, added here and never typed by the sender. */
  private async deliverLocal(target: { id: string; name: string }, message: string, replyTo: string): Promise<{ delivered: true; session: string; references: number; work_hash: string; warnings: string[] }> {
    const cfg = obsConfig();
    let tag = "";
    for (const slug of [...new Set([...(cfg.slug === "auto" ? [] : [cfg.slug]), ...cfg.demo_slugs, ...(await obsProjects(cfg))])]) {
      const r = await obsPost("creator-of", { session: target.id }, { ...cfg, slug });
      if (r?.creator && typeof r.project_id === "string") { tag = `[project ${r.project_id}] `; break; }
    }
    const r = await pushToSession(target.id, replyTo, `${tag}${message}`);
    if (!r.delivered) throw new ApiError(502, `the message to ${target.name} was not delivered: ${r.detail ?? "unknown"}`);
    return { delivered: true, session: target.name, references: 0, work_hash: "none (local session)", warnings: tag ? [] : [] };
  }

  /** Alerts reach their delegator as an ordinary peer message from project-alert-system, not from any coder. */
  private delivering = false; // a send can outlast the 20-second tick; an overlapping tick would see the same alerts still pending and send them again
  private async deliverAlerts() {
    if (this.delivering) return;
    this.delivering = true;
    try { await this.deliverAlertsOnce(); } finally { this.delivering = false; }
  }

  private async deliverAlertsOnce() {
    const cfg = obsConfig();
    for (const slug of [...new Set([cfg.slug, ...cfg.demo_slugs, ...(await obsProjects(cfg))].filter((x) => x !== "auto"))]) {
      const scoped = { ...cfg, slug };
      await this.sendReplays(scoped);
      const pending = await obsPost("pending-alerts", {}, scoped);
      for (const m of (pending?.messages ?? []) as { delegator: string; ids: number[]; text: string; session?: string }[]) {
        // The Creator is addressed by its exact session id; an alert that cannot be sent stays queued in the project database until the receiver is back.
        const target = this.agents().find((a) => a.name === m.delegator) ?? (m.session ? { id: m.session, location: "local" } : undefined);
        if (!target) continue; // the delegator is offline or renamed: it stays pending and is sent when reachable
        const text = `${cfg.demo_slugs.includes(slug) ? `[Demo project ${slug}] ` : ""}${m.text}\n\nDetails: ${cfg.url.replace(/\/$/, "")}/?project=${slug}`;
        let delivered = false;
        if (target.location === "cloud") { this.deliverToCloud(target.id, peerEnvelope("local", ALERT_CHANNEL, text)); delivered = true; }
        else {
          // A local delegator gets the alert over its development channel, from project-alert-system, never as a native SendMessage.
          const r = await pushToSession(target.id, ALERT_CHANNEL, text);
          delivered = r.delivered;
          debug.write("observe_alert", { to: m.delegator, ids: m.ids.length, delivered, detail: r.detail });
        }
        if (delivered) await obsPost("alerts-delivered", { ids: m.ids }, scoped);
      }
    }
  }

  /** The 20-second check: only peers working right now get a reminder, and the engine limits how many. */
  gateStatus() { return this.gate.status(); }
  /** The human's switch (REST only): on pushes at once; off rewrites the containers' git config at once. */
  async gateSet(on: boolean) {
    if (on) this.gate.enable(); else this.gate.disable();
    const tick = on ? await this.gate.tick() : { action: "idle" as const };
    await this.gate.settle();
    debug.write("git_gate_switch", { enabled: on, tick: tick.action });
    return { ...this.gate.status(), tick };
  }
  private async gateTick(): Promise<void> {
    try { const r = await this.gate.tick(); if (r.action === "pushed") debug.write("git_gate_pushed", {}); }
    catch (e) { debug.write("git_gate_error", { error: String((e as Error).message).slice(0, 200) }); }
  }

  /** Passes past their 20-minute clock (plan ~/.claude/plans/quick-read-delegation-passes.md, decision 5). Manual and event-driven: the daemon's own tick asks each project's Workflow server to close them, then closes each channel for the Worker with a
   *  send_message(closed=true) to its delegator. The Worker is then blocked by the read gate until its next delegation; its tasks are not touched. */
  private async passSweep() {
    const cfg = obsConfig();
    for (const slug of new Set([...(cfg.slug === "auto" ? [] : [cfg.slug]), ...cfg.demo_slugs, ...(await obsProjects(cfg).catch(() => []))])) {
      const r = await obsPost("pass-sweep", {}, { ...cfg, slug });
      for (const p of ((r?.expired ?? []) as { peer: string; delegator: string }[])) {
        try { await this.closeDelegation({ session: p.delegator, message: `closed by the system: the pass of this delegation expired after 20 minutes (the sources may be corrupted or the work stalled). ${p.peer} is blocked until its next delegation.`, replyTo: p.peer }); }
        catch (e) { debug.write("pass_expiry_close_failed", { peer: p.peer, error: String((e as Error).message).slice(0, 200) }); }
      }
    }
  }

  private async observeSweep() {
    await this.passSweep().catch((e) => debug.write("pass_sweep_failed", { error: String((e as Error).message).slice(0, 200) }));
    const all = this.registry.list();
    const rows = all.filter((r) => r.state === "running");
    // Idle coders are reported with the instant they went idle (an event, on this daemon's clock): the final-report rule (a delegation must end with a send_message) alerts them.
    const idle = all.filter((r) => r.state === "idle" && this.idleAt.has(r.sessionId)).map((r) => ({ peer: r.title, since: this.idleAt.get(r.sessionId)! }));
    if (rows.length === 0 && idle.length === 0) return;
    const cfg = obsConfig();
    const reminders: { peer: string; text: string }[] = [];
    for (const slug of new Set([...(cfg.slug === "auto" ? [] : [cfg.slug]), ...cfg.demo_slugs, ...(await obsProjects(cfg))])) {
      const r = await obsPost("sweep", { active: rows.map((x) => x.title), idle }, { ...cfg, slug });
      reminders.push(...((r?.reminders ?? []) as { peer: string; text: string }[]));
    }
    for (const m of reminders) {
      const row = all.find((x) => x.title === m.peer && (x.state === "running" || x.state === "idle"));
      if (!row) continue;
      try {
        if (this.isPerch(row)) this.perchCall(() => this.perch.prompt(row.sessionId, m.text));
        else this.deliverToCloud(row.sessionId, peerEnvelope("local", ALERT_CHANNEL, m.text));
      } catch (e) { debug.write("observe_reminder_failed", { session: row.sessionId.slice(0, 14), error: String((e as Error).message) }); }
    }
  }

  private blockedAlertAt = new Map<string, number>();
  /** The coder's own side of the unread-reading gate: besides the refusal in its tool result, an alert lands in its session so it corrects itself. One per coder per 60 s; the text holds only ids and counts, never the coder's own words. */
  private alertBlockedSender(fromId: string, title: string, to: string, count: number, passages: string): void {
    const now = Date.now(), last = this.blockedAlertAt.get(title);
    if (last !== undefined && now - last < 60_000) return;
    this.blockedAlertAt.set(title, now);
    const recipient = to.replace(/[^\w .()@:-]/g, "").slice(0, 60);
    const text = `[act-now] ACTION=READ_THEN_RESEND | SEND:BLOCKED_UNREAD | coder=${canonicalAgent(title).replace(/[^\w .()@:-]/g, "")} | to=${recipient} | unread=${count} | passages=${passages}\nYour message to ${recipient} was NOT delivered: you have not read the passages above, which were assigned to you. Run qr read on each one (with your work-hash), then send it again.`;
    this.deliverToCloud(fromId, peerEnvelope("local", ALERT_CHANNEL, text));
  }
  private sentAt = new Map<string, string>();

  /** deal_with_mismatch(replay): a fork of the reading request (only the mismatched and unread ranges) goes to the same Receiver, then its attempt's verdict becomes "resent". */
  private async sendReplays(scoped: ReturnType<typeof obsConfig>) {
    const r = await obsPost("pending-replays", {}, scoped);
    for (const m of (r?.replays ?? []) as { id: number; peer: string; text: string }[]) {
      const row = this.registry.list().find((x) => x.title === m.peer);
      if (!row) continue; // the Receiver is gone for now: the replay stays queued
      try {
        if (this.isPerch(row)) this.perchCall(() => this.perch.prompt(row.sessionId, m.text));
        else this.deliverToCloud(row.sessionId, peerEnvelope("local", ALERT_CHANNEL, m.text));
        await obsPost("replay-sent", { id: m.id }, scoped);
      } catch (e) { debug.write("replay_failed", { id: m.id, error: String((e as Error).message) }); }
    }
  }

  /** The queued alerts wake up when a development-channel receiver registers (a Creator session started with the flag), not by polling. */
  private watchChannelReceivers() {
    const dir = defaultChannelEnv().runtimeDir;
    let timer: NodeJS.Timeout | undefined;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.watch(dir, () => { clearTimeout(timer); timer = setTimeout(() => void this.deliverAlerts(), 1500); }).unref();
    } catch (e) { debug.write("channel_watch_failed", { error: String((e as Error).message) }); }
    // The Workflow Web UI touches run/wake-alerts when the human decides on an attempt (Reject / Replay): the alert and the replay go out at once, still without polling.
    try { fs.watch(RUN_DIR, (_e, name) => { if (name === "wake-alerts") void this.deliverAlerts(); }).unref(); } catch (e) { debug.write("wake_watch_failed", { error: String((e as Error).message) }); }
  }

  /** A reply closes the delegation's interval: what the peer read and edited since the delegation (its transcript's tool calls) goes with it, and the workflow server compares it with the assignment. */
  /** at: when the reply was SENT (a queued reply is recorded at delivery, long after): the record carries it and the touches window ends there. */
  private async observeReply(id: string, title: string, to: string, closed = false, at?: string): Promise<void> {
    let touches: Touches | undefined;
    try {
      const from = this.sentAt.get(title) ?? new Date(Date.now() - 3600_000).toISOString();
      const page = await this.transcript(id, 0, undefined, 3000);
      touches = extractTouches((page.events ?? []).filter((e: { ts: string }) => e.ts > from && (at === undefined || e.ts <= at)));
    } catch (e) { debug.write("touches_failed", { session: id.slice(0, 14), error: String((e as Error).message) }); }
    await obsPost("reply", { from: title, to, to_id: this.agents().find((x) => canonicalAgent(x.name) === to)?.id, closed, touches, ...(at ? { at } : {}) });
    void this.deliverAlerts();
  }

  /** The answer of a Perch turn goes to the peer that asked, through the same route as any message (a local peer's development channel). A refusal is written into the Perch transcript. */
  private async replyToPeer(id: string, to: string, message: string) {
    const r = await this.routeMessage(id, to, blurWorkHash(message), undefined, { to: canonicalAgent(to), closed: false });
    if (r.delivered) { const row = this.registry.get(id); if (row) void this.observeReply(id, row.title, canonicalAgent(to)); }
    debug.write("perch_reply", { session: id.slice(0, 14), to, delivered: r.delivered, queued: r.queued, detail: r.detail });
    if (!r.delivered && !r.queued) this.perch.note(id, `The reply to ${to} was not delivered: ${r.detail ?? "unknown reason"}`, true);
  }

  /** Prompts a Perch session by id or exact name. With `replyTo` (the caller's own name as ListAgents shows it) the answer comes back to that peer as a normal message. */
  sendPerchMessage(session: string, message: string, replyTo?: string): { sessionId: string; title: string; replyTo: string | null } {
    const hits = this.registry.list().filter((r) => this.isPerch(r) && (r.sessionId === session || r.title === session));
    if (hits.length !== 1) throw new ApiError(hits.length ? 409 : 404, hits.length ? "more than one Perch session has that name; use the id" : `no Perch session ${session}; see list_watched`);
    const row = hits[0]!;
    this.perchCall(() => this.perch.prompt(row.sessionId, message, replyTo || undefined));
    return { sessionId: row.sessionId, title: row.title, replyTo: replyTo || null };
  }

  private deliverToCloud(sessionId: string, text: string) {
    // agentd injects this on the session's own stdin and declares the sender, so the session applies its normal peer rules.
    this.agentd(`/sessions/${sessionId}/prompt`, { method: "POST", body: JSON.stringify({ text, origin: originOf(text) ?? undefined }) }).catch(() => this.pending.push({ sessionId, text }));
  }

  private async flushPending() {
    const items = this.pending.splice(0);
    for (const i of items) this.deliverToCloud(i.sessionId, i.text);
  }

  agents(excludeId?: string): AgentInfo[] {
    const cloud = this.registry.list().map((s) => ({ sessionId: s.sessionId, title: s.title, state: s.state, folder: s.folder }));
    return agentsList(localProcesses(), cloud).filter((a) => a.id !== excludeId);
  }

  /**
   * A peer's send_message. `closed` is false unless the Receiver ends a delegation with it. Between an Authority (the Creator included) and the session it rules:
   *  - the Authority's message opens a delegation (its first on a closed channel) and may carry optional_references; closed=true from the Authority is refused;
   *  - the Receiver's message must match an open delegation of that Authority, may not carry optional_references, and closes the delegation only with closed=true.
   * Between peers with no authority, optional_references are refused.
   */
  async sendMessage(fromId: string | null, to: string, message: string, trace?: string, opts: { closed?: boolean; refs?: string[] } = {}): Promise<SendMessageResult> {
    const closed = opts.closed === true, refs = opts.refs ?? [];
    const refuse = (detail: string): SendMessageResult => ({ delivered: false, transport: "none", detail });
    const all = this.agents();
    const target = fromId ? all.find((a) => a.id === to || a.name === to) ?? all.find((a) => canonicalAgent(a.name) === canonicalAgent(to)) : undefined;
    const over = fromId ? authorityBetween(fromId, to) : null;                          // the sender has authority over the recipient
    const under = fromId && target ? authorityBetween(target.id, fromId) : null;        // the recipient has authority over the sender (the sender is the Obeyer)
    if (over) {
      if (closed) return refuse("send_message(closed=true) is refused for an Authority: only the Receiver closes a delegation. Send it with closed=false (the default).");
      const row = target ? this.registry.get(target.id) : undefined;
      if (row && !this.isPerch(row)) {
        const pre = await this.senderChecks(fromId, to);
        if (pre) return pre;
        const senderName = all.find((a) => a.id === fromId)?.name ?? "";
        try { const r = await this.delegate({ model: row.model, session: row.sessionId, message: blurWorkHash(message), replyTo: senderName, refs }); return { delivered: true, transport: "cloud-input", detail: r.warnings?.length ? r.warnings.join(" ") : undefined }; }
        catch (e) { return refuse(String((e as Error).message ?? e)); }
      }
      if (refs.length) return refuse("optional_references need a session hosted in the cloud: this recipient is not.");
    } else if (under) {
      if (refs.length) return refuse("optional_references must be empty when you write to the session that rules you: only an Authority may attach them.");
      const senderRow = fromId ? this.registry.get(fromId) : undefined;
      if (senderRow) {
        const d = await obsDelegation(canonicalAgent(senderRow.title), obsConfig(), target ? canonicalAgent(target.name) : undefined);   // the channel of this pair
        const mine = !!d?.open && !!target && canonicalAgent(d.open.delegator).toLowerCase() === canonicalAgent(target.name).toLowerCase();
        if (d && !mine) return refuse(`send_message must match an open delegation: ${canonicalAgent(target?.name ?? to)} has not opened one with you (it opens with that session's first message to you). Nothing was delivered.`);
      }
    } else if (refs.length) return refuse("optional_references are refused: only an Authority may attach them, to the session it rules.");
    const replyTo = canonicalAgent(all.find((x) => x.id === to || x.name === to)?.name ?? to);
    // The closed flag of this message: explicit closed=true, or the first-line "FINAL REPORT closed=true" of a Receiver whose tool schema has no closed parameter (LCR case 3).
    const closedEff = effectiveClosed(opts.closed, message, !!over);
    const r = await this.routeMessage(fromId, to, blurWorkHash(message), trace, { to: replyTo, closed: closedEff });
    const sender = fromId ? this.registry.get(fromId) : undefined;
    if (sender && fromId && r.delivered) void this.observeReply(fromId, sender.title, replyTo, closedEff);   // a queued message is recorded when the queue delivers it (LCR review 2026-11-14, finding 4)
    debug.write("relay", { session: fromId?.slice(0, 8), to, trace, delivered: r.delivered, transport: r.transport, detail: r.detail, closed: closedEff });
    return r;
  }

  /** A queued message reached its recipient at last: only now is the sender's reply recorded (a reply that is merely queued must not close the delegation; a dropped one never does). */
  private onQueuedDelivered(m: QueuedMessage): void {
    debug.write("relay_queue_delivered", { session: m.fromId.slice(0, 8), to: m.to, trace: m.trace, attempts: m.attempts });
    if (!m.observe) return;
    const row = this.registry.get(m.fromId);
    if (row) void this.observeReply(m.fromId, row.title, m.observe.to, m.observe.closed, new Date(m.at).toISOString());
  }

  /** One retry of a queued message. A session that is gone for now, or not started yet, may be back, so that keeps waiting. */
  private async resend(m: QueuedMessage): Promise<RelayOutcome> {
    const from = this.registry.get(m.fromId);
    if (!from) return { delivered: false, detail: "the sending session is no longer hosted" };
    const target = this.agents().find((a) => a.name === m.to);
    if (!target) return { delivered: false, retry: true };
    const r = await pushToSession(target.id, from.title, m.message);
    return { ...r, retry: !r.delivered };
  }

  /** The checks every message of a session passes first: the Communication rules, then the unread-reading gate with the coder's own alert. null when it may go on. */
  private async senderChecks(fromId: string | null, to: string): Promise<SendMessageResult | null> {
    // Communication rules: an invited session may message only the Creator unless the human opened the direction. Checked offline from the persisted rule file.
    { const c = commDecide(fromId, to); if (!c.allow) return { delivered: false, transport: "none", detail: c.reason ?? "not allowed by the project's Communication rules" }; }
    // The unread-reading gate: a cloud coder that still has an assigned reading it has not read may send nothing, to the Creator included. A refused send is no reply, so no interval closes.
    const hosted = fromId ? this.registry.get(fromId) : undefined;
    if (hosted && fromId) {
      const unread = await obsUnread(canonicalAgent(hosted.title), obsConfig());
      if (unread?.length) {
        const names = unread.slice(0, 8).map((u) => `${u.doc}~${u.uuid.slice(0, 8)}`).join(", ");
        const more = unread.length > 8 ? ` and ${unread.length - 8} more` : "";
        this.alertBlockedSender(fromId, hosted.title, to, unread.length, `${names}${more}`);
        return { delivered: false, transport: "none", detail: `send_message is blocked: ${unread.length} assigned reading(s) have not been read yet: ${names}${more}. Run qr read on each one (with your work-hash), then send again. Nothing was delivered.` };
      }
    }
    return null;
  }

  private async routeMessage(fromId: string | null, to: string, message: string, trace?: string, observe?: { to: string; closed: boolean }): Promise<SendMessageResult> {
    { const pre = await this.senderChecks(fromId, to); if (pre) return pre; }
    message = tagged(fromId, to, message);   // authority tags: <Creator-message>, <Authority-message>, or none; forged tags removed
    if (to.startsWith(ALERT_CHANNEL)) return { delivered: false, transport: "none", detail: `${ALERT_CHANNEL} is a one-way alert channel. Nothing can be sent to it. Act on the alert instead.` };
    const all = this.agents();
    // An exact id or name first; else the one agent whose role name matches (a reply addressed to "late-code-review" reaches
    // "late-code-review (3)"). Two agents with the same role name stay an error: the sender must pick one by its listed name.
    let target = all.find((a) => a.id === to || a.name === to);
    if (!target) {
      const same = all.filter((a) => canonicalAgent(a.name) === canonicalAgent(to));
      if (same.length > 1) return { delivered: false, transport: "none", detail: `more than one agent is named ${canonicalAgent(to)} (${same.map((a) => a.name).join(", ")}); use the listed name` };
      target = same[0];
    }
    if (!target) return { delivered: false, transport: "none", detail: `no agent named ${to}; see list_agents` };
    const targetRow = this.registry.get(target.id);
    if (targetRow && this.isPerch(targetRow)) {
      const from = fromId ? this.registry.get(fromId) : undefined;
      this.perchCall(() => this.perch.prompt(target.id, peerEnvelope(fromId ?? "local", from?.title ?? "local session", message), from?.title));
      return { delivered: true, transport: "cloud-input", detail: from ? "queued as a prompt of the Perch session; its answer comes back to you as a message" : "queued as a prompt of the Perch session" };
    }
    if (target.location === "cloud") {
      this.requireLink();
      const from = fromId ? this.registry.get(fromId) : undefined;
      this.deliverToCloud(target.id, peerEnvelope(fromId ?? "local", from?.title ?? "local session", message));
      return { delivered: true, transport: "cloud-input" };
    }
    // A local target is reached through its development channel. A target without a receiver right now (restarting, started without the flag) keeps the message queued.
    const fromName = (fromId ? this.registry.get(fromId)?.title : undefined) ?? "a cloud session";
    if (fromId && this.relayQueue.waiting(fromId, target.name)) {
      const m = this.relayQueue.add(fromId, target.name, message, trace, observe);
      return { delivered: false, queued: true, transport: "queued", detail: `an earlier message to this session is still waiting; queued behind it (${m.id}). Do not send it again.` };
    }
    const r = await pushToSession(target.id, fromName, message);
    if (r.delivered || !fromId) return { delivered: r.delivered, transport: r.delivered ? "claude-channel" : "none", detail: r.detail };
    const m = this.relayQueue.add(fromId, target.name, message, trace, observe);
    debug.write("relay_queued", { session: fromId.slice(0, 8), to: target.name, trace, id: m.id, detail: r.detail });
    return { delivered: false, queued: true, transport: "queued", detail: `${r.detail}. The message is queued and will be delivered automatically. Do not send it again.` };
  }

  private peerTools(): BuiltinTool[] {
    return [
      {
        name: "list_agents",
        description: "List the other Claude Code sessions you can message: sessions on the local computer and sessions hosted in the cloud.",
        inputSchema: { type: "object", properties: {} },
        call: async (caller) => JSON.stringify(this.agents(caller), null, 1),
      },
      {
        name: "send_message",
        description: "Send a message to another Claude Code session by name or id (see list_agents). It arrives as a normal peer message, and the peer can reply to you the same way.",
        inputSchema: { type: "object", properties: { to: { type: "string" }, message: { type: "string" }, closed: { type: "boolean", description: "false (default): the message stays inside the open delegation. true: the Receiver's final report that ends the delegation; refused for an Authority." }, optional_references: { type: "array", items: { type: "string" }, description: "DOC~UUID extractions the recipient must read: only an Authority may attach them, to the session it rules." } }, required: ["to", "message"] },
        call: async (caller, a, trace) => JSON.stringify(await this.sendMessage(caller, String(a.to), String(a.message), trace, { closed: a.closed === true, refs: Array.isArray(a.optional_references) ? a.optional_references.filter((x: unknown): x is string => typeof x === "string") : [] })),
      },
    ];
  }
}
