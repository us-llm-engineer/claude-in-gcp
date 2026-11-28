// The MCP gateway: every MCP server configured on this computer, exposed to cloud sessions under its real name through the SSH link.
// The servers run here, so their env, headers and credentials never leave this computer, and browser or desktop tools act on this machine.
import { debug } from "./debug.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { HOME } from "./config.js";
import { runBroker } from "./observe.js";

export interface ServerEntry {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

const norm = (s: string) => s.toLowerCase().replace(/[_\s]+/g, "-");

/** A service has no login session, so WSL's Windows interop needs its socket named; Windows-side MCP servers (Chrome, Power BI) rely on it. */
function withWslInterop(env: Record<string, string>): Record<string, string> {
  if (env.WSL_INTEROP && fs.existsSync(env.WSL_INTEROP)) return env;
  return fs.existsSync("/run/WSL/1_interop") ? { ...env, WSL_INTEROP: "/run/WSL/1_interop" } : env;
}

/** cloud agents never touch the workflow page or its databases. Matched by name and by what the entry runs, so a rename cannot let it through. */
export const isWorkflowUi = (name: string, entry: unknown): boolean =>
  norm(name) === "visualize-work-flow" || /visualize-work-flow|:18640\b/.test(JSON.stringify(entry ?? {}));

/** Pure: the proxied servers. Self and blocked names are out, so a session cannot reach this daemon's own control surface as an ordinary server. */
export function selectServers(config: any, blocked: string[]): ServerEntry[] {
  const out: ServerEntry[] = [];
  for (const [name, e] of Object.entries<any>(config?.mcpServers ?? {})) {
    if (blocked.some((b) => norm(b) === norm(name))) continue;
    if (isWorkflowUi(name, e)) continue;
    if (e.url) out.push({ name, transport: "http", url: e.url, headers: e.headers ?? {} });
    else if (e.command) out.push({ name, transport: "stdio", command: e.command, args: e.args ?? [], env: e.env ?? {} });
  }
  return out;
}

/** Pure: the id the calling session gave this tool call, the same on its own log lines, so one id follows a call across machines. */
export function traceOf(params: { _meta?: Record<string, unknown> }): string | undefined {
  const id = params._meta?.["claudecode/toolUseId"];
  return typeof id === "string" ? id : undefined;
}

export interface BuiltinTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (callerSessionId: string, args: any, trace?: string) => Promise<string>;
}

export const BUILTIN_SERVER = "claude-in-gcp";

/** Tools only a local Claude Code session may call. Cloud sessions reach this daemon only through the gateway, so the gateway never offers or runs them. */
export const LOCAL_ONLY_TOOLS: readonly string[] = ["compact_after_usage_limit"];

export class McpGateway {
  private servers = new Map<string, ServerEntry>();
  private clients = new Map<string, Promise<Client>>();
  private http: http.Server | null = null;

  constructor(private readonly opts: { port: number; token: string; blocked: string[]; builtin: BuiltinTool[]; configFile?: string; unread?: (session: string) => Promise<{ doc: string; uuid: string }[] | null> }) {
    const leaked = opts.builtin.filter((b) => LOCAL_ONLY_TOOLS.includes(b.name)).map((b) => b.name);
    if (leaked.length) throw new Error(`local-only tools must not be offered to cloud sessions: ${leaked.join(", ")}`);
  }

  private reload() {
    const file = this.opts.configFile ?? path.join(HOME, ".claude.json");
    this.servers = new Map(selectServers(JSON.parse(fs.readFileSync(file, "utf8")), [...this.opts.blocked, BUILTIN_SERVER]).map((s) => [s.name, s]));
  }

  names(): string[] {
    this.reload();
    return [...this.servers.keys(), BUILTIN_SERVER];
  }

