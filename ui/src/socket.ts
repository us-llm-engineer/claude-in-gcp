// One WebSocket to the daemon for the whole app. Reconnects with exponential backoff and bumps an
// epoch on every reconnect so pages know to re-fetch their data.
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { ServerEvent } from "./contract";

export type SocketState = "connecting" | "open" | "closed";

export interface SocketInfo {
  state: SocketState;
  /** Increases each time the socket opens again after a drop or a failed attempt. */
  epoch: number;
}

const EVENT_TYPES: ReadonlySet<string> = new Set(["status", "sessions", "transcript", "background"]);

function isServerEvent(value: unknown): value is ServerEvent {
  return typeof value === "object" && value !== null && EVENT_TYPES.has((value as { type?: unknown }).type as string);
}

const MAX_BACKOFF_MS = 10_000;
const BASE_BACKOFF_MS = 500;

const eventListeners = new Set<(ev: ServerEvent) => void>();
const infoListeners = new Set<() => void>();

let info: SocketInfo = { state: "connecting", epoch: 0 };
let started = false;
let attempts = 0;
// Set when a connection drops or fails, so the next successful open tells pages to re-fetch.
let missedSinceOpen = false;

function setInfo(next: SocketInfo): void {
  info = next;
  infoListeners.forEach((l) => l());
}

function scheduleReconnect(): void {
  const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempts);
  attempts += 1;
  window.setTimeout(connect, delay);
}

function connect(): void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  setInfo({ state: "connecting", epoch: info.epoch });
  const ws = new WebSocket(`${proto}//${window.location.host}/ws`);

  ws.onopen = () => {
    attempts = 0;
    const epoch = missedSinceOpen ? info.epoch + 1 : info.epoch;
    missedSinceOpen = false;
    setInfo({ state: "open", epoch });
  };

  ws.onmessage = (msg: MessageEvent<unknown>) => {
    if (typeof msg.data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (!isServerEvent(parsed)) return;
    eventListeners.forEach((l) => l(parsed));
  };

  // A failed connection fires onerror and then onclose, so reconnecting from onclose covers both.
  ws.onclose = () => {
    missedSinceOpen = true;
    setInfo({ state: "closed", epoch: info.epoch });
    scheduleReconnect();
  };
}

/** Opens the socket once. Safe to call from every mount (React StrictMode mounts twice in development). */
export function startSocket(): void {
  if (started) return;
  started = true;
  connect();
}

/** Subscribes to daemon events for the lifetime of the calling component. */
export function useServerEvents(handler: (ev: ServerEvent) => void): void {
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  });
  useEffect(() => {
    const listener = (ev: ServerEvent) => handlerRef.current(ev);
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }, []);
}

function subscribeInfo(onChange: () => void): () => void {
  infoListeners.add(onChange);
  return () => {
    infoListeners.delete(onChange);
  };
}

/** Current socket state and the reconnect epoch. */
export function useSocketInfo(): SocketInfo {
  return useSyncExternalStore(subscribeInfo, () => info, () => info);
}
