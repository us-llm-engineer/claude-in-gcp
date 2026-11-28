// The daemon: one local process on 127.0.0.1:18020 serving the web UI, the REST API, live events and the MCP endpoint.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify from "fastify";
import { CONFIG, ROOT } from "./config.js";
import { buildMcp } from "./mcp.js";
import { registerAuth } from "./oauth.js";
import { ApiError, Service } from "./service.js";
import { reloadRules } from "./comm.js";

const svc = new Service();
const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });

app.setErrorHandler((e: any, _req, reply) => {
  if (e instanceof ApiError) return reply.code(e.status).send({ error: e.message, ...e.extra });
  reply.code(e.statusCode && e.statusCode < 600 ? e.statusCode : 500).send({ error: String(e.message ?? e) });
});

// Only this computer's browser and tools may use the daemon: a page on another origin cannot drive a session.
app.addHook("onRequest", async (req, reply) => {
  const origin = req.headers.origin;
  if (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return reply.code(403).send({ error: "forbidden origin" });
});

type P = { Params: { id: string; task: string }; Querystring: Record<string, string>; Body: Record<string, any> };

await app.register(fastifyWebsocket);
await app.register(async (r) => {
  r.get("/ws", { websocket: true }, (socket) => {
    const send = (e: unknown) => socket.send(JSON.stringify(e));
    send({ type: "status", status: svc.status() });
    send({ type: "sessions", sessions: svc.list() });
    const off = svc.subscribe(send);
    socket.on("close", off);
  });
});

app.get("/api/status", async () => svc.status());
app.get("/api/git-gate", async () => svc.gateStatus());
app.post("/api/git-gate/enable", async () => svc.gateSet(true));
app.post("/api/git-gate/disable", async () => svc.gateSet(false));
app.get<P>("/api/debug", async (q) => ({ lines: await svc.debugLog(q.query.source === "cloud" ? "cloud" : "local", Number(q.query.lines ?? 200)) }));
app.post<P>("/api/vm/start", async (q) => svc.startVm(q.body.compute, q.body.force));
app.post("/api/vm/stop", async () => svc.stopVm());
app.post("/api/sync", async () => svc.syncNow());
app.post("/api/vm/redeploy", async (req) => svc.redeploy((req.query as { full?: string }).full === "1", (req.query as { force?: string }).force === "1"));
app.get<P>("/api/search", async (q) => {
  try { return svc.search(q.query.folder ?? ""); }
  catch (e) { throw new ApiError(400, String((e as Error).message)); }
});
app.get("/api/sessions", async () => svc.list());
app.post<P>("/api/sessions", async (q) => svc.watch(q.body.sessionId, q.body.folder, q.body.model, q.body.confirmShutdown === true));
app.delete<P>("/api/sessions/:id", async (q) => { await svc.unwatch(q.params.id); return { ok: true }; });
app.get<P>("/api/sessions/:id/transcript", async (q) => svc.transcript(q.params.id, Number(q.query.since ?? 0), q.query.before === undefined ? undefined : Number(q.query.before), q.query.limit === undefined ? undefined : Number(q.query.limit)));
app.post<P>("/api/sessions/:id/prompt", async (q) => svc.prompt(q.params.id, String(q.body.text)));
app.post<P>("/api/sessions/:id/interrupt", async (q) => svc.interrupt(q.params.id));
app.post<P>("/api/sessions/:id/model", async (q) => svc.setModel(q.params.id, q.body.model));
app.get<P>("/api/sessions/:id/background", async (q) => svc.background(q.params.id));
app.get<P>("/api/sessions/:id/background/:task", async (q) => svc.backgroundOutput(q.params.id, q.params.task, Number(q.query.offset ?? 0)));
app.post<P>("/api/sessions/:id/background/:task/stop", async (q) => svc.stopBackground(q.params.id, q.params.task));
app.get<P>("/api/sessions/:id/mcp", async (q) => svc.mcpStatus(q.params.id));
app.post<P>("/api/sessions/:id/sync-to-local", async (q) => svc.syncToLocal(q.params.id));
app.get("/api/agents", async () => svc.agents());
// The Workflow server asks for a reload after it invites a cloud session: the answer proves this daemon knows the Communication rules.
app.post("/api/comm/reload", async () => reloadRules());
app.post<P>("/api/agents/message", async (q) => svc.sendMessage(q.body.from ?? null, q.body.to, q.body.message));

// Authenticate: OAuth endpoints whose authorize page rotates the OpenCode Go key into the cloud (oauth.ts). /mcp itself stays open on loopback.
registerAuth(app);

app.post<P>("/mcp", async (req, reply) => {
  reply.hijack();
  const server = buildMcp(svc);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  reply.raw.on("close", () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req.raw, reply.raw, req.body);
});
for (const method of ["GET", "DELETE"] as const) {
  app.route({ method, url: "/mcp", handler: async (_q, reply) => reply.code(405).send({ error: "this MCP endpoint is stateless" }) });
}

// The Web UI source and its build live outside ~/.claude/mcp-servers.
const ui = process.env.CGCP_UI_DIST ?? path.join(os.homedir(), ".claude", "local-platform", "claude-in-gcp-ui", "dist");
if (fs.existsSync(ui)) await app.register(fastifyStatic, { root: ui });

await svc.start();
await app.listen({ port: CONFIG.port, host: "127.0.0.1" });
console.error(`claude-in-gcp on http://localhost:${CONFIG.port}`);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => { void svc.stop().finally(() => process.exit(0)); });
}
