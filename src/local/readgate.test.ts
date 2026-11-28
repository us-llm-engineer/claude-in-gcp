// The local lookup behind the cloud read gate: merge every project's unread list; nobody answering is null (the hook allows).
import { describe, expect, it } from "vitest";
import { unreadForSession } from "./readgate.js";

const cfg = { url: "http://x", slug: "real", qr: "/q", coordinator: "c", enforce: true, mirror_ban: false, demo_slugs: [] as string[] };
const reply = (map: Record<string, unknown>) => (async (url: string) => { const slug = decodeURIComponent(url.split("/")[5]!); return slug in map ? ({ ok: true, json: async () => map[slug] } as any) : ({ ok: false } as any); }) as unknown as typeof fetch;
describe("unreadForSession", () => {
  it("merges the lists of the projects that answered; a project that does not know the session adds nothing", async () => {
    const f = reply({ a: { peer: "p", unread: [{ doc: "d", uuid: "u1" }] }, b: { peer: null, unread: [] } });
    expect(await unreadForSession("sess-1111", cfg, f, ["a", "b", "c"])).toEqual([{ doc: "d", uuid: "u1" }]);
  });
  it("is [] when everything answered empty, and null when nobody answered", async () => {
    expect(await unreadForSession("sess-1111", cfg, reply({ a: { unread: [] } }), ["a"])).toEqual([]);
    expect(await unreadForSession("sess-1111", cfg, reply({}), ["a", "b"])).toBeNull();
    expect(await unreadForSession("sess-1111", cfg, (async () => { throw new Error("down"); }) as any, ["a"])).toBeNull();
  });
});
