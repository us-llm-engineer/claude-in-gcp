// REST client for the daemon. All URLs are relative, so the UI works from whatever origin serves it.
import type {
  BackgroundItem,
  BackgroundOutput,
  DaemonStatus,
  McpStatusItem,
  ModelChoice,
  SearchResult,
  TranscriptPage,
  WatchedSession,
} from "./contract";

/** Body of a 4xx/5xx response. The daemon always sends `error`; add-session 409s also carry `needsConfirm`. */
export interface ApiErrorBody {
  error?: string;
  needsConfirm?: boolean;
  warning?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: ApiErrorBody;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error ?? `Request failed with status ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { Accept: "application/json" } };
  if (body !== undefined) {
    init.headers = { Accept: "application/json", "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error("Cannot reach the local daemon. Check that it is running on this machine.");
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const errBody: ApiErrorBody = isRecord(parsed) ? (parsed as ApiErrorBody) : {};
    if (errBody.error === undefined) {
      errBody.error = res.statusText ? `${res.status} ${res.statusText}` : `Request failed with status ${res.status}`;
    }
    throw new ApiError(res.status, errBody);
  }

  // The daemon's JSON shapes are fixed by the shared contract; this is the single trust boundary.
  return parsed as T;
}

const enc = encodeURIComponent;

export const api = {
  status: () => call<DaemonStatus>("GET", "/api/status"),

  vmStart: (compute: string) => call<DaemonStatus>("POST", "/api/vm/start", { compute }),
  vmStop: () => call<DaemonStatus>("POST", "/api/vm/stop"),
  /** Three fresh tries for the VM read and the link, then the file sync is restored. */
  sync: () => call<DaemonStatus>("POST", "/api/sync"),

  search: (folder: string) => call<SearchResult>("GET", `/api/search?folder=${enc(folder)}`),

  sessions: () => call<WatchedSession[]>("GET", "/api/sessions"),
  /** With a Perch model string a new Perch session is created in the folder and sessionId is not needed. */
  addSession: (body: { sessionId?: string; folder: string; model?: ModelChoice; confirmShutdown?: boolean }) =>
    call<WatchedSession>("POST", "/api/sessions", body),
  removeSession: (sessionId: string) => call<{ ok: true }>("DELETE", `/api/sessions/${enc(sessionId)}`),

  transcript: (sessionId: string, since: number, page: { before?: number; limit?: number } = {}) =>
    call<TranscriptPage>(
      "GET",
      `/api/sessions/${enc(sessionId)}/transcript?since=${since}${page.before === undefined ? "" : `&before=${page.before}`}${page.limit === undefined ? "" : `&limit=${page.limit}`}`,
    ),
  prompt: (sessionId: string, text: string) =>
    call<{ ok: true }>("POST", `/api/sessions/${enc(sessionId)}/prompt`, { text }),
  interrupt: (sessionId: string) => call<{ ok: true }>("POST", `/api/sessions/${enc(sessionId)}/interrupt`),
  setModel: (sessionId: string, model: ModelChoice) =>
    call<WatchedSession>("POST", `/api/sessions/${enc(sessionId)}/model`, { model }),
  syncToLocal: (sessionId: string) =>
    call<{ ok: true; files: number }>("POST", `/api/sessions/${enc(sessionId)}/sync-to-local`),

  background: (sessionId: string) => call<BackgroundItem[]>("GET", `/api/sessions/${enc(sessionId)}/background`),
  backgroundOutput: (sessionId: string, taskId: string, offset: number) =>
    call<BackgroundOutput>(
      "GET",
      `/api/sessions/${enc(sessionId)}/background/${enc(taskId)}?offset=${offset}`,
    ),
  stopBackground: (sessionId: string, taskId: string) =>
    call<{ ok: true }>("POST", `/api/sessions/${enc(sessionId)}/background/${enc(taskId)}/stop`),

  mcp: (sessionId: string) => call<McpStatusItem[]>("GET", `/api/sessions/${enc(sessionId)}/mcp`),
};

/** Human-readable text for any thrown value, for inline error messages. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong.";
}
