import { useId, useState } from "react";
import { useDaemon } from "../daemon";
import { api, errorMessage } from "../api";
import { navigateTo, sessionHref } from "../router";
import { TABS, loadTab, saveTab, sessionsOf, tabCounts } from "../tabs";
import { formatRelative, MODEL_LABELS } from "../format";
import { useNow } from "../hooks";
import { AlertNotice, SessionPill } from "../components/SessionAlert";
import type { Runtime, WatchedSession } from "../contract";

function SessionCard({ session, now }: { session: WatchedSession; now: number }) {
  return (
    <a className="card session-card" href={sessionHref(session.sessionId)}>
      <div className="session-card-head">
        <h2 className="session-card-title">{session.title || session.sessionId}</h2>
        <SessionPill session={session} />
      </div>
      <p className="session-card-folder">{session.folder}</p>
      <dl className="session-card-meta">
        <div>
          <dt>Model</dt>
          <dd>{MODEL_LABELS[session.model]}</dd>
        </div>
        <div>
          <dt>Last activity</dt>
          <dd>
            <time dateTime={session.lastActivity ?? undefined}>{formatRelative(session.lastActivity, now)}</time>
          </dd>
        </div>
      </dl>
      <AlertNotice alert={session.alert} />
      {session.error !== undefined && session.error.length > 0 && <p className="session-card-error">{session.error}</p>}
    </a>
  );
}

function NewPerchForm() {
  const { reload } = useDaemon();
  const folderId = useId();
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const row = await api.addSession({ folder: folder.trim(), model: "perch-deepseek-flash" });
      reload();
      navigateTo(sessionHref(row.sessionId));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card perch-new" onSubmit={(e) => void onSubmit(e)}>
      <div className="field">
        <label htmlFor={folderId}>Folder for a new Perch session</label>
        <input id={folderId} type="text" value={folder} placeholder="/home/you/project" onChange={(e) => setFolder(e.target.value)} />
      </div>
      <button type="submit" className="button" disabled={busy || folder.trim() === ""}>
        {busy ? "Creating..." : "New Perch session"}
      </button>
      {error !== null && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function HomePage() {
  const { sessions, sessionsError, reload } = useDaemon();
  const now = useNow(30_000);
  const [tab, setTab] = useState<Runtime>(() => loadTab(typeof window === "undefined" ? undefined : window.localStorage));
  const counts = tabCounts(sessions ?? []);
  const shown = sessionsOf(sessions ?? [], tab);
  function pick(next: Runtime) {
    setTab(next);
    saveTab(typeof window === "undefined" ? undefined : window.localStorage, next);
  }

  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title" className="page-title">
        Watched sessions
      </h1>

      <div className="tabs" role="tablist" aria-label="Session type">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls="session-list"
            className={tab === t.id ? "tab tab-active" : "tab"}
            onClick={() => pick(t.id)}
          >
            {t.label} <span className="tab-count">{counts[t.id]}</span>
          </button>
        ))}
      </div>

      {tab === "perch" && <NewPerchForm />}

      {sessions === null && sessionsError === null && <p className="muted">Loading sessions...</p>}

      {sessionsError !== null && (
        <div className="card notice" role="alert">
          <p>Could not load sessions: {sessionsError}</p>
          <button type="button" className="button" onClick={reload}>
            Try again
          </button>
        </div>
      )}

      {sessions !== null && shown.length === 0 && (
        <div className="card empty-state">
          <h2 className="empty-title">{tab === "perch" ? "No Perch sessions yet" : "No sessions are watched yet"}</h2>
          <p>
            {tab === "perch"
              ? "Give a project folder above; Perch runs on this computer with its own binary, not Claude Code."
              : "Use search, the magnifier in the top bar, to look up a session by its folder, then add it to observability."}
          </p>
        </div>
      )}

      {sessions !== null && shown.length > 0 && (
        <ul className="card-grid" id="session-list" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {shown.map((session) => (
            <li key={session.sessionId}>
              <SessionCard session={session} now={now} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
