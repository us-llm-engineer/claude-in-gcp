// The contract between the local daemon, its web UI and the MCP tools. Everything that crosses a boundary is typed here.
// The UI imports this file for types only, so it stays free of Node imports.

/** Models served by the Claude Code binary (through the Agent SDK on the VM). */
export const CLAUDE_MODELS = ["haiku", "sonnet", "opus", "opencode-go"] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

/** Perch model strings. A session on one runs Perch's own binary (`perch acp`) on this computer, never the Claude binary or the Agent SDK. "perch-deepseek-flash" is DeepSeek V4.1 Flash (Starter) as Perch serves it. */
export const PERCH_MODELS = ["perch-deepseek-flash"] as const;
export type PerchModel = (typeof PERCH_MODELS)[number];

export const MODEL_CHOICES = [...CLAUDE_MODELS, ...PERCH_MODELS] as const;
export type ModelChoice = (typeof MODEL_CHOICES)[number];

export type Runtime = "claude" | "perch";
export const runtimeOf = (model: ModelChoice): Runtime => ((PERCH_MODELS as readonly string[]).includes(model) ? "perch" : "claude");

export const COMPUTE_CHOICES = ["ec2-small", "ec2-medium", "ec2-standard-2"] as const;
export type ComputeChoice = (typeof COMPUTE_CHOICES)[number];

export const SHUTDOWN_WARNING = "Adding to watch means forced shutdown of any Sessions in local";

export type VmState = "absent" | "stopped" | "starting" | "running" | "unknown";
export type LinkState = "up" | "down";

export interface DaemonStatus {
  vm: { state: VmState; name: string; compute: ComputeChoice | string | null; zone: string };
  /** The SSH link and the agent daemon on the VM answer. Everything that acts on a session needs this. */
  link: LinkState;
  /** Paused after three failed tries in a row (VM read, link or tunnel). Nothing reconnects until Sync is pressed. */
  retry?: { paused: boolean; reason: string | null };
  sync: { state: "ok" | "conflicts" | "down" | "off"; conflicts: number; detail?: string; items?: SyncConflict[]; folders?: SyncFolder[] };
}

/** One synced folder pair: the path on this computer and the path on the cloud VM. */
export interface SyncFolder {
  session: string;
  local: string;
  cloud: string;
}

/** One path both sides changed since the last sync. "local" is this computer (Mutagen alpha), "cloud" is the VM (beta). `local` and `cloud` are plain sentences
 *  saying what that side did ("edited the file (content changed: 537d012 → 8bc5128)", "deleted it", "created it", ...). */
export interface SyncConflict {
  session: string;
  /** Path of the conflicting file or folder, relative to the synced folder. */
  path: string;
  local: string;
  cloud: string;
}

export interface SearchHit {
  sessionId: string;
  title: string;
  /** ISO time of the last transcript write. */
  lastActivity: string;
  runningLocally: boolean;
  /** Already registered: the UI shows "Already in observability" instead of "Add to watch". */
  watched: boolean;
}

export interface SearchResult {
  folder: string;
  sessions: SearchHit[];
}

export type SessionState = "starting" | "idle" | "running" | "stopped" | "error";

export type AlertKind = "usage_limit" | "usage_warning" | "api_error" | "connection_error";

/** Why a session cannot work right now. Cleared as soon as the model answers again. */
export interface SessionAlert {
  kind: AlertKind;
  message: string;
  at: string;
  /** ISO time the limit resets, when the API said so. Otherwise the message says it. */
  resetsAt?: string;
  /** Claude Code is still retrying this request by itself. */
  retrying?: boolean;
}

export interface WatchedSession {
  sessionId: string;
  folder: string;
  title: string;
  model: ModelChoice;
  state: SessionState;
  addedAt: string;
  lastActivity: string | null;
  error?: string;
  alert?: SessionAlert;
  /** Cloud sessions: the session runs with the read gate hook (agentd passed it to query()). A delegation to a cloud session without it is refused. */
  readGate?: boolean;
  /** Perch sessions only: the Perch (ACP) session the next turn loads and the background tasks are filed under (set by the first turn). */
  thread?: string;
}

export type TranscriptRole = "user" | "assistant" | "tool_use" | "tool_result" | "system";

