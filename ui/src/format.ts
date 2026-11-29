import type { AlertKind, BackgroundKind, BackgroundItem, ModelChoice, SessionState, VmState } from "./contract";

const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** "just now", "5 minutes ago", "yesterday", or a local date for older times. */
export function formatRelative(iso: string | null | undefined, now: number): string {
  if (!iso) return "no activity yet";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "unknown time";
  const diffSec = Math.round((t - now) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 45) return "just now";
  if (abs < 3600) return relativeFormat.format(Math.round(diffSec / 60), "minute");
  if (abs < 86400) return relativeFormat.format(Math.round(diffSec / 3600), "hour");
  if (abs < 86400 * 30) return relativeFormat.format(Math.round(diffSec / 86400), "day");
  return new Date(t).toLocaleDateString();
}

/** Local wall-clock time for a timestamp, e.g. for transcript rows. */
export function formatClock(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleTimeString();
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export const MODEL_LABELS: Record<ModelChoice, string> = {
  haiku: "Haiku",
  sonnet: "Sonnet",
  opus: "Opus",
  "opencode-go": "OpenCode Go",
  "perch-deepseek-flash": "Perch · DeepSeek Flash",
};

export const SESSION_STATE_LABELS: Record<SessionState, string> = {
  starting: "Starting",
  idle: "Idle",
  running: "Running",
  stopped: "Stopped",
  error: "Error",
};

export const VM_STATE_LABELS: Record<VmState, string> = {
  absent: "absent",
  stopped: "stopped",
  starting: "starting",
  running: "running",
  unknown: "unknown",
};

export const BACKGROUND_KIND_LABELS: Record<BackgroundKind, string> = {
  shell: "Shell",
  monitor: "Monitor",
  agent: "Agent",
  unknown: "Task",
};

export type Tone = "good" | "info" | "warn" | "bad" | "muted";

export function sessionStateTone(state: SessionState): Tone {
  switch (state) {
    case "idle":
      return "good";
    case "running":
      return "info";
    case "starting":
      return "warn";
    case "error":
      return "bad";
    case "stopped":
      return "muted";
  }
}

export function vmStateTone(state: VmState): Tone {
  switch (state) {
    case "running":
      return "good";
    case "starting":
    case "unknown":
      return "warn";
    case "stopped":
    case "absent":
      return "muted";
  }
}

export function backgroundStatusTone(status: BackgroundItem["status"]): Tone {
  switch (status) {
    case "running":
      return "info";
    case "completed":
      return "good";
    case "failed":
      return "bad";
    case "stopped":
      return "warn";
    case "unknown":
      return "muted";
  }
}

export const ALERT_LABELS: Record<AlertKind, string> = {
  usage_limit: "Usage limit hit",
  usage_warning: "Near usage limit",
  api_error: "API error",
  connection_error: "Connection error",
};

export function alertTone(kind: AlertKind): Tone {
  return kind === "usage_warning" ? "warn" : "bad";
}
