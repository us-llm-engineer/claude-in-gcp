import { useId, useState } from "react";
import { api, errorMessage } from "../api";
import { CLAUDE_MODELS, runtimeOf } from "../contract";
import type { ClaudeModel, WatchedSession } from "../contract";
import { useDaemon } from "../daemon";
import { MODEL_LABELS } from "../format";
import { HOME_HREF, navigateTo } from "../router";
import { ChevronDownIcon } from "../icons";
import { BackgroundPanel } from "../components/BackgroundPanel";
import { McpPanel } from "../components/McpPanel";
import { PromptForm } from "../components/PromptForm";
import { Transcript } from "../components/Transcript";
import { ConfirmDialog } from "../components/ui";
import { AlertNotice, SessionPill } from "../components/SessionAlert";

function isModelChoice(value: string): value is ClaudeModel {
  return CLAUDE_MODELS.some((m) => m === value);
}

export function SessionPage({ sessionId }: { sessionId: string }) {
  const { sessions, sessionsError, reload } = useDaemon();

  if (sessions === null) {
    return sessionsError === null ? (
      <p className="muted">Loading session...</p>
    ) : (
      <div className="card notice" role="alert">
        <p>Could not load sessions: {sessionsError}</p>
        <button type="button" className="button" onClick={reload}>
          Try again
        </button>
      </div>
    );
  }

  const session = sessions.find((s) => s.sessionId === sessionId);
  if (session === undefined) {
    return (
      <section className="card empty-state">
        <h1 className="page-title">Session not found</h1>
        <p>No watched session has the id in this address. It may have been removed.</p>
        <p>
          <a className="button" href={HOME_HREF}>
            Back to sessions
          </a>
        </p>
      </section>
    );
  }

  // Keyed so that switching sessions starts every child (transcript, tasks, prompt) fresh.
  return <SessionView key={session.sessionId} session={session} />;
}

function SessionView({ session }: { session: WatchedSession }) {
  const { upsertSession, removeSession } = useDaemon();
  const modelId = useId();
  const syncStatusId = useId();

  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  async function onModelChange(value: string) {
    if (!isModelChoice(value) || value === session.model) return;
    setModelBusy(true);
    setModelError(null);
    try {
      upsertSession(await api.setModel(session.sessionId, value));
    } catch (err) {
      setModelError(errorMessage(err));
    } finally {
      setModelBusy(false);
    }
  }

  async function onSync() {
    setSyncBusy(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      const res = await api.syncToLocal(session.sessionId);
      setSyncMessage(`Synced ${res.files} ${res.files === 1 ? "file" : "files"} to local.`);
    } catch (err) {
      setSyncError(errorMessage(err));
    } finally {
      setSyncBusy(false);
    }
  }

  async function onRemove() {
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await api.removeSession(session.sessionId);
      navigateTo(HOME_HREF);
      removeSession(session.sessionId);
    } catch (err) {
      setRemoveError(errorMessage(err));
    } finally {
      setRemoveBusy(false);
    }
  }

  const running = session.state === "running";
  const isPerch = runtimeOf(session.model) === "perch";

  return (
    <div className="session-page">
      <section className="card session-head" aria-labelledby="session-title">
        <a className="back-link" href={HOME_HREF}>
          All sessions
        </a>
        <div className="session-head-main">
          <div>
            <h1 id="session-title" className="page-title session-title">
              {session.title || session.sessionId}
            </h1>
            <p className="session-folder">{session.folder}</p>
          </div>
          <SessionPill session={session} />
        </div>

        <AlertNotice alert={session.alert} />
        {session.error !== undefined && session.error.length > 0 && (
          <p className="form-error" role="alert">
            {session.error}
          </p>
        )}

        <div className="session-controls">
          {isPerch ? (
            <div className="field field-inline">
              <span>Model</span>
              <strong>{MODEL_LABELS[session.model]}</strong>
            </div>
          ) : (
          <div className="field field-inline">
            <label htmlFor={modelId}>Model</label>
            <div className="select-wrap">
              <select
                id={modelId}
                value={session.model}
                disabled={modelBusy}
                onChange={(e) => void onModelChange(e.target.value)}
              >
                {CLAUDE_MODELS.map((m) => (
                  <option key={m} value={m}>
                    {MODEL_LABELS[m]}
                  </option>
                ))}
              </select>
              <span className="select-icon" aria-hidden="true">
                <ChevronDownIcon />
              </span>
            </div>
          </div>
          )}

          {!isPerch && (
          <button
            type="button"
            className="button"
            disabled={syncBusy}
            aria-describedby={syncStatusId}
            onClick={() => void onSync()}
          >
            {syncBusy ? "Syncing..." : "Sync to local"}
          </button>
          )}

          <button type="button" className="button button-danger" onClick={() => setRemoveOpen(true)}>
            Remove
          </button>
        </div>

        <div id={syncStatusId} className="status-line">
          {modelError !== null && (
            <p className="form-error" role="alert">
              Model: {modelError}
            </p>
          )}
          {syncError !== null && (
            <p className="form-error" role="alert">
              Sync: {syncError}
            </p>
          )}
          {syncMessage !== null && <p className="form-ok" role="status">{syncMessage}</p>}
        </div>
      </section>

      <div className="session-layout">
        <div className="session-main">
          <Transcript sessionId={session.sessionId} />
          <PromptForm sessionId={session.sessionId} running={running} />
        </div>
        <aside className="session-side" aria-label="Background tasks and MCP servers">
          <BackgroundPanel sessionId={session.sessionId} />
          <McpPanel sessionId={session.sessionId} state={session.state} />
        </aside>
      </div>

      {removeOpen && (
        <ConfirmDialog
          title="Remove this session?"
          message="The session stops being watched and no longer appears on the sessions page."
          confirmLabel="Remove"
          busy={removeBusy}
          error={removeError}
          danger
          onConfirm={() => void onRemove()}
          onCancel={() => {
            setRemoveOpen(false);
            setRemoveError(null);
          }}
        />
      )}
    </div>
  );
}
