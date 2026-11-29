// Minimal hash router: "#/" and "#/session/<id>". Session ids are percent-encoded in the hash.
import { useMemo, useSyncExternalStore } from "react";

export type Route =
  | { kind: "home" }
  | { kind: "session"; sessionId: string }
  | { kind: "unknown"; path: string };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "");
  const segments = path.split("/").filter((s) => s.length > 0);

  if (segments.length === 0) return { kind: "home" };

  if (segments[0] === "session" && segments.length === 2) {
    const raw = segments[1] ?? "";
    try {
      const sessionId = decodeURIComponent(raw);
      if (sessionId.length > 0) return { kind: "session", sessionId };
    } catch {
      // Malformed percent-encoding falls through to the unknown route.
    }
  }

  return { kind: "unknown", path };
}

export function sessionHref(sessionId: string): string {
  return `#/session/${encodeURIComponent(sessionId)}`;
}

export const HOME_HREF = "#/";

/** Changes the route. `href` is a hash such as "#/" or the value of sessionHref(). */
export function navigateTo(href: string): void {
  window.location.hash = href;
}

function subscribeHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function currentHash(): string {
  return window.location.hash;
}

/** The current route, updated on every hash change. */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribeHash, currentHash, () => "");
  return useMemo(() => parseRoute(hash), [hash]);
}
