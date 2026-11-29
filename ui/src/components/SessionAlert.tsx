// What is wrong with a session, shown wherever its state is: a usage limit, an API error, a lost connection.
import { useDaemon } from "../daemon";
import { ALERT_LABELS, alertTone, formatClock, SESSION_STATE_LABELS, sessionStateTone } from "../format";
import type { SessionAlert, WatchedSession } from "../contract";
import { Pill } from "./ui";

export function SessionPill({ session }: { session: WatchedSession }) {
  const { status } = useDaemon();
  // With the link down, the last known state may be long out of date: "Running" would be a guess.
  if (status?.link === "down") return <Pill tone="warn">Not connected</Pill>;
  if (session.alert) return <Pill tone={alertTone(session.alert.kind)}>{ALERT_LABELS[session.alert.kind]}</Pill>;
  return <Pill tone={sessionStateTone(session.state)}>{SESSION_STATE_LABELS[session.state]}</Pill>;
}

export function AlertNotice({ alert }: { alert: SessionAlert | undefined }) {
  if (!alert) return null;
  return (
    <p className={`msg-alert msg-alert-${alertTone(alert.kind)}`} role="alert">
      <strong>{ALERT_LABELS[alert.kind]}</strong> {alert.message}
      {alert.resetsAt && ` · resets ${formatClock(alert.resetsAt)}`} <time dateTime={alert.at}>(since {formatClock(alert.at)})</time>
    </p>
  );
}
