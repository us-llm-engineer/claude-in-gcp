// A mock daemon for the web UI: serves ui/dist and the daemon's REST routes and /ws event stream (src/shared/protocol.ts) with sample data,
// so the UI can be run and looked at with no VM, no sessions and no accounts. Everything in it is invented.
//
//   cd ui && npm ci && npm run build && node mock/server.mjs          # then open http://localhost:18020
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "..", "dist");
const PORT = Number(process.env.MOCK_PORT ?? 18020);
const T0 = Date.now();
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const MIN = 60_000;

// ---------------------------------------------------------------- state
const status = {
  vm: { state: "running", name: "agent-vm", compute: "ec2-medium", zone: "us-central1-a" },
  link: "up",
  sync: {
    state: "conflicts", conflicts: 1,
    detail: "1 path changed on both sides since the last sync",
    items: [{ session: "5b2f7d10-1111-4c0a-9e00-000000000001", path: "src/webhooks/retry.ts", local: "edited the file (content changed: 537d012 → 8bc5128)", cloud: "edited the file (content changed: 537d012 → 1fe09aa)" }],
    folders: [
      { session: "5b2f7d10-1111-4c0a-9e00-000000000001", local: "/home/you/shop-api", cloud: "/home/user/shop-api" },
      { session: "6c3a8e21-2222-4d1b-8f11-000000000002", local: "/home/you/docs-site", cloud: "/home/user/docs-site" },
    ],
  },
};

const sessions = [
  { sessionId: "5b2f7d10-1111-4c0a-9e00-000000000001", folder: "/home/you/shop-api", title: "Retry failed webhooks with backoff", model: "opus", state: "running", addedAt: iso(95 * MIN), lastActivity: iso(20_000), readGate: true },
  { sessionId: "6c3a8e21-2222-4d1b-8f11-000000000002", folder: "/home/you/docs-site", title: "Write the migration guide", model: "sonnet", state: "idle", addedAt: iso(300 * MIN), lastActivity: iso(41 * MIN), readGate: true },
  { sessionId: "7d4b9f32-3333-4e2c-9a22-000000000003", folder: "/home/you/ledger", title: "Fix the flaky rounding test", model: "opus", state: "error", addedAt: iso(600 * MIN), lastActivity: iso(12 * MIN), readGate: true,
    alert: { kind: "usage_limit", message: "5-hour usage limit reached", at: iso(12 * MIN), resetsAt: new Date(Date.now() + 2 * 3600_000 + 14 * MIN).toISOString() } },
  { sessionId: "8e5ca043-4444-4f3d-8b33-000000000004", folder: "/home/you/tools", title: "Audit the dependency tree", model: "perch-deepseek-flash", state: "running", addedAt: iso(40 * MIN), lastActivity: iso(5_000), thread: "t-demo-1" },
  { sessionId: "9f6db154-5555-403e-9c44-000000000005", folder: "/home/you/queue-spike", title: "Spike: queue backpressure", model: "haiku", state: "stopped", addedAt: iso(2000 * MIN), lastActivity: iso(1500 * MIN) },
];
const S1 = sessions[0].sessionId;

