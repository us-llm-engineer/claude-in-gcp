// Reaches the claude-science-mcp server (one shared Streamable HTTP MCP, loopback :8765) for the target=claude_science form of the merged tools.
// It authenticates with that server's own internal token for claude-in-gcp (clientId "internal-gcp"), which is the one client that still sees the tools that moved here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { debug } from "./debug.js";

export interface ScienceTarget { projectId: string; frameId: string; toolReminders: string[]; skillReminders: string[] }
export class ScienceError extends Error {}

export const scienceUrl = (): string => process.env.CGCP_SCIENCE_URL ?? "http://127.0.0.1:8765/mcp";
const tokenFile = (): string => process.env.CGCP_SCIENCE_TOKEN_FILE ?? path.join(os.homedir(), ".claude", "mcp-servers", "claude-science-mcp", ".internal-token");

/** One tool call on claude-science-mcp. The server is stateless, so a client is made and closed per call. A tool error comes back as a ScienceError with the server's own text. */
export async function callScience(tool: string, args: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<unknown> {
  const started = Date.now();
  const log = (ok: boolean, error?: string) => debug.write("mcp_science_call", { tool, target: "claude_science", ms: Date.now() - started, ok, ...(error ? { error } : {}) });
  let token: string;
  try { token = fs.readFileSync(tokenFile(), "utf8").trim(); } catch { throw new ScienceError("the claude-science-mcp internal token file cannot be read, so Claude Science is not reachable from here. Is claude-science-mcp installed on this computer?"); }
  const client = new Client({ name: "claude-in-gcp", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(scienceUrl()), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  try {
    try { await client.connect(transport); } catch (e) { throw new ScienceError(`claude-science-mcp did not answer at ${scienceUrl()}: ${(e as Error).message}`); }
    const r = (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: opts.timeoutMs ?? 120_000 })) as { isError?: boolean; content?: { type: string; text?: string }[] };
    const text = (r.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
    if (r.isError) throw new ScienceError(text || `${tool} failed`);
    log(true);
    try { return JSON.parse(text); } catch { return text; }
  } catch (e) { log(false, String((e as Error).message).slice(0, 300)); throw e; } finally { await client.close().catch(() => undefined); }
}
