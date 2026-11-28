// "Authenticate" for claude-in-gcp: MCP authorization (OAuth 2.1 + PKCE + dynamic client registration) served by the daemon.
// What authenticating means here: Claude Code opens /authorize in the human's browser. That page rotates the OpenCode Go key into the cloud
// (opencode-key.ts: read OPENCODE_KEY, Secret Manager, the version pin, the VM) and shows each step; only then can the human click Authorize.
// The daemon listens on 127.0.0.1 only, and /mcp stays usable without a token (an existing configuration keeps working); the tokens issued here
// are accepted by verifyAccessToken for any caller that wants to require them.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CONFIG, RUN_DIR } from "./config.js";
import { type KeyResult, type StepName, type StepState, defaultDeps, syncOpenCodeKey } from "./opencode-key.js";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const ACCESS_TTL_MS = 3600_000, REFRESH_TTL_MS = 30 * 86400_000, CODE_TTL_MS = 5 * 60_000, TXN_TTL_MS = 15 * 60_000;

export function redirectAllowed(u: string): boolean {
  try {
    const x = new URL(u);
    if (x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname)) return true;
    return x.protocol === "https:" && ["claude.ai", "claude.com"].includes(x.hostname);
  } catch { return false; }
}

type Step = { state: StepState; message: string };
interface Txn {
  id: string; clientId: string; redirectUri: string; challenge: string; state?: string; resource?: string;
  expires: number; phase: "starting" | "ready" | "error"; steps: Record<StepName, Step>; error: string | null; result: KeyResult | null; closed: boolean;
}
interface Client { client_id: string; client_name?: string; redirect_uris: string[]; [k: string]: unknown }

export type SyncFn = (onStep: (s: StepName, state: StepState, message: string) => void) => Promise<KeyResult>;

export class AuthProvider {
  clients: Record<string, Client> = {};
  refresh: Record<string, { clientId: string; exp: number }> = {};
  access = new Map<string, { clientId: string; exp: number }>();
  codes = new Map<string, { clientId: string; challenge: string; redirectUri: string; resource?: string; exp: number }>();
  txns = new Map<string, Txn>();