  private async connect(s: ServerEntry): Promise<Client> {
    const client = new Client({ name: "claude-in-gcp-gateway", version: "0.1.0" });
    const transport = s.transport === "http"
      ? new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers ?? {} } })
      : new StdioClientTransport({ command: s.command!, args: s.args, env: { ...withWslInterop(process.env as Record<string, string>), ...s.env }, stderr: "ignore" });
    const started = Date.now();
    await client.connect(transport, { timeout: 60_000 }).catch((e) => { debug.write("gateway_connect_failed", { server: s.name, ms: Date.now() - started, error: String(e?.message ?? e) }); throw e; });
    debug.write("gateway_connected", { server: s.name, ms: Date.now() - started });
    return client;
  }

  /** key "*" is the shared client used for tool lists; a per-session key starts on the first call, so stateful servers do not collide. */
  private client(name: string, key: string): Promise<Client> {
    const id = `${key}/${name}`;
    if (!this.clients.has(id)) {
      const s = this.servers.get(name);
      if (!s) return Promise.reject(new Error(`unknown MCP server '${name}'`));
      this.clients.set(id, this.connect(s).catch((e) => { this.clients.delete(id); throw e; }));
    }
    return this.clients.get(id)!;
  }

  private build(sessionId: string, name: string): Server {
    const server = new Server({ name, version: "0.1.0" }, { capabilities: { tools: {} } });
    if (name === BUILTIN_SERVER) {
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.opts.builtin.map(({ name: n, description, inputSchema }) => ({ name: n, description, inputSchema })) as any }));
      server.setRequestHandler(CallToolRequestSchema, async (r) => {
        const t = this.opts.builtin.find((b) => b.name === r.params.name);
        if (!t) return { isError: true, content: [{ type: "text", text: `unknown tool ${r.params.name}` }] };
        try { return { content: [{ type: "text", text: await t.call(sessionId, r.params.arguments ?? {}, traceOf(r.params)) }] }; }
        catch (e) { return { isError: true, content: [{ type: "text", text: String((e as Error).message ?? e) }] }; }
      });
      return server;
    }
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const c = await this.client(name, "*");
      return { tools: (await c.listTools()).tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      const started = Date.now();
      const line = { session: sessionId.slice(0, 8), server: name, tool: r.params.name, trace: traceOf(r.params) };
      try {
        const c = await this.client(name, sessionId);
        const out = (await c.callTool({ name: r.params.name, arguments: r.params.arguments ?? {} }, undefined, { timeout: 1_800_000 })) as any;
        debug.write("gateway_call", { ...line, ms: Date.now() - started, ok: !out?.isError });
        return out;
      } catch (e) {
        debug.write("gateway_call", { ...line, ms: Date.now() - started, ok: false, error: String((e as Error).message ?? e) });
        throw e;
      }
    });
    return server;
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const fail = (code: number, msg: string) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ error: msg })); };
    const given = Buffer.from(String(req.headers["x-cgcp-token"] ?? ""));
    const want = Buffer.from(this.opts.token);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return fail(403, "forbidden");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/qr" && req.method === "POST") { // a cloud session's read of the system of references; the broker checks the work-hash
      let raw = "";
      req.on("data", (c) => { if (raw.length < 100_000) raw += c; });
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* refused below */ }
        void runBroker(body).then((r) => { res.writeHead(r.status, { "content-type": "application/json" }); res.end(JSON.stringify(r.json)); });
      });
      return;
    }
    if (url.pathname === "/read-gate" && req.method === "GET") { // the cloud peer's read gate (Sheet 7): the unread assigned references of this session; null = nobody answered, the hook then allows
      const session = url.searchParams.get("session") ?? "";
      if (!/^[A-Za-z0-9._-]{8,80}$/.test(session) || !this.opts.unread) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ unread: null })); }
      void this.opts.unread(session).catch(() => null).then((u) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ unread: u })); });
      return;
    }
    if (url.pathname === "/servers") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(this.names())); }
    const m = url.pathname.match(/^\/mcp\/([^/]+)\/([^/]+)$/);
    if (!m) return fail(404, "not found");
    const [sessionId, name] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
    this.reload();
    if (name !== BUILTIN_SERVER && !this.servers.has(name)) return fail(404, `unknown MCP server '${name}'`);

    if (req.method !== "POST") return fail(405, "this MCP endpoint is stateless");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    // Stateless on purpose: a hosted session holds its connection for days, and this daemon or the SSH link can restart underneath it.
    // Nothing per-connection lives here, so a restart cannot orphan a session. Upstream clients are kept in `clients`.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = this.build(sessionId, name);
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.http = http.createServer((req, res) => {
        this.onRequest(req, res).catch((e) => { if (!res.headersSent) { res.writeHead(500); } res.end(JSON.stringify({ error: String(e.message ?? e) })); });
      });
      this.http.listen(this.opts.port, "127.0.0.1", () => resolve());
    });
  }

  async stop() {
    this.http?.close();
    for (const c of this.clients.values()) { try { await (await c).close(); } catch { /* already gone */ } }
    this.clients.clear();
  }
}