const ev = (seq, msAgo, role, extra) => ({ seq, ts: iso(msAgo), role, ...extra });
const transcripts = new Map();
transcripts.set(S1, [
  ev(1, 88 * MIN, "user", { text: "Failed webhook deliveries are dropped on the first error. Retry them with exponential backoff, capped at five attempts, and keep the order per endpoint." }),
  ev(2, 87 * MIN, "assistant", { text: "I'll start by finding where deliveries are sent and how failures are handled." }),
  ev(3, 87 * MIN, "tool_use", { toolName: "Grep", toolUseId: "tu1", toolInput: { pattern: "deliver\\(", path: "src" } }),
  ev(4, 87 * MIN, "tool_result", { toolUseId: "tu1", text: "src/webhooks/deliver.ts:18:export async function deliver(hook: Hook, body: Payload) {\nsrc/webhooks/queue.ts:41:    await deliver(next.hook, next.body);\nsrc/webhooks/retry.ts:9:// TODO: retry on failure" }),
  ev(5, 86 * MIN, "tool_use", { toolName: "Read", toolUseId: "tu2", toolInput: { file_path: "src/webhooks/queue.ts" } }),
  ev(6, 86 * MIN, "tool_result", { toolUseId: "tu2", text: "  35  export async function drain(endpoint: string) {\n  36    const q = queues.get(endpoint) ?? [];\n  41    await deliver(next.hook, next.body);   // a thrown error here drops the item\n  42    q.shift();" }),
  ev(7, 85 * MIN, "assistant", { text: "A thrown error in `drain` drops the item because `q.shift()` runs after the `await`. I'll keep the item at the head of its endpoint's queue, count attempts on it, and schedule the next try with a delay of `2^attempt` seconds plus jitter. Order per endpoint is preserved because nothing behind the head is sent while it waits." }),
  ev(8, 84 * MIN, "tool_use", { toolName: "Edit", toolUseId: "tu3", toolInput: { file_path: "src/webhooks/retry.ts", old_string: "// TODO: retry on failure", new_string: "export const MAX_ATTEMPTS = 5;\nexport const delayMs = (attempt: number) => 1000 * 2 ** attempt + Math.floor(Math.random() * 250);" } }),
  ev(9, 84 * MIN, "tool_result", { toolUseId: "tu3", text: "The file src/webhooks/retry.ts has been updated." }),
  ev(10, 80 * MIN, "tool_use", { toolName: "Edit", toolUseId: "tu4", toolInput: { file_path: "src/webhooks/queue.ts", old_string: "await deliver(next.hook, next.body);\n    q.shift();", new_string: "try { await deliver(next.hook, next.body); q.shift(); }\n    catch { next.attempts = (next.attempts ?? 0) + 1; if (next.attempts >= MAX_ATTEMPTS) { q.shift(); deadLetter(next); } else await sleep(delayMs(next.attempts)); }" } }),
  ev(11, 80 * MIN, "tool_result", { toolUseId: "tu4", text: "The file src/webhooks/queue.ts has been updated." }),
  ev(12, 70 * MIN, "assistant", { text: "Now a test for the three cases: a delivery that succeeds on the third try, one that exhausts five attempts and is dead-lettered, and two endpoints that must not block each other." }),
  ev(13, 62 * MIN, "tool_use", { toolName: "Bash", toolUseId: "tu5", toolInput: { command: "npm test -- webhooks", description: "Run the webhook tests" } }),
  ev(14, 61 * MIN, "tool_result", { toolUseId: "tu5", text: " PASS  src/webhooks/queue.test.ts\n  ✓ delivers in order per endpoint (14 ms)\n  ✓ retries with backoff and succeeds on the third try (31 ms)\n  ✓ dead-letters after five attempts (22 ms)\n  ✓ one slow endpoint does not block another (18 ms)\n\nTests: 4 passed, 4 total" }),
  ev(15, 20 * MIN, "assistant", { text: "All four pass. I'll leave the watcher running in the background and check the dead-letter log while the integration tests run." }),
]);
// lines the mock "model" adds one by one while the page is open
const script = [
  { role: "tool_use", toolName: "Bash", toolInput: { command: "npm run test:integration -- --grep webhook", description: "Integration tests for webhooks" } },
  { role: "tool_result", text: " PASS  test/integration/webhook-retry.spec.ts\n  ✓ retries a 503 three times, then delivers (3.1 s)\n  ✓ stops at five attempts and writes the dead letter (7.9 s)" },
  { role: "assistant", text: "The integration tests agree with the unit tests: a 503 is retried with growing delays and the fifth failure goes to the dead-letter log. One path still differs between this folder and the cloud copy (`src/webhooks/retry.ts`); the sync panel lists it." },
];
let scriptAt = 0;

