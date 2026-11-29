import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api, errorMessage } from "../api";

const POLL_MS = 2000;

type Phase = "reading" | "following" | "finished";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

interface TerminalViewProps {
  sessionId: string;
  taskId: string;
  running: boolean;
  /** Changes on reconnect; the output is then read again from the start into a fresh terminal. */
  epoch: number;
}

/**
 * Shows a background task's output in xterm.js. It reads from offset 0 in pages (`next` is the next offset)
 * until eof. While the task is running it polls every 2 seconds for more output. ANSI colours are handled by xterm.
 */
export function TerminalView({ sessionId, taskId, running, epoch }: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const runningRef = useRef(running);
  const [phase, setPhase] = useState<Phase>("reading");
  const [streamError, setStreamError] = useState<string | null>(null);

  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;

    const term = new Terminal({
      convertEol: true,
      disableStdin: true,
      cursorBlink: false,
      cols: 80,
      rows: 14,
      scrollback: 5000,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#161615",
        foreground: "#e8e5dc",
        cursor: "#e8e5dc",
      },
    });
    term.open(host);

    let cancelled = false;
    setPhase("reading");
    setStreamError(null);

    async function pump() {
      let offset = 0;
      try {
        for (;;) {
          // Read the status before the fetch: if the task had already ended, this read holds all of its output.
          const wasRunning = runningRef.current;
          const page = await api.backgroundOutput(sessionId, taskId, offset);
          if (cancelled) return;
          if (page.text.length > 0) term.write(page.text);
          offset = page.next;

          if (!page.eof) continue;
          if (!wasRunning) {
            setPhase("finished");
            return;
          }
          setPhase("following");
          await sleep(POLL_MS);
          if (cancelled) return;
        }
      } catch (err) {
        if (!cancelled) setStreamError(errorMessage(err));
      }
    }

    void pump();

    return () => {
      cancelled = true;
      term.dispose();
      host.replaceChildren();
    };
  }, [sessionId, taskId, epoch]);

  const phaseText =
    phase === "reading" ? "Reading output..." : phase === "following" ? "Running: checking for output every 2 seconds." : "Output complete.";

  return (
    <div className="terminal-block">
      <p className="hint" role="status">
        {streamError === null ? phaseText : `Could not read output: ${streamError}`}
      </p>
      <div ref={hostRef} className="terminal-host" role="region" aria-label="Task output" />
    </div>
  );
}