  constructor(private sync: SyncFn = (on) => syncOpenCodeKey(defaultDeps(), on), private storeFile = path.join(RUN_DIR, "oauth.json")) {
    try { const s = JSON.parse(fs.readFileSync(storeFile, "utf8")); this.clients = s.clients ?? {}; this.refresh = s.refresh ?? {}; } catch { /* first run */ }
  }
  #save() {
    fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
    const tmp = `${this.storeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ clients: this.clients, refresh: this.refresh }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.storeFile);
  }
  #sweep() {
    const now = Date.now();
    for (const [k, t] of this.txns) if (now > t.expires) { t.closed = true; this.txns.delete(k); }
    for (const [k, c] of this.codes) if (now > c.exp) this.codes.delete(k);
    for (const [k, a] of this.access) if (now > a.exp) this.access.delete(k);
  }

  register(meta: Record<string, any>): Client | { error: string } {
    const uris: unknown = meta.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === "string" && redirectAllowed(u))) return { error: "redirect_uris must be loopback http URLs or https://claude.ai / claude.com callbacks" };
    const client: Client = { ...meta, client_id: `cgcp-${rand(12)}`, redirect_uris: uris as string[], client_id_issued_at: Math.floor(Date.now() / 1000), token_endpoint_auth_method: "none" };
    const ids = Object.keys(this.clients);
    if (ids.length >= 50) delete this.clients[ids[0]];
    this.clients[client.client_id] = client; this.#save();
    return client;
  }

  begin(p: { clientId: string; redirectUri: string; challenge: string; state?: string; resource?: string }): Txn {
    this.#sweep();
    const t: Txn = {
      id: rand(24), clientId: p.clientId, redirectUri: p.redirectUri, challenge: p.challenge, state: p.state, resource: p.resource,
      expires: Date.now() + TXN_TTL_MS, phase: "starting", error: null, result: null, closed: false,
      steps: { env: { state: "waiting", message: "waiting" }, secret: { state: "waiting", message: "waiting" }, pin: { state: "waiting", message: "waiting" }, vm: { state: "waiting", message: "waiting" } },
    };
    this.txns.set(t.id, t);
    this.#run(t);
    return t;
  }
  #run(t: Txn) {
    t.phase = "starting"; t.error = null;
    for (const s of Object.values(t.steps)) { s.state = "waiting"; s.message = "waiting"; }
    this.sync((step, state, message) => { t.steps[step] = { state, message }; })
      .then((r) => { t.result = r; t.phase = "ready"; })
      .catch((e) => { t.phase = "error"; t.error = e instanceof Error ? e.message : String(e); });
  }
  retry(id: string): boolean {
    const t = this.txns.get(id);
    if (!t || t.phase !== "error") return false;
    t.expires = Date.now() + TXN_TTL_MS; this.#run(t); return true;
  }
  status(id: string) {
    const t = this.txns.get(id);
    return t ? { phase: t.phase, steps: t.steps, error: t.error, version: t.result?.version ?? null, vm: t.result?.vm ?? null } : null;
  }
  approve(id: string): { redirect: string } | { error: string; code: number } {
    const t = this.txns.get(id);
    if (!t) return { error: "unknown or expired authorization request", code: 400 };
    if (t.phase !== "ready") return { error: "the key has not been rotated into the cloud yet", code: 409 };
    const code = rand(32);
    this.codes.set(code, { clientId: t.clientId, challenge: t.challenge, redirectUri: t.redirectUri, resource: t.resource, exp: Date.now() + CODE_TTL_MS });
    t.closed = true; this.txns.delete(id);
    const url = new URL(t.redirectUri);
    url.searchParams.set("code", code);
    if (t.state) url.searchParams.set("state", t.state);
    return { redirect: url.toString() };
  }

  token(form: Record<string, string>): { status: number; body: Record<string, unknown> } {
    const bad = (error: string, description: string, status = 400) => ({ status, body: { error, error_description: description } });
    this.#sweep();
    const client = this.clients[form.client_id ?? ""];
    if (!client) return bad("invalid_client", "unknown client_id", 401);
    if (form.grant_type === "authorization_code") {
      const c = this.codes.get(form.code ?? "");
      this.codes.delete(form.code ?? ""); // single use
      if (!c || c.clientId !== client.client_id || Date.now() > c.exp) return bad("invalid_grant", "invalid or expired authorization code");
      if (form.redirect_uri && form.redirect_uri !== c.redirectUri) return bad("invalid_grant", "redirect_uri mismatch");
      const want = crypto.createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
      if (!form.code_verifier || want !== c.challenge) return bad("invalid_grant", "PKCE verification failed");
      return { status: 200, body: this.#issue(client.client_id) };
    }
    if (form.grant_type === "refresh_token") {
      const h = sha(form.refresh_token ?? ""); const r = this.refresh[h];
      if (!r || r.clientId !== client.client_id || Date.now() > r.exp) return bad("invalid_grant", "invalid refresh token");
      delete this.refresh[h]; // rotate
      return { status: 200, body: this.#issue(client.client_id) };
    }
    return bad("unsupported_grant_type", "use authorization_code or refresh_token");
  }
  #issue(clientId: string) {
    const access = `cga_${rand()}`, refresh = `cgr_${rand()}`;
    this.access.set(sha(access), { clientId, exp: Date.now() + ACCESS_TTL_MS });
    this.refresh[sha(refresh)] = { clientId, exp: Date.now() + REFRESH_TTL_MS };
    this.#save();
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh };
  }
  verifyAccessToken(token: string): boolean {
    const a = this.access.get(sha(token));
    return !!a && Date.now() <= a.exp;
  }
}

const base = (req: FastifyRequest) => `http://${req.headers.host ?? `127.0.0.1:${CONFIG.port}`}`;
const sameOrigin = (req: FastifyRequest) => { const s = req.headers["sec-fetch-site"]; return !s || s === "same-origin"; };

export function registerAuth(app: FastifyInstance, provider = new AuthProvider()) {
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });
  const metadata = (req: FastifyRequest) => ({
    issuer: base(req), authorization_endpoint: `${base(req)}/authorize`, token_endpoint: `${base(req)}/token`, registration_endpoint: `${base(req)}/register`,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
  });
  app.get("/.well-known/oauth-authorization-server", async (req) => metadata(req));
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    app.get(p, async (req) => ({ resource: `${base(req)}/mcp`, authorization_servers: [base(req)], bearer_methods_supported: ["header"] }));
  }
  app.post("/register", async (req, reply) => {
    const out = provider.register((req.body ?? {}) as Record<string, any>);
    if ("error" in out) return reply.code(400).send({ error: "invalid_client_metadata", error_description: out.error });
    return reply.code(201).send(out);
  });
  app.get("/authorize", async (req, reply) => {
    const q = req.query as Record<string, string>;
    const client = provider.clients[q.client_id ?? ""];
    if (!client) return reply.code(400).type("text/plain").send("unknown client_id: register first");
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return reply.code(400).type("text/plain").send("redirect_uri is not registered for this client");
    if (q.response_type !== "code" || !q.code_challenge || (q.code_challenge_method && q.code_challenge_method !== "S256")) return reply.code(400).type("text/plain").send("need response_type=code with an S256 code_challenge");
    const t = provider.begin({ clientId: client.client_id, redirectUri: q.redirect_uri, challenge: q.code_challenge, state: q.state, resource: q.resource });
    return reply.code(200).headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self' http://localhost:* http://127.0.0.1:* https://claude.ai https://claude.com" }).send(page(t.id, String(client.client_name || "Claude Code")));
  });
  app.get("/oauth/status", async (req, reply) => {
    const s = provider.status(String((req.query as any).txn ?? ""));
    reply.header("cache-control", "no-store");
    return s ?? reply.code(404).send({ error: "unknown or expired authorization request" });
  });
  app.post("/oauth/retry", async (req, reply) => {
    if (!sameOrigin(req)) return reply.code(403).send("cross-site request refused");
    return provider.retry(String((req.body as any)?.txn ?? "")) ? { ok: true } : reply.code(409).send({ ok: false });
  });
  app.post("/oauth/approve", async (req, reply) => {
    if (!sameOrigin(req)) return reply.code(403).send("cross-site request refused");
    const out = provider.approve(String((req.body as any)?.txn ?? ""));
    if ("redirect" in out) return reply.redirect(out.redirect, 302);
    return reply.code(out.code).type("text/plain").send(out.error);
  });
  app.post("/token", async (req, reply) => {
    const out = provider.token((req.body ?? {}) as Record<string, string>);
    return reply.code(out.status).header("cache-control", "no-store").send(out.body);
  });
  return provider;
}