const background = new Map();
background.set(S1, [
  { taskId: "bg-test", kind: "shell", description: "npm test -- --watch", status: "running", sizeBytes: 0, updatedAt: iso(2000) },
  { taskId: "bg-log", kind: "monitor", description: "tail -f logs/webhook.log", status: "running", sizeBytes: 0, updatedAt: iso(1000) },
  { taskId: "bg-explore", kind: "agent", description: "Find every call site of deliver()", status: "completed", sizeBytes: 1840, updatedAt: iso(50 * MIN) },
]);
const E = "\x1b[";
const outputs = {
  "bg-test": (n) => {
    const lines = [`${E}2m> shop-api@1.4.0 test${E}0m`, `${E}2m> vitest --watch${E}0m`, "", ` ${E}32m✓${E}0m src/webhooks/queue.test.ts ${E}2m(4 tests)${E}0m 85ms`, ` ${E}32m✓${E}0m src/webhooks/deliver.test.ts ${E}2m(6 tests)${E}0m 41ms`, ` ${E}32m✓${E}0m src/payments/refund.test.ts ${E}2m(9 tests)${E}0m 120ms`, ` ${E}32m✓${E}0m src/orders/total.test.ts ${E}2m(12 tests)${E}0m 64ms`, "", `${E}1m${E}32m Test Files ${E}0m 4 passed ${E}2m(4)${E}0m`, `${E}1m${E}32m      Tests ${E}0m 31 passed ${E}2m(31)${E}0m`, "", `${E}2m Waiting for file changes...${E}0m`, `${E}2m press h to show help, press q to quit${E}0m`];
    return lines.slice(0, Math.min(lines.length, 2 + n)).join("\n") + "\n";
  },
  "bg-log": (n) => {
    const out = [];
    for (let i = 0; i < 4 + n; i++) {
      const t = new Date(T0 - 60_000 + i * 4000).toISOString().slice(11, 19);
      out.push(i % 5 === 3 ? `${E}33m${t} WARN ${E}0m endpoint=https://hooks.example.org/a status=503 attempt=${1 + (i % 3)} next_in=${2 ** (1 + (i % 3))}s` : `${E}2m${t}${E}0m ${E}36mINFO ${E}0m delivered id=evt_${1000 + i} endpoint=https://hooks.example.org/b ms=${40 + (i * 7) % 60}`);
    }
    return out.join("\n") + "\n";
  },
  "bg-explore": () => "Found 3 call sites of deliver():\n  src/webhooks/queue.ts:41   (the drain loop)\n  src/webhooks/replay.ts:22  (manual replay)\n  test/helpers/fake-endpoint.ts:12\n",
};
const mcp = new Map();
mcp.set(S1, [{ name: "manage_workflow", status: "connected" }, { name: "manage_workflow_graph", status: "connected" }, { name: "system-of-references", status: "connected" }, { name: "claude-in-gcp", status: "connected" }, { name: "ledger-db", status: "failed" }]);
const search = [
  { sessionId: "a1b2c3d4-6666-4a1f-8d55-000000000006", title: "Add an idempotency key to refunds", lastActivity: iso(3 * 3600_000), runningLocally: true, watched: false },
  { sessionId: "b2c3d4e5-7777-4b2a-9e66-000000000007", title: "Why is the order total off by a cent?", lastActivity: iso(26 * 3600_000), runningLocally: false, watched: false },
  { sessionId: S1, title: "Retry failed webhooks with backoff", lastActivity: iso(20_000), runningLocally: false, watched: true },
];

