import { lazy, Suspense, useCallback, useId, useState } from "react";
import { api, errorMessage } from "../api";
import type { BackgroundItem } from "../contract";
import { useDaemon } from "../daemon";
import {
  BACKGROUND_KIND_LABELS,
  backgroundStatusTone,
  formatBytes,
  formatRelative,
} from "../format";
import { useLoader, useNow } from "../hooks";
import { KindIcon } from "../icons";
import { useServerEvents } from "../socket";
import { Pill } from "./ui";

// xterm.js is only needed once a task is opened, so it is loaded on demand.
const TerminalView = lazy(() => import("./TerminalView").then((m) => ({ default: m.TerminalView })));

export function BackgroundPanel({ sessionId }: { sessionId: string }) {
  const { socket } = useDaemon();
  const titleId = useId();
  const now = useNow(30_000);
  const list = useLoader(() => api.background(sessionId), [sessionId, socket.epoch]);
  const { setData } = list;
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useServerEvents(
    useCallback(
      (ev) => {
        if (ev.type === "background" && ev.sessionId === sessionId) setData(ev.items);
      },
      [sessionId, setData],
    ),
  );

  const items: BackgroundItem[] = list.data ?? [];
  const selected = items.find((item) => item.taskId === selectedId) ?? null;

  return (
    <section className="card" aria-labelledby={titleId}>
      <div className="section-head">
        <h2 id={titleId} className="section-title">
          Background
        </h2>
        <button type="button" className="button button-quiet" onClick={list.reload}>
          Refresh
        </button>
      </div>

      {list.error !== null && (
        <p className="form-error" role="alert">
          Could not load background tasks: {list.error}
        </p>
      )}
      {list.data === null && list.error === null && <p className="muted">Loading tasks...</p>}
      {list.data !== null && items.length === 0 && <p className="muted">No background tasks.</p>}

      {items.length > 0 && (
        <ul className="bg-list">
          {items.map((item) => (
            <li key={item.taskId}>
              <button
                type="button"
                className="bg-item"
                aria-pressed={item.taskId === selectedId}
                onClick={() => setSelectedId(item.taskId)}
              >
                <span className="bg-top">
                  <span className="bg-kind">
                    <KindIcon kind={item.kind} size={16} />
                    {BACKGROUND_KIND_LABELS[item.kind]}
                  </span>
                  <Pill tone={backgroundStatusTone(item.status)}>{item.status}</Pill>
                </span>
                <span className="bg-desc">{item.description || item.taskId}</span>
                <span className="bg-meta muted">
                  {formatBytes(item.sizeBytes)} · <time dateTime={item.updatedAt}>{formatRelative(item.updatedAt, now)}</time>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected !== null && (
        <BackgroundViewer
          key={selected.taskId}
          sessionId={sessionId}
          item={selected}
          epoch={socket.epoch}
          onStopped={list.reload}
        />
      )}
    </section>
  );
}

interface ViewerProps {
  sessionId: string;
  item: BackgroundItem;
  epoch: number;
  onStopped: () => void;
}

function BackgroundViewer({ sessionId, item, epoch, onStopped }: ViewerProps) {
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const running = item.status === "running";

  async function stop() {
    setStopping(true);
    setStopError(null);
    try {
      await api.stopBackground(sessionId, item.taskId);
      onStopped();
    } catch (err) {
      setStopError(errorMessage(err));
    } finally {
      setStopping(false);
    }
  }

  return (
    <div className="bg-viewer">
      <div className="bg-viewer-head">
        <h3 className="bg-viewer-title">{item.description || item.taskId}</h3>
        {running && (
          <button type="button" className="button button-danger" disabled={stopping} onClick={() => void stop()}>
            {stopping ? "Stopping..." : "Stop"}
          </button>
        )}
      </div>
      {stopError !== null && (
        <p className="form-error" role="alert">
          Stop failed: {stopError}
        </p>
      )}
      <Suspense fallback={<p className="hint">Loading terminal...</p>}>
        <TerminalView sessionId={sessionId} taskId={item.taskId} running={running} epoch={epoch} />
      </Suspense>
    </div>
  );
}
