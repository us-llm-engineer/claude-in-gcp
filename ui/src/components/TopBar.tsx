import { useState } from "react";
import { useDaemon } from "../daemon";
import { api } from "../api";
import type { DaemonStatus } from "../contract";
import { HOME_HREF } from "../router";
import { VM_STATE_LABELS, vmStateTone } from "../format";
import type { Tone } from "../format";
import { Pill } from "./ui";
import { MagnifierIcon } from "../icons";
import { SearchDialog } from "./SearchDialog";
import { VmMenu } from "./VmMenu";

function syncTone(state: DaemonStatus["sync"]["state"]): Tone {
  switch (state) {
    case "ok":
      return "good";
    case "conflicts":
      return "warn";
    case "down":
      return "bad";
    case "off":
      return "muted";
  }
}

function VmChip({ status }: { status: DaemonStatus }) {
  const tone: Tone = status.link === "down" ? "bad" : vmStateTone(status.vm.state);
  const compute = status.vm.compute ?? "no size set";
  return (
    <Pill tone={tone} title={`VM ${status.vm.name} in ${status.vm.zone}`}>
      VM {VM_STATE_LABELS[status.vm.state]} · {compute} · link {status.link}
    </Pill>
  );
}

/** The hover text as plain bullets: what the state means, which folders are compared, and (for conflicts) a full log entry per path. */
function SyncDetail({ status }: { status: DaemonStatus }) {
  const { sync } = status;
  const items = sync.items ?? [];
  const folders = sync.folders ?? [];
  const hidden = sync.conflicts - items.length;
  return (
    <span className="sync-detail" role="tooltip" id="sync-detail">
      {sync.state === "ok" && <strong>Sync ok: this computer and the cloud VM are in step.</strong>}
      {sync.state === "off" && <strong>Sync off: no folder is being synced.</strong>}
      {sync.state === "down" && <strong>Sync is down: files are not moving.</strong>}
      {sync.state === "conflicts" && (
        <strong>
          {sync.conflicts === 1 ? "1 file is in conflict" : `${sync.conflicts} files are in conflict`}: the same path was changed on both sides, so nothing was copied.
        </strong>
      )}
      {sync.state === "down" && sync.detail && (
        <ul>
          <li>Reason: {sync.detail}</li>
        </ul>
      )}
      {sync.state === "off" && sync.detail && (
        <ul>
          <li>Reason: {sync.detail}</li>
        </ul>
      )}
      {folders.length > 0 && (
        <>
          <h4>Folders compared</h4>
          <ul>
            {folders.map((f) => (
              <li key={f.session}>
                <span>This computer: </span>
                <code>{f.local}</code>
                <br />
                <span>Cloud VM: </span>
                <code>{f.cloud}</code>
              </li>
            ))}
          </ul>
        </>
      )}
      {items.length > 0 && (
        <>
          <h4>What happened, per file</h4>
          {items.map((item, i) => (
            <div className="sync-entry" key={`${item.session}:${item.path}`}>
              <div>
                {i + 1}. <code>{item.path}</code>
              </div>
              <ul>
                <li>On this computer: {item.local}.</li>
                <li>On the cloud VM: {item.cloud}.</li>
                <li>Neither version was copied over the other, because both changed after the last common version.</li>
              </ul>
            </div>
          ))}
          {hidden > 0 && <p>…and {hidden} more files in conflict (the first {items.length} are listed).</p>}
          <h4>How to clear it</h4>
          <ul>
            <li>Decide which copy to keep.</li>
            <li>Delete the other copy, or overwrite it with the one you keep.</li>
            <li>The next sync cycle clears the conflict by itself.</li>
          </ul>
        </>
      )}
    </span>
  );
}

function SyncChip({ status }: { status: DaemonStatus }) {
  const { sync } = status;
  let text: string;
  switch (sync.state) {
    case "ok":
      text = "Sync ok";
      break;
    case "conflicts":
      text = `Sync: ${sync.conflicts} ${sync.conflicts === 1 ? "conflict" : "conflicts"}`;
      break;
    case "down":
      text = "Sync down";
      break;
    case "off":
      text = "Sync off";
      break;
  }
  return (
    <span className="sync-chip" tabIndex={0} aria-describedby="sync-detail">
      <Pill tone={syncTone(sync.state)}>{text}</Pill>
      <SyncDetail status={status} />
    </span>
  );
}

export function TopBar() {
  const { status, statusError, socket } = useDaemon();
  const [searchOpen, setSearchOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  async function syncNow() {
    setSyncing(true);
    setSyncError(null);
    try {
      await api.sync();
    } catch (e) {
      setSyncError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <header className="topbar">
      <div className="topbar-row">
        <a className="brand" href={HOME_HREF}>
          Claude in GCP
        </a>
        <div className="topbar-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="Search for a session by folder"
            title="Search for a session by folder"
            onClick={() => setSearchOpen(true)}
          >
            <MagnifierIcon />
          </button>
          <button
            type="button"
            className="sync-button"
            onClick={() => void syncNow()}
            disabled={syncing}
            title="Read the VM, reconnect the link and restore the file sync: three tries, then it pauses again"
          >
            {syncing ? "Syncing…" : "Sync"}
          </button>
          <VmMenu status={status} />
        </div>
      </div>

      <div className="chips" aria-label="Daemon status">
        {status !== null ? (
          <>
            <VmChip status={status} />
            <SyncChip status={status} />
          </>
        ) : statusError !== null ? (
          <Pill tone="bad" title={statusError}>
            Daemon unreachable
          </Pill>
        ) : (
          <Pill tone="muted">Loading status</Pill>
        )}
        {status?.retry?.paused && (
          <Pill tone="bad" title={status.retry.reason ?? undefined}>
            Paused after 3 failed tries: press Sync
          </Pill>
        )}
        {syncError !== null && <Pill tone="bad" title={syncError}>Sync failed</Pill>}
        {socket.state !== "open" && (
          <Pill tone="warn">{socket.state === "connecting" ? "Connecting live updates" : "Live updates reconnecting"}</Pill>
        )}
      </div>

      {searchOpen && <SearchDialog onDismiss={() => setSearchOpen(false)} />}
    </header>
  );
}
