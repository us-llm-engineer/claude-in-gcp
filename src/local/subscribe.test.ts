// subscribe(project): the wrapper asks the Workflow server for the same subscription add_system_of_refs writes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
const state = vi.hoisted(() => ({ url: "" }));
vi.mock("./observe.js", async (orig) => ({ ...(await orig<typeof import("./observe.js")>()), obsConfig: () => ({ url: state.url, slug: "real", qr: "/q", coordinator: "c", enforce: true, mirror_ban: false, demo_slugs: [] }) }));
vi.mock("./debug.js", () => ({ debug: { write: () => {}, tail: () => [] } }));
import { ApiError, Service } from "./service.js";

const P = Service.prototype as any;
let server: http.Server, seen: { url: string; body: any }[], known: Set<string>, made: Set<string>;
beforeEach(async () => {
  seen = []; known = new Set(["alpha"]); made = new Set();
  server = http.createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
    const body = JSON.parse(b || "{}"), slug = decodeURIComponent((req.url ?? "").split("/")[3] ?? ""); seen.push({ url: req.url ?? "", body });
    res.setHeader("content-type", "application/json");
    if (!known.has(slug)) { res.statusCode = 404; return void res.end(JSON.stringify({ error: `no registered project "${slug}"; known projects: ${[...known].join(", ")}` })); }
    const key = slug + body.file_path_to_qr_refs, created = !made.has(key); made.add(key); res.end(JSON.stringify({ project: slug, system: body.file_path_to_qr_refs, subscription: "/s/" + key, created }));
  }); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => { await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }); });

describe("subscribe(project)", () => {
  it("asks the Workflow server for the subscription of that project and folder; the second call is created:false with the same file", async () => {
    const a = await P.subscribeProject.call({}, "alpha", "/refs"), b = await P.subscribeProject.call({}, "alpha", "/refs");
    expect(a).toMatchObject({ project: "alpha", created: true }); expect(b).toMatchObject({ created: false, subscription: a.subscription });
    expect(seen[0]).toEqual({ url: "/api/projects/alpha/subscribe-refs", body: { file_path_to_qr_refs: "/refs" } });
  });
  it("an unknown project is refused with the known aliases (404) and a blank alias never reaches the server", async () => {
    await expect(P.subscribeProject.call({}, "ghost", "/refs")).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/known projects: alpha/) });
    seen = []; await expect(P.subscribeProject.call({}, "  ", "/refs")).rejects.toBeInstanceOf(ApiError); expect(seen).toHaveLength(0);
  });
  it("a server that is down is a 503 naming the reason, not a crash", async () => {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await expect(P.subscribeProject.call({}, "alpha", "/refs")).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/unreachable/) });
    server = http.createServer(); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
});