function page(txn: string, clientName: string): string {
  const rows: [StepName, string][] = [["env", "Read OPENCODE_KEY"], ["secret", "Update Secret Manager"], ["pin", "Move the version pin"], ["vm", "Install on the VM"]];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize claude-in-gcp</title>
<style>:root{color-scheme:light dark;--bg:#faf9f5;--fg:#1f1e1d;--mut:#6b6a68;--ok:#2d7a4b;--wait:#a96a00;--card:#fff;--bd:#e4e2dc;--ac:#c15f3c}@media(prefers-color-scheme:dark){:root{--bg:#262624;--fg:#f0eee6;--mut:#a8a6a0;--card:#30302e;--bd:#44433f}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}main{width:min(560px,92vw);padding:28px 0}h1{font-size:1.35rem;margin:0 0 4px}p.sub{color:var(--mut);margin:0 0 20px}
.card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:4px 18px}.row{display:flex;gap:12px;align-items:center;padding:12px 0;border-bottom:1px solid var(--bd)}.row:last-child{border:0}
.dot{width:22px;height:22px;border-radius:50%;display:grid;place-items:center;font-size:13px;border:2px solid var(--bd);flex:none}.done .dot{background:var(--ok);border-color:var(--ok);color:#fff}.running .dot,.skipped .dot{border-color:var(--wait);color:var(--wait)}.error .dot{border-color:#c0392b;color:#c0392b}
.t{flex:1}.t small{display:block;color:var(--mut)}button{font:inherit;border:0;border-radius:8px;padding:9px 16px;background:var(--ac);color:#fff;cursor:pointer}button:disabled{opacity:.45;cursor:default}.act{margin-top:18px;display:flex;gap:12px;align-items:center}.note{color:var(--mut);font-size:.88rem;margin-top:14px}.hide{display:none!important}</style></head><body><main>
<h1>Authorize ${esc(clientName)}</h1><p class="sub">to use <b>claude-in-gcp</b>. This puts the OpenCode Go key from your env file into the cloud first.</p>
<div class="card">${rows.map(([k, l]) => `<div class="row" id="s-${k}"><span class="dot"></span><div class="t">${l}<small id="m-${k}">waiting…</small></div></div>`).join("")}</div>
<form class="act" method="post" action="/oauth/approve"><input type="hidden" name="txn" value="${esc(txn)}"><button id="approve" disabled>Authorize</button><button type="button" id="retry" class="hide">Try again</button><span id="hint" class="note"></span></form>
<p class="note">The key is never shown. If the VM is stopped, the step shows a warning and the key reaches it from Secret Manager the next time it is provisioned. Nothing is authorized until you click <b>Authorize</b>.</p>
<script>
const txn=${JSON.stringify(txn)};const $=(i)=>document.getElementById(i);const sym={done:"✓",error:"!",skipped:"!"};
function row(k,s){$("s-"+k).className="row "+s.state;$("s-"+k).querySelector(".dot").textContent=sym[s.state]||"";$("m-"+k).textContent=s.message}
async function tick(){let s;try{const r=await fetch("/oauth/status?txn="+txn);if(!r.ok){$("hint").textContent="This request expired. Return to Claude Code and authenticate again.";return}s=await r.json()}catch(e){setTimeout(tick,2000);return}
 for(const k of ["env","secret","pin","vm"])row(k,s.steps[k]);$("retry").classList.add("hide");
 if(s.phase==="error"){$("retry").classList.remove("hide");$("hint").textContent=s.error||"Something failed.";return}
 if(s.phase==="ready"){$("approve").disabled=false;$("hint").textContent=s.vm==="unreachable"?"Ready (the VM was not reachable).":"Ready.";return}
 setTimeout(tick,1500)}
$("retry").onclick=async()=>{$("retry").disabled=true;await fetch("/oauth/retry",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:"txn="+encodeURIComponent(txn)});$("retry").disabled=false;tick()};
tick();
</script></main></body></html>`;
}
