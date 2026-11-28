// The claude-in-gcp MCP server: the daemon's operations as tools, over Streamable HTTP at /mcp (stateless, one server per request).
import { SECTIONS } from "../shared/debuglog.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { COMPUTE_CHOICES, MODEL_CHOICES } from "../shared/protocol.js";
import { ApiError, type Service } from "./service.js";
import { debug } from "./debug.js";
import { transcriptDigest } from "./digest.js";
import { hasText } from "./observe.js";
import { callScience } from "./science.js";

/** What send_message(closed=false) always answers. */
export const CLOSE_REMINDER = "Message sent. Work until you are done. The final message must always be sent with send_message(closed=True). Otherwise, the alert system would constantly bother you.";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TARGETS = ["claude_code", "claude_science"] as const;
const target = z.enum(TARGETS).default("claude_code").describe("claude_code: a session hosted in Claude in GCP (or a local session). claude_science: a Claude Science frame; also pass project_id and frame_id.");
const projectIdS = z.string().regex(/^proj_[A-Za-z0-9]+$/).optional().describe("Claude Science project id, e.g. proj_1a2b3c (target claude_science)");
const frameIdS = z.string().regex(UUID).optional().describe("Claude Science frame id, the UUID in the session URL (target claude_science)");
const needScience = (t: string, project_id?: string, frame_id?: string) => { if (t === "claude_science" && (!project_id || !frame_id)) throw new ApiError(400, "target claude_science needs project_id and frame_id"); };
/** The Human reminder block for a Claude Code peer (a Science peer gets its block from claude-science-mcp, with the lab tools of its grant added). */
export const reminderBlock = (tools: string[] = [], skills: string[] = []) => (tools.length || skills.length) ? "\n\nHuman reminder:" + [...tools.map((t) => `\n- tool: ${t}`), ...skills.map((t) => `\n- skill: ${t}`)].join("") : "";
const withReminder = (r: unknown, closed: boolean) => (closed ? r : { ...(r as object), reminder: CLOSE_REMINDER });
const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 1) }] });
const wrap = <A>(fn: (a: A) => Promise<unknown> | unknown) => async (a: A) => {
  try { return ok(await fn(a)); }
  catch (e) { return { isError: true, content: [{ type: "text" as const, text: String((e as Error).message ?? e) + (e instanceof ApiError && e.extra.needsConfirm ? " (pass confirm_shutdown: true to go ahead)" : "") }] }; }
};

