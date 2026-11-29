import { useId } from "react";
import { api } from "../api";
import { useDaemon } from "../daemon";
import type { Tone } from "../format";
import { useLoader } from "../hooks";
import { Pill } from "./ui";

/** Maps a server-reported MCP status string to a pill colour. Unknown statuses stay neutral. */
export function mcpTone(status: string): Tone {
  const s = status.toLowerCase();
  if (/^(connected|ready|ok|up|running|enabled)$/.test(s)) return "good";
  if (/fail|error|down|disconnect|denied/.test(s)) return "bad";
  if (/auth|pending|need|start|connecting|wait/.test(s)) return "warn";
  return "muted";
}

export function McpPanel({ sessionId, state }: { sessionId: string; state: string }) {
  const { socket } = useDaemon();
  const titleId = useId();
  const list = useLoader(() => api.mcp(sessionId), [sessionId, socket.epoch, state]);

  return (
    <section className="card" aria-labelledby={titleId}>
      <div className="section-head">
        <h2 id={titleId} className="section-title">
          MCP servers
        </h2>
        <button type="button" className="button button-quiet" onClick={list.reload}>
          Refresh
        </button>
      </div>

      {list.error !== null && (
        <p className="form-error" role="alert">
          Could not load MCP servers: {list.error}
        </p>
      )}
      {list.data === null && list.error === null && <p className="muted">Loading servers...</p>}
      {list.data !== null && list.data.length === 0 && <p className="muted">No MCP servers reported.</p>}

      {list.data !== null && list.data.length > 0 && (
        <ul className="mcp-list">
          {list.data.map((server) => (
            <li key={server.name} className="mcp-item">
              <span className="mcp-name">{server.name}</span>
              <Pill tone={mcpTone(server.status)}>{server.status}</Pill>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
