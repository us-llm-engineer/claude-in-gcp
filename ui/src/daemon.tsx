// App-wide daemon state: VM/sync status and the watched sessions. Both are fetched on start and after every
// reconnect, then kept current from "status" and "sessions" WebSocket events.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { api, errorMessage } from "./api";
import type { DaemonStatus, WatchedSession } from "./contract";
import { startSocket, useServerEvents, useSocketInfo } from "./socket";
import type { SocketInfo } from "./socket";

export interface DaemonValue {
  status: DaemonStatus | null;
  statusError: string | null;
  sessions: WatchedSession[] | null;
  sessionsError: string | null;
  socket: SocketInfo;
  setStatus: (status: DaemonStatus) => void;
  upsertSession: (session: WatchedSession) => void;
  removeSession: (sessionId: string) => void;
  /** Re-fetches status and sessions. */
  reload: () => void;
}

const DaemonContext = createContext<DaemonValue | null>(null);

export function DaemonProvider({ children }: { children: ReactNode }) {
  const [status, setStatusState] = useState<DaemonStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<WatchedSession[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const socket = useSocketInfo();

  useEffect(() => {
    startSocket();
  }, []);

  useEffect(() => {
    let alive = true;
    api.status().then(
      (next) => {
        if (!alive) return;
        setStatusState(next);
        setStatusError(null);
      },
      (err: unknown) => {
        if (alive) setStatusError(errorMessage(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [socket.epoch, reloadTick]);

  useEffect(() => {
    let alive = true;
    api.sessions().then(
      (list) => {
        if (!alive) return;
        setSessions(list);
        setSessionsError(null);
      },
      (err: unknown) => {
        if (alive) setSessionsError(errorMessage(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [socket.epoch, reloadTick]);

  useServerEvents(
    useCallback((ev) => {
      if (ev.type === "status") setStatusState(ev.status);
      if (ev.type === "sessions") {
        setSessions(ev.sessions);
        setSessionsError(null);
      }
    }, []),
  );

  const setStatus = useCallback((next: DaemonStatus) => setStatusState(next), []);

  const upsertSession = useCallback((session: WatchedSession) => {
    setSessions((prev) => {
      if (prev === null) return [session];
      const exists = prev.some((s) => s.sessionId === session.sessionId);
      return exists
        ? prev.map((s) => (s.sessionId === session.sessionId ? session : s))
        : [...prev, session];
    });
  }, []);

  const removeSession = useCallback((sessionId: string) => {
    setSessions((prev) => (prev === null ? prev : prev.filter((s) => s.sessionId !== sessionId)));
  }, []);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  const value = useMemo<DaemonValue>(
    () => ({
      status,
      statusError,
      sessions,
      sessionsError,
      socket,
      setStatus,
      upsertSession,
      removeSession,
      reload,
    }),
    [status, statusError, sessions, sessionsError, socket, setStatus, upsertSession, removeSession, reload],
  );

  return <DaemonContext.Provider value={value}>{children}</DaemonContext.Provider>;
}

export function useDaemon(): DaemonValue {
  const value = useContext(DaemonContext);
  if (value === null) throw new Error("useDaemon must be used inside DaemonProvider");
  return value;
}