export function buildMcp(svc: Service): McpServer {
  const s = new McpServer({ name: "claude-in-gcp", version: "0.1.0" });
  const register = s.registerTool.bind(s) as (...a: any[]) => any;
  // Every tool call of this MCP goes in the debug log, by name and outcome; arguments stay out.
  (s as any).registerTool = (name: string, cfg: unknown, handler: (...a: any[]) => Promise<any>) => register(name, cfg, async (...a: any[]) => {
    const started = Date.now();
    const out = await handler(...a);
    debug.write("mcp_tool", { tool: name, ...(a[0]?.target ? { target: a[0].target } : {}), ms: Date.now() - started, ok: !out?.isError, error: out?.isError ? out.content?.[0]?.text : undefined });
    return out;
  });
  const id = z.string().describe("Session id");
  const none = <T extends z.ZodTypeAny>(t: T, about: string) => t.nullish().describe(`${about} Default none.`);
  s.registerTool("debug_log", { description: "One filtered read of this MCP's debug logs, newest last. Every argument is optional. Lines carry section and session name. Repeats of a noisy event fold into one row with first, last and count.", inputSchema: {
    source: z.enum(["local", "cloud", "all"]).nullish().describe("Default all."),
    section: none(z.array(z.enum(SECTIONS)), "link, gateway, relay, session, move, mcp, other."),
    session: none(z.string(), "Session name or id."),
    event: none(z.string(), "Part of the event name."),
    server: none(z.string(), "MCP server name."),
    tool: none(z.string(), "Part of the tool name."),
    target: none(z.enum(TARGETS), "claude_code or claude_science: the target a merged tool was called with. Rows with no target are claude_code."),
    trace: none(z.string(), "Tool-use id of one call."),
    text: none(z.string(), "Any text in the line."),
    since: none(z.string(), "ISO time, or 15m, 2h, 1d."),
    until: none(z.string(), "ISO time, or 15m, 2h, 1d."),
    errors_only: z.boolean().nullish().describe("Default false."),
    collapse: z.boolean().nullish().describe("Fold repeats. Default true."),
    lines: z.number().nullish().describe("Rows, newest kept. Default 50."),
    scan: z.number().nullish().describe("Lines searched per source. Default 3000."),
  } }, wrap((a: any) => svc.debugQuery({ ...Object.fromEntries(Object.entries(a).filter(([, v]) => v !== null)), errorsOnly: a.errors_only ?? undefined })));
  s.registerTool("search_sessions", { description: "List the Claude Code sessions saved for a local folder, and which are running or already watched.", inputSchema: { folder: z.string() } }, wrap(({ folder }) => svc.search(folder)));
  s.registerTool("watch_session", { description: "Move a local Claude Code session to the cloud and watch it. It returns only when the session is ready: uploaded, hosted, the VM link up and every MCP server of the session connected (claude-in-gcp included); otherwise it fails naming what is not ready, and calling it again waits again. If it is running locally it is shut down first, so confirm_shutdown must be true. With model perch-deepseek-flash it instead starts a NEW Perch session in the folder (Perch runs on this computer with its own binary, session_id is not needed); prompt it with send_message, read it with get_session.", inputSchema: { session_id: id.optional(), folder: z.string(), model: z.enum(MODEL_CHOICES).optional(), confirm_shutdown: z.boolean().optional() } }, wrap(({ session_id, folder, model, confirm_shutdown }) => svc.watch(session_id, folder, model, confirm_shutdown)));
  s.registerTool("send_perch_message", { description: "Prompt a Perch session (started with watch_session and model perch-deepseek-flash) by session id or its exact name. It returns at once; when Perch finishes, its answer arrives back to you as a normal peer message from the Perch session (the same way another agent's message does), if you give reply_to. Perch runs on this computer and writes files at the paths you give it.", inputSchema: { session: z.string().describe("Perch session id or exact name (list_watched)"), message: z.string(), reply_to: z.string().optional().describe("Your own agent name as ListAgents shows it; the answer is sent to it. Omit to read the answer with get_session instead.") } }, wrap(({ session, message, reply_to }) => svc.sendPerchMessage(session, message, reply_to)));
  s.registerTool("send_message", { description: "Delegate to a session watched in Claude in GCP, or send to a local session, or (target claude_science) to a Claude Science frame. Attaches the peer's private work-hash, blurs any work-hash in your text, and records the delegation and its references for the Workflow page, for either target. With closed=false (the default) the answer reminds the Receiver that its final message must be send_message(closed=True); the Receiver of an open delegation closes it with closed=true, and a delegator that sends closed=true is refused. optional_references is a list of DOC~UUID extractions the peer must re-read; an empty list means it reads nothing, which is logged too. tool_reminders and skill_reminders (one line each) are added as a Human reminder block to the message.", inputSchema: {
    target,
    project_id: projectIdS,
    frame_id: frameIdS,
    session: z.string().optional().describe("target claude_code: session id or exact name (list_watched). For a closing message (closed=true) it is the agent that delegated to you."),
    message: z.string(),
    reply_to: z.string().describe("Your own agent name as ListAgents shows it: the delegator id, and where the answer comes back"),
    closed: z.boolean().default(false).describe("false (default): the message is inside the open delegation. true: only the Receiver of an open delegation closes it, and it tells the agent to end its session after this message"),
    tasks: z.array(z.string()).max(40).optional().describe("Atomic task ids (upsert_checklist_item returns them) of ONE Work item that this message hands to the Receiver. Each task has one holder; the Receiver's send_message(closed=true) releases them and they float again. Checked before anything is sent."),
    requires_no_commits: z.boolean().default(true).describe("true (default): the Receiver needs no commit for this delegation. false: it must commit before its final report. Either way the delegation must end with a send_message to you; project-alert-system alerts the Receiver on a wrong end"),
    optional_references: z.array(z.union([z.string(), z.object({ description: z.string().refine((t) => hasText(t, 15), "a description needs at least 15 visible characters and a letter or digit").describe("what this SET of references is for: one purpose, stated clearly. Required, never blank (at least 15 characters after trimming)"), references: z.array(z.object({ ref: z.string().describe("DOC~UUID extraction"), desrc: z.string().refine((t) => hasText(t, 5), "a desrc needs at least 5 visible characters and a letter or digit").describe("why this one passage is in the set. Required, never blank") })).min(1).max(40) })])).max(6).optional().describe("Purposeful SETS of references, each with a description and a desrc per item. A set of code sections is one Code attempt, a set of research passages one Research Reading, each shown as a collapsible box. At most 3 of each kind per message; a set is all code or all research. A flat list of DOC~UUID strings still works (no sets, no boxes), but sets and strings cannot be mixed."),
    tool_reminders: z.array(z.string().min(1).max(600)).max(20).default([]).describe("tool reminders, one line each, added to the Human reminder block of this message"),
    skill_reminders: z.array(z.string().min(1).max(600)).max(20).default([]).describe("skill reminders, one line each, added to the Human reminder block of this message"),
  } }, wrap(async ({ target: t, project_id, frame_id, session, message, reply_to, closed, requires_no_commits, optional_references, tasks, tool_reminders, skill_reminders }: any) => {
    needScience(t, project_id, frame_id);
    if (t === "claude_code" && !session) throw new ApiError(400, "send_message needs `session` for target claude_code");
    const refs = (optional_references ?? []).filter((x: unknown): x is string => typeof x === "string");
    const sets = (optional_references ?? []).filter((x: unknown): x is { description: string; references: { ref: string; desrc: string }[] } => typeof x !== "string");
    // The Receiver of an open delegation closes it: that is a different call from a delegation, so it does not pass through delegate(), which still refuses closed=true for a delegator.
    if (closed === true) return svc.closeDelegation({ session, message, replyTo: reply_to });
    const base = { tasks, replyTo: reply_to, closed, requiresNoCommits: requires_no_commits, refs, sets };
    if (t === "claude_science") return withReminder(await svc.delegate({ ...base, session: session ?? `science-${String(frame_id).slice(0, 8)}`, message, science: { projectId: project_id, frameId: frame_id, toolReminders: tool_reminders ?? [], skillReminders: skill_reminders ?? [] } }), closed);
    return withReminder(await svc.delegate({ ...base, session, message: closed ? message : message + reminderBlock(tool_reminders, skill_reminders) }), closed);
  }));
  s.registerTool("unwatch_session", { description: "Stop hosting a session in the cloud and remove it from the watch list.", inputSchema: { session_id: id } }, wrap(async ({ session_id }) => { await svc.unwatch(session_id); return "removed"; }));
  s.registerTool("list_watched", { description: "The sessions hosted in the cloud, with state and model.", inputSchema: {} }, wrap(() => svc.list()));
  s.registerTool("get_session", { description: "The latest transcript events of a session, bounded. target claude_code (default): a watched cloud session, or any session on this computer by its session id (read from its transcript file, marked source local; keys, tokens and passwords are masked by pattern); pass `since` (from `next`) to read only what is new; long text is cut, a cloud session's full transcript is in the UI. target claude_science: a Claude Science frame, newest page first, 6 items per page (page 1 = latest, higher = older); a CLI call shows only its description and a cli_id, use view_cli for the command and output.", inputSchema: { target, session_id: id.optional(), project_id: projectIdS, frame_id: frameIdS, page: z.number().int().min(1).optional().describe("target claude_science: page, 1 = latest"), since: z.number().optional(), limit: z.number().optional().describe("target claude_code: at most this many latest events (default 30, up to 200)") } }, wrap(async ({ target: t, session_id, project_id, frame_id, page, since, limit }: any) => {
    needScience(t, project_id, frame_id);
    if (t === "claude_science") return callScience("watch_frame", { project_id, frame_id, page: page ?? 1 });
    if (!session_id) throw new ApiError(400, "get_session needs session_id for target claude_code");
    const local = svc.localTranscript(session_id, since);
    if (local) return { source: "local", ...transcriptDigest(local, limit) };
    return transcriptDigest((await svc.transcript(session_id, since ?? 0, undefined, since === undefined ? 200 : undefined)) as any, limit);
  }));
  s.registerTool("view_cli", { description: "The full command (input) and output of ONE tool call, found through get_session. target claude_science: the cli_id that get_session shows. target claude_code: a tool-use id (or any id) found in the transcript of a cloud session or of a session on this computer; the matching events come back in full.", inputSchema: { target, session_id: id.optional(), project_id: projectIdS, frame_id: frameIdS, cli_id: z.string().min(3) } }, wrap(async ({ target: t, session_id, project_id, frame_id, cli_id }: any) => {
    needScience(t, project_id, frame_id);
    if (t === "claude_science") return callScience("view_cli", { project_id, frame_id, cli_id });
    if (!session_id) throw new ApiError(400, "view_cli needs session_id for target claude_code");
    const hits = svc.localTranscriptHits(session_id, cli_id)
      ?? (((await svc.transcript(session_id, 0, undefined, 3000)) as any).events ?? []).filter((e: unknown) => JSON.stringify(e).includes(cli_id));
    if (!hits.length) throw new ApiError(404, `no event of ${session_id} mentions ${cli_id}`);
    const text = JSON.stringify(hits, null, 1);
    return text.length > 60_000 ? text.slice(0, 60_000) + "\n[cut at 60000 characters]" : text;
  }));
  s.registerTool("switch_session_model", { description: "Switch the model an existing Claude Science session (frame) runs on: deepseek-flash (the default) or haiku (routed to the newest claude-haiku available). It takes effect from the NEXT message you send with send_message; work already running keeps its model. The frame must have been created by create_session. A hosted Claude Code session cannot be switched this way yet.", inputSchema: { target: z.enum(TARGETS).default("claude_science"), project_id: projectIdS, frame_id: frameIdS, model_string: z.enum(["deepseek-flash", "haiku"]) } }, wrap(async ({ target: t, project_id, frame_id, model_string }: any) => {
    if (t !== "claude_science") throw new ApiError(400, "switching the model of a hosted Claude Code session is not supported; watch_session starts a session with its model.");
    needScience(t, project_id, frame_id);
    return callScience("switch_session_model", { project_id, frame_id, model_string });
  }));
  s.registerTool("interrupt_session", { description: "Interrupt what a session is doing. target claude_science: a SOFT stop of a Claude Science frame (the peer keeps its conversation, its files and what it has established; nothing is deleted).", inputSchema: { target, session_id: id.optional(), project_id: projectIdS, frame_id: frameIdS } }, wrap(({ target: t, session_id, project_id, frame_id }: any) => {
    needScience(t, project_id, frame_id);
    if (t === "claude_science") return callScience("interfere_research", { project_id, frame_id });
    if (!session_id) throw new ApiError(400, "interrupt_session needs session_id for target claude_code");
    return svc.interrupt(session_id);
  }));
  s.registerTool("subscribe", { description: "Subscribe a Workflow project to a quick-read system of references (the folder that holds qr and refs.sqlite): from then on every touch of that qr is pushed to the project. It writes the same subscription as the Workflow tool add_system_of_refs. Asking twice keeps one subscription (created: false); an unknown project is refused with the known aliases.", inputSchema: { project: z.string().min(1).max(64).describe("the project alias"), file_path_to_qr_refs: z.string().min(1).max(1000).describe("absolute path of the quick-read folder, its qr script, or its refs.sqlite") } }, wrap(({ project, file_path_to_qr_refs }) => svc.subscribeProject(project, file_path_to_qr_refs)));
  s.registerTool("compact_after_usage_limit", { description: "Check every watched session's context window, compact each idle one fuller than the threshold (default 37%), and return only after every compaction has finished (about a minute each; up to 10 minutes). A row says compacted only when the session finished, with the context percentage after it. Running, stopped or failed sessions are skipped and listed. dry_run only reports.", inputSchema: { threshold: z.number().optional().describe("Percent of the context window; compact strictly above it (default 37)"), dry_run: z.boolean().optional(), model_string: z.enum(["perch"]).optional().describe("Which sessions: omitted = the Claude sessions (default); \"perch\" = the Perch sessions. A Perch session is compacted with Perch's OWN /compact (bin/perch-compact.py opens Perch's terminal on the exact thread with --thread and runs /compact): the thread keeps its id and Perch summarises its older messages in place; a thread with nothing old enough reports 0. On an account switch the same thread moves to the next account (its file is copied into that account's thread folder), so the session never restarts. Usage is Perch's contextPercentage.") } }, wrap(({ threshold, dry_run, model_string }) => svc.compactOverThreshold(threshold ?? 37, dry_run ?? false, model_string)));
  s.registerTool("sync_session_to_local", { description: "Copy a cloud session's transcript and task output back to this computer. Project files already sync live; session state moves only when this is called.", inputSchema: { folder: z.string(), session: z.string().describe("Session name or id") } }, wrap(({ folder, session }) => svc.syncToLocal(svc.resolveWatched(folder, session).sessionId)));
  s.registerTool("start_vm", { description: "Start the cloud VM at a scale, or resize it. Bills while running. Same compute does nothing; a different one restarts the VM.", inputSchema: { compute: z.string().describe(`A preset (${COMPUTE_CHOICES.join(", ")}) or any Compute Engine machine type, such as e2-standard-4 or n2-highmem-8`), force: z.boolean().optional() } }, wrap(({ compute, force }) => svc.startVm(compute, force)));
  s.registerTool("terminate_vm", { description: "Stop the cloud VM so it stops billing. The disk and sessions are kept.", inputSchema: {} }, wrap(() => svc.stopVm()));
  s.registerTool("vm_status", { description: "VM state, link and sync health.", inputSchema: {} }, wrap(() => svc.status()));
  return s;
}
