import { useId, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, errorMessage } from "../api";
import { SHUTDOWN_WARNING } from "../contract";
import type { SearchHit, SearchResult } from "../contract";
import { useDaemon } from "../daemon";
import { formatRelative } from "../format";
import { useNow } from "../hooks";
import { CloseIcon, MagnifierIcon } from "../icons";
import { ConfirmDialog, Modal, Pill } from "./ui";

interface SearchDialogProps {
  onDismiss: () => void;
}

export function SearchDialog({ onDismiss }: SearchDialogProps) {
  const { upsertSession } = useDaemon();
  const titleId = useId();
  const inputId = useId();
  const hintId = useId();
  const now = useNow(30_000);

  const [folderInput, setFolderInput] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [addedIds, setAddedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmHit, setConfirmHit] = useState<SearchHit | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  async function onSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const folder = folderInput.trim();
    if (folder.length === 0) {
      setSearchError("Enter a folder path to search.");
      return;
    }
    setSearching(true);
    setSearchError(null);
    setActionError(null);
    try {
      setResult(await api.search(folder));
    } catch (err) {
      setResult(null);
      setSearchError(errorMessage(err));
    } finally {
      setSearching(false);
    }
  }

  /** Adds a hit. A 409 that asks for confirmation opens the confirmation dialog instead of failing. */
  async function addHit(hit: SearchHit, confirmed: boolean): Promise<void> {
    if (result === null) return;
    const folder = result.folder;
    setBusyId(hit.sessionId);
    if (confirmed) setConfirmError(null);
    else setActionError(null);
    try {
      const session = await api.addSession(
        confirmed
          ? { sessionId: hit.sessionId, folder, confirmShutdown: true }
          : { sessionId: hit.sessionId, folder },
      );
      upsertSession(session);
      setAddedIds((prev) => new Set(prev).add(hit.sessionId));
      setConfirmHit(null);
      onDismiss(); // the session is now on the main page
    } catch (err) {
      const needsConfirm = err instanceof ApiError && err.status === 409 && err.body.needsConfirm === true;
      if (needsConfirm) {
        setConfirmHit(hit);
        setConfirmError(null);
      } else if (confirmed) {
        setConfirmError(errorMessage(err));
      } else {
        setActionError(errorMessage(err));
      }
    } finally {
      setBusyId(null);
    }
  }

  function onAddClick(hit: SearchHit) {
    setActionError(null);
    if (hit.runningLocally) {
      setConfirmError(null);
      setConfirmHit(hit);
      return;
    }
    void addHit(hit, false);
  }

  const confirmBusy = confirmHit !== null && busyId === confirmHit.sessionId;

  return (
    <>
      <Modal titleId={titleId} onDismiss={onDismiss} className="modal-wide">
        <div className="modal-head">
          <h2 id={titleId} className="modal-title">
            <MagnifierIcon size={18} /> Search for a session
          </h2>
          <button type="button" className="icon-button" aria-label="Close search" onClick={onDismiss}>
            <CloseIcon />
          </button>
        </div>

        <form className="search-form" role="search" onSubmit={onSearch}>
          <div className="field">
            <label htmlFor={inputId}>Absolute folder path</label>
            <p id={hintId} className="hint">
              Enter a path that starts with /. Sessions whose transcripts live in that folder are listed.
            </p>
            <div className="search-row">
              <input
                id={inputId}
                data-initial-focus
                type="text"
                value={folderInput}
                onChange={(e) => setFolderInput(e.target.value)}
                aria-describedby={hintId}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
              <button type="submit" className="button button-primary" disabled={searching}>
                {searching ? "Searching..." : "Search"}
              </button>
            </div>
          </div>
        </form>

        {searchError !== null && (
          <p className="form-error" role="alert">
            {searchError}
          </p>
        )}
        {actionError !== null && (
          <p className="form-error" role="alert">
            {actionError}
          </p>
        )}

        {result !== null && result.sessions.length === 0 && (
          <p className="muted">No sessions found in {result.folder}.</p>
        )}

        {result !== null && result.sessions.length > 0 && (
          <ul className="hit-list" aria-label={`Sessions in ${result.folder}`}>
            {result.sessions.map((hit) => {
              const watched = hit.watched || addedIds.has(hit.sessionId);
              return (
                <li key={hit.sessionId} className="hit">
                  <div className="hit-main">
                    <p className="hit-title">{hit.title || hit.sessionId}</p>
                    <p className="hit-meta">
                      <time dateTime={hit.lastActivity}>Last activity {formatRelative(hit.lastActivity, now)}</time>
                      {hit.runningLocally && <Pill tone="info">running locally</Pill>}
                    </p>
                  </div>
                  {watched ? (
                    <button type="button" className="button" disabled>
                      Already in observability
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={busyId !== null}
                      onClick={() => onAddClick(hit)}
                    >
                      {busyId === hit.sessionId ? "Adding..." : "Add to watch"}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Modal>

      {confirmHit !== null && (
        <ConfirmDialog
          title="Add to watch?"
          message={SHUTDOWN_WARNING}
          confirmLabel="Confirm"
          busy={confirmBusy}
          error={confirmError}
          danger
          onConfirm={() => void addHit(confirmHit, true)}
          onCancel={() => {
            setConfirmHit(null);
            setConfirmError(null);
          }}
        />
      )}
    </>
  );
}