// ---------------------------------------------------------------- plumbing
const clients = new Set();
const send = (e) => { const s = JSON.stringify(e); for (const c of clients) if (c.readyState === 1) c.send(s); };
const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((ok) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => ok(b ? JSON.parse(b) : {})); });
const find = (id) => sessions.find((s) => s.sessionId === id);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  if (!p.startsWith("/api/")) {
    const f = path.join(DIST, p === "/" ? "index.html" : p);
    if (!f.startsWith(DIST) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(f)] ?? "application/octet-stream" }); fs.createReadStream(f).pipe(res); return;
  }
  const m = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/.exec(p);
  try {
    if (p === "/api/status") return json(res, 200, status);
    if (p === "/api/vm/start" && req.method === "POST") { const b = await readBody(req); status.vm = { ...status.vm, state: "running", compute: b.compute }; status.link = "up"; send({ type: "status", status }); return json(res, 200, status); }
    if (p === "/api/vm/stop" && req.method === "POST") { status.vm = { ...status.vm, state: "stopped" }; status.link = "down"; send({ type: "status", status }); return json(res, 200, status); }
    if (p === "/api/sync" && req.method === "POST") { status.sync = { ...status.sync, state: "ok", conflicts: 0, items: [], detail: undefined }; send({ type: "status", status }); return json(res, 200, status); }
    if (p === "/api/search") return json(res, 200, { folder: url.searchParams.get("folder") ?? "", sessions: search });
    if (p === "/api/sessions" && req.method === "GET") return json(res, 200, sessions);
    if (p === "/api/sessions" && req.method === "POST") {
      const b = await readBody(req);
      const s = { sessionId: b.sessionId ?? `c0ffee00-0000-4000-8000-${String(Date.now()).slice(-12)}`, folder: b.folder, title: "New session", model: b.model ?? "sonnet", state: "starting", addedAt: iso(0), lastActivity: null };
      sessions.unshift(s); send({ type: "sessions", sessions }); setTimeout(() => { s.state = "idle"; send({ type: "sessions", sessions }); }, 1500); return json(res, 200, s);
    }
    if (m) {
      const id = decodeURIComponent(m[1]), rest = m[2] ?? "", s = find(id);
      if (!s) return json(res, 404, { error: "no such session" });
      if (rest === "" && req.method === "DELETE") { sessions.splice(sessions.indexOf(s), 1); send({ type: "sessions", sessions }); return json(res, 200, { ok: true }); }
      if (rest === "transcript") {
        const all = transcripts.get(id) ?? [], since = Number(url.searchParams.get("since") ?? 0), limit = Number(url.searchParams.get("limit") ?? 200);
        const events = all.filter((e) => e.seq > since).slice(-limit);
        return json(res, 200, { events, next: all.length ? all[all.length - 1].seq : since, epoch: "e1", hasOlder: false });
      }
      if (rest === "prompt" && req.method === "POST") {
        const b = await readBody(req), list = transcripts.get(id) ?? []; transcripts.set(id, list);
        const u = ev(list.length + 1, 0, "user", { text: b.text }); list.push(u); send({ type: "transcript", sessionId: id, events: [u], epoch: "e1" });
        s.state = "running"; send({ type: "sessions", sessions });
        setTimeout(() => { const a = ev(list.length + 1, 0, "assistant", { text: "Understood. I'll look at that next and report back here." }); list.push(a); send({ type: "transcript", sessionId: id, events: [a], epoch: "e1" }); }, 1800);
        return json(res, 200, { ok: true });
      }
      if (rest === "interrupt" && req.method === "POST") { s.state = "idle"; send({ type: "sessions", sessions }); return json(res, 200, { ok: true }); }
      if (rest === "model" && req.method === "POST") { const b = await readBody(req); s.model = b.model; send({ type: "sessions", sessions }); return json(res, 200, s); }
      if (rest === "sync-to-local" && req.method === "POST") return json(res, 200, { ok: true, files: 14 });
      if (rest === "background") return json(res, 200, background.get(id) ?? []);
      const bg = /^background\/([^/]+)(\/stop)?$/.exec(rest);
      if (bg) {
        const task = decodeURIComponent(bg[1]);
        if (bg[2]) { const it = (background.get(id) ?? []).find((x) => x.taskId === task); if (it) it.status = "stopped"; send({ type: "background", sessionId: id, items: background.get(id) ?? [] }); return json(res, 200, { ok: true }); }
        const offset = Number(url.searchParams.get("offset") ?? 0), n = Math.floor((Date.now() - T0) / 2000);
        const full = (outputs[task] ?? (() => ""))(n), text = full.slice(offset);
        const it = (background.get(id) ?? []).find((x) => x.taskId === task);
        return json(res, 200, { taskId: task, text, next: full.length, eof: it?.status !== "running" });
      }
      if (rest === "mcp") return json(res, 200, mcp.get(id) ?? []);
    }
    if (p === "/api/agents") return json(res, 200, []);
    return json(res, 404, { error: "not found" });
  } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }); }
});

const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws) => { clients.add(ws); ws.on("close", () => clients.delete(ws)); ws.send(JSON.stringify({ type: "status", status })); ws.send(JSON.stringify({ type: "sessions", sessions })); });
// the running session keeps working while the page is open
setInterval(() => {
  if (scriptAt >= script.length) return;
  const list = transcripts.get(S1) ?? [], e = { seq: list.length + 1, ts: iso(0), ...script[scriptAt++] };
  list.push(e); find(S1).lastActivity = iso(0); send({ type: "transcript", sessionId: S1, events: [e], epoch: "e1" }); send({ type: "sessions", sessions });
}, 9000);
setInterval(() => send({ type: "background", sessionId: S1, items: background.get(S1) }), 4000);

server.listen(PORT, "127.0.0.1", () => console.log(`mock daemon on http://127.0.0.1:${PORT}  (UI from ${DIST})`));