export interface TranscriptEvent {
  /** Increases by one per event within a session; the cursor for `since`. */
  seq: number;
  ts: string;
  role: TranscriptRole;
  text?: string;
  toolName?: string;
  toolInput?: unknown;
  /** Links a tool result to its call. */
  toolUseId?: string;
  isError?: boolean;
  /** Set on a notice about a usage limit, an API error or a lost connection. */
  errorKind?: AlertKind;
}

export interface TranscriptPage {
  events: TranscriptEvent[];
  /** Pass as `since` to get only later events. */
  next: number;
  /** Changes when the VM renumbers its events. A reader holding another epoch must start again. */
  epoch?: string;
  /** Earlier events exist than the oldest one here. */
  hasOlder?: boolean;
  /** Served from the local copy because the VM could not be reached. */
  stale?: boolean;
}

export type BackgroundKind = "shell" | "monitor" | "agent" | "unknown";

export interface BackgroundItem {
  taskId: string;
  kind: BackgroundKind;
  description: string;
  status: "running" | "completed" | "failed" | "stopped" | "unknown";
  sizeBytes: number;
  updatedAt: string;
}

export interface BackgroundOutput {
  taskId: string;
  /** Output from `offset`; at most 256 KiB per call. */
  text: string;
  /** Pass as `offset` to continue reading. */
  next: number;
  eof: boolean;
}

export interface McpStatusItem {
  name: string;
  status: string;
}

export interface AgentInfo {
  /** Session id. */
  id: string;
  name: string;
  /** Where it runs. */
  location: "local" | "cloud";
  status: "busy" | "idle" | "unknown";
  folder: string | null;
}

export interface SendMessageResult {
  delivered: boolean;
  /** How it travelled: into a cloud session's input, a channel event, or a tmux pane. */
  transport: "cloud-input" | "claude-channel" | "tmux" | "queued" | "none";
  /** Not delivered yet, but held and sent automatically once the relay can run. The sender must not send it again. */
  queued?: boolean;
  detail?: string;
}

/** Sent to UI clients over ws://localhost:18020/ws as JSON text frames. */
export type ServerEvent =
  | { type: "status"; status: DaemonStatus }
  | { type: "sessions"; sessions: WatchedSession[] }
  | { type: "transcript"; sessionId: string; events: TranscriptEvent[]; epoch?: string }
  | { type: "background"; sessionId: string; items: BackgroundItem[] };

/** HTTP routes of the daemon (all under http://localhost:18020). Errors are { error: string } with a 4xx or 5xx status. */
export interface ApiRoutes {
  "GET /api/status": { res: DaemonStatus };
  /** compute: a COMPUTE_CHOICES name or any Compute Engine machine type. */
  "POST /api/vm/start": { body: { compute: string; force?: boolean }; res: DaemonStatus };
  "POST /api/vm/stop": { res: DaemonStatus };
  "GET /api/search?folder=": { res: SearchResult };
  "GET /api/sessions": { res: WatchedSession[] };
  /** 409 { error, needsConfirm: true, warning } when the session runs locally and confirmShutdown is not true. */
  /** A Perch model string creates a new Perch session in the folder (sessionId is not needed); 400 for a folder Perch may not work in. */
  "POST /api/sessions": { body: { sessionId?: string; folder: string; model?: ModelChoice; confirmShutdown?: boolean }; res: WatchedSession };
  "DELETE /api/sessions/:id": { res: { ok: true } };
  "GET /api/sessions/:id/transcript?since=&before=&limit=": { res: TranscriptPage };
  "POST /api/sessions/:id/prompt": { body: { text: string }; res: { ok: true } };
  "POST /api/sessions/:id/interrupt": { res: { ok: true } };
  "POST /api/sessions/:id/model": { body: { model: ModelChoice }; res: WatchedSession };
  "GET /api/sessions/:id/background": { res: BackgroundItem[] };
  "GET /api/sessions/:id/background/:task?offset=": { res: BackgroundOutput };
  "POST /api/sessions/:id/background/:task/stop": { res: { ok: true } };
  "GET /api/sessions/:id/mcp": { res: McpStatusItem[] };
  "POST /api/sessions/:id/sync-to-local": { res: { ok: true; files: number } };
  "GET /api/agents": { res: AgentInfo[] };
  "POST /api/agents/message": { body: { from: string; to: string; message: string }; res: SendMessageResult };
}
