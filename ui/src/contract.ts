// The UI side of the daemon contract. Types come from the shared protocol file; nothing is redefined here.
import type {
  AlertKind,
  SessionAlert,
  ApiRoutes,
  AgentInfo,
  BackgroundKind,
  BackgroundItem,
  BackgroundOutput,
  ComputeChoice,
  DaemonStatus,
  McpStatusItem,
  ModelChoice,
  SearchHit,
  SearchResult,
  ServerEvent,
  SessionState,
  TranscriptEvent,
  TranscriptPage,
  VmState,
  WatchedSession,
} from "../../src/shared/protocol";

export type {
  AlertKind,
  SessionAlert,
  ApiRoutes,
  AgentInfo,
  BackgroundKind,
  BackgroundItem,
  BackgroundOutput,
  ComputeChoice,
  DaemonStatus,
  McpStatusItem,
  ModelChoice,
  SearchHit,
  SearchResult,
  ServerEvent,
  SessionState,
  TranscriptEvent,
  TranscriptPage,
  VmState,
  WatchedSession,
};

export { CLAUDE_MODELS, COMPUTE_CHOICES, MODEL_CHOICES, SHUTDOWN_WARNING, runtimeOf } from "../../src/shared/protocol";
export type { ClaudeModel, Runtime } from "../../src/shared/protocol";
