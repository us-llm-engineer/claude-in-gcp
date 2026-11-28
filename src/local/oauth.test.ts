// The authenticate path: dynamic registration, the authorize page that rotates the key into the cloud, PKCE, tokens; and the rotation logic itself.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthProvider, registerAuth, redirectAllowed } from "./oauth.js";
import { type KeyDeps, fingerprint, parseEnvKey, syncOpenCodeKey } from "./opencode-key.js";

const RESULT = { fingerprint: "abc", length: 51, version: "2", addedVersion: true, vm: "installed" as const };
const tmpStore = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cgcp-oauth-")), "oauth.json");
const pkce = () => { const verifier = crypto.randomBytes(32).toString("base64url"); return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") }; };

async function build(sync = async (on: any) => { on("env", "done", "ok"); return RESULT; }) {
  const app = Fastify();
  const provider = registerAuth(app, new AuthProvider(sync as any, tmpStore()));
  await app.ready();
  return { app, provider };
}
async function registered(app: any, redirect = "http://127.0.0.1:5555/cb") {
  const r = await app.inject({ method: "POST", url: "/register", payload: { client_name: "Claude Code", redirect_uris: [redirect] } });
  return { res: r, client: r.json() };
}
const settle = () => new Promise((r) => setTimeout(r, 20));
async function authorize(app: any, clientId: string, challenge: string, redirect = "http://127.0.0.1:5555/cb") {
  const url = `/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`;
  return app.inject({ method: "GET", url });
}
const form = (o: Record<string, string>) => ({ payload: new URLSearchParams(o).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });

describe("authenticate: discovery and registration", () => {
  it("advertises S256, a registration endpoint and the protected resource", async () => {
    const { app } = await build();
    const m = (await app.inject({ url: "/.well-known/oauth-authorization-server", headers: { host: "127.0.0.1:18020" } })).json();
    expect(m.registration_endpoint).toBe("http://127.0.0.1:18020/register");
    expect(m.code_challenge_methods_supported).toEqual(["S256"]);
    const pr = (await app.inject({ url: "/.well-known/oauth-protected-resource", headers: { host: "127.0.0.1:18020" } })).json();
    expect(pr.resource).toBe("http://127.0.0.1:18020/mcp");
  });
  it("registers a loopback client and refuses a foreign redirect (the 404 /register of before is gone)", async () => {
    const { app } = await build();
    expect((await registered(app)).res.statusCode).toBe(201);
    expect((await registered(app, "https://evil.example/cb")).res.statusCode).toBe(400);
    expect((await registered(app, "https://claude.ai/api/mcp/auth_callback")).res.statusCode).toBe(201);
    expect(redirectAllowed("http://localhost.evil.com/cb")).toBe(false);
  });
});

describe("authenticate: the full flow", () => {
  it("rotates the key on the authorize page, then Authorize returns a code that PKCE turns into tokens, and refresh rotates", async () => {
    const steps: string[] = [];
    const { app, provider } = await build(async (on: any) => { on("secret", "done", "added version 2"); steps.push("sync"); return RESULT; });
    const { client } = await registered(app);
    const { verifier, challenge } = pkce();
    const page = await authorize(app, client.client_id, challenge);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Update Secret Manager");
    expect(page.headers["x-frame-options"]).toBe("DENY");
    const txn = [...provider.txns.keys()][0];
    await settle();
    expect(steps).toEqual(["sync"]);
    const st = (await app.inject({ url: `/oauth/status?txn=${txn}` })).json();
    expect(st.phase).toBe("ready");
    expect(st.steps.secret.message).toBe("added version 2");

    const ok = await app.inject({ method: "POST", url: "/oauth/approve", ...form({ txn }) });
    expect(ok.statusCode).toBe(302);
    const loc = new URL(ok.headers.location as string);
    expect(loc.searchParams.get("state")).toBe("xyz");
    const code = loc.searchParams.get("code")!;

    const bad = await app.inject({ method: "POST", url: "/token", ...form({ grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: "wrong" + verifier }) });
    expect(bad.statusCode).toBe(400); // wrong verifier; and the code is spent
    const again = await app.inject({ method: "POST", url: "/token", ...form({ grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier }) });
    expect(again.statusCode).toBe(400);

    // a fresh run to get a good exchange
    await authorize(app, client.client_id, challenge);
    const txn2 = [...provider.txns.keys()][0];
    await settle();
    const code2 = new URL((await app.inject({ method: "POST", url: "/oauth/approve", ...form({ txn: txn2 }) })).headers.location as string).searchParams.get("code")!;
    const tok = await app.inject({ method: "POST", url: "/token", ...form({ grant_type: "authorization_code", client_id: client.client_id, code: code2, code_verifier: verifier, redirect_uri: "http://127.0.0.1:5555/cb" }) });
    expect(tok.statusCode).toBe(200);
    const t = tok.json();
    expect(provider.verifyAccessToken(t.access_token)).toBe(true);
    expect(provider.verifyAccessToken("cga_nope")).toBe(false);
    const ref = await app.inject({ method: "POST", url: "/token", ...form({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: t.refresh_token }) });
    expect(ref.statusCode).toBe(200);
    const replay = await app.inject({ method: "POST", url: "/token", ...form({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: t.refresh_token }) });
    expect(replay.statusCode).toBe(400); // rotated: the old refresh token is dead
  });
  it("will not approve before the rotation is ready, and offers a retry after a failure", async () => {
    let n = 0;
    const { app, provider } = await build(async () => { if (++n === 1) throw new Error("gcloud could not add a version of the secret"); return RESULT; });
    const { client } = await registered(app);
    await authorize(app, client.client_id, pkce().challenge);
    const txn = [...provider.txns.keys()][0];
    await settle();
    expect((await app.inject({ url: `/oauth/status?txn=${txn}` })).json().phase).toBe("error");
    expect((await app.inject({ method: "POST", url: "/oauth/approve", ...form({ txn }) })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/oauth/retry", ...form({ txn }) })).statusCode).toBe(200);
    await settle();
    expect((await app.inject({ method: "POST", url: "/oauth/approve", ...form({ txn }) })).statusCode).toBe(302);
  });
  it("refuses an unregistered client, an unregistered redirect, a missing challenge and a cross-site approve", async () => {
    const { app, provider } = await build();
    const { client } = await registered(app);
    const c = pkce().challenge;
    expect((await authorize(app, "cgcp-unknown", c)).statusCode).toBe(400);
    expect((await authorize(app, client.client_id, c, "http://127.0.0.1:9999/other")).statusCode).toBe(400);
    expect((await app.inject({ url: `/authorize?client_id=${client.client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:5555/cb")}&response_type=code` })).statusCode).toBe(400);
    await authorize(app, client.client_id, c);
    const txn = [...provider.txns.keys()][0];
    await settle();
    expect((await app.inject({ method: "POST", url: "/oauth/approve", ...form({ txn }), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
  });
});

describe("opencode key rotation (the moved logic)", () => {
  const deps = (over: Partial<KeyDeps> & { key?: string | null; latest?: string | null }): KeyDeps & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls, secretName: "cgcp-opencode-key",
      readKey: () => (over.key === undefined ? "k-new" : over.key),
      accessLatest: async () => (over.latest === undefined ? "k-old" : over.latest),
      addVersion: async () => { calls.push("add"); return "3"; },
      latestVersion: async () => "2",
      writePin: (v) => { calls.push("pin:" + v); },
      installOnVm: async () => { calls.push("vm"); return true; },
      ...over,
    } as any;
  };
  it("adds a version only when the key changed, then pins it and installs it on the VM", async () => {
    const d = deps({});
    const r = await syncOpenCodeKey(d);
    expect(d.calls).toEqual(["add", "pin:3", "vm"]);
    expect(r).toMatchObject({ version: "3", addedVersion: true, vm: "installed", length: 5 });
  });
  it("does not add a duplicate version when the secret already holds the key", async () => {
    const d = deps({ latest: "k-new" });
    const r = await syncOpenCodeKey(d);
    expect(d.calls).toEqual(["pin:2", "vm"]);
    expect(r.addedVersion).toBe(false);
  });
  it("reports an unreachable VM as skipped, not as a failure, and still pins", async () => {
    const seen: string[] = [];
    const d = deps({ installOnVm: async () => false });
    const r = await syncOpenCodeKey(d, (s, st) => { if (st !== "running") seen.push(`${s}:${st}`); });
    expect(r.vm).toBe("unreachable");
    expect(seen).toEqual(["env:done", "secret:done", "pin:done", "vm:skipped"]);
  });
  it("stops with an error when there is no key, before touching the cloud", async () => {
    const d = deps({ key: null });
    await expect(syncOpenCodeKey(d)).rejects.toThrow("OPENCODE_KEY was not found");
    expect(d.calls).toEqual([]);
  });
  it("never puts the key in a step message or in the result", async () => {
    const secret = "sk-very-secret-value-1234567890";
    const lines: string[] = [];
    const r = await syncOpenCodeKey(deps({ key: secret }), (_s, _st, m) => lines.push(m));
    expect(JSON.stringify([lines, r])).not.toContain(secret);
    expect(lines.join(" ")).toContain(fingerprint(secret));
  });
  it("parses the env line: first occurrence, quotes and CR stripped; absent or empty is null", () => {
    expect(parseEnvKey('A=1\r\nOPENCODE_KEY="sk-abc"\r\nOPENCODE_KEY=other\n')).toBe("sk-abc");
    expect(parseEnvKey("OPENCODE_KEY=\n")).toBeNull();
    expect(parseEnvKey("OTHER=1\n")).toBeNull();
  });
});
