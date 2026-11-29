import { useEffect } from "react";
import { DaemonProvider, useDaemon } from "./daemon";
import { ALERT_LABELS } from "./format";
import type { AlertKind } from "./contract";

const SHOWN_ALERTS: AlertKind[] = ["usage_limit", "connection_error", "api_error"];
import { HOME_HREF, useRoute } from "./router";
import type { Route } from "./router";
import { HomePage } from "./pages/HomePage";
import { SessionPage } from "./pages/SessionPage";
import { TopBar } from "./components/TopBar";

function renderRoute(route: Route) {
  switch (route.kind) {
    case "home":
      return <HomePage />;
    case "session":
      return <SessionPage key={route.sessionId} sessionId={route.sessionId} />;
    case "unknown":
      return (
        <section className="card empty-state">
          <h1 className="page-title">Page not found</h1>
          <p>
            <a className="button" href={HOME_HREF}>
              Back to sessions
            </a>
          </p>
        </section>
      );
  }
}

function Shell() {
  const route = useRoute();
  const { status, sessions } = useDaemon();
  const routeKey = route.kind === "session" ? `session:${route.sessionId}` : route.kind;

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [routeKey]);

  return (
    <div className="app">
      <TopBar />
      {status !== null && status.link === "down" && (
        <div className="banner" role="alert">
          <strong className="banner-title">VM not connected</strong>
          <p>
            The link to the VM or its agent daemon is down. Hosted sessions reach the model through this link, so their API calls
            fail too, and the states shown here are the last ones known. Actions that reach the VM will fail until the link is back.
          </p>
        </div>
      )}
      {SHOWN_ALERTS.map((kind) => {
        // A single retry is shown on its session; the top of the page is for what stops work.
        const hit = (sessions ?? []).filter((s) => s.alert?.kind === kind && (kind === "usage_limit" || !s.alert.retrying));
        if (hit.length === 0) return null;
        return (
          <div className="banner" role="alert" key={kind}>
            <strong className="banner-title">{ALERT_LABELS[kind]}</strong>
            <p>
              {hit.map((s) => s.title || s.sessionId).join(", ")}: {hit[0]?.alert?.message}
            </p>
          </div>
        );
      })}
      <main className="container" id="main" tabIndex={-1}>
        {renderRoute(route)}
      </main>
    </div>
  );
}

export function App() {
  return (
    <DaemonProvider>
      <Shell />
    </DaemonProvider>
  );
}
