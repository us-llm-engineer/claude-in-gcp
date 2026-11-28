// The broker's rule for a cloud peer's fetch-source (plan ~/.claude/plans/quick-read-delegation-passes.md): only the source name travels; the file name stays on the cloud side.
import { describe, expect, it } from "vitest";
import { brokerAllows, runBroker } from "./observe.js";

describe("brokerAllows fetch-source", () => {
  it("allows exactly one source name", () => {
    expect(brokerAllows(["fetch-source", "web:arxiv-consensus-clustering-1203"])).toBe(true);
    expect(brokerAllows(["fetch-source", "web:nb/q1~0123abcd"])).toBe(true);
  });
  it("refuses a missing source, a file name sent along, shell characters and write flags", () => {
    expect(brokerAllows(["fetch-source"])).toBe(false);
    expect(brokerAllows(["fetch-source", "web:a", "/work/x.txt"])).toBe(false);
    expect(brokerAllows(["fetch-source", "web:a; rm -rf /"])).toBe(false);
    expect(brokerAllows(["fetch-source", "web:a", "--as", "me"])).toBe(false);
  });
  it("still refuses every other write command", () => { expect(brokerAllows(["doc", "add", "x"])).toBe(false); expect(brokerAllows(["extract", "add", "x"])).toBe(false); });
});

describe("runBroker fetch-source", () => {
  it("needs a valid work-hash before anything else", async () => {
    const r = await runBroker({ argv: ["fetch-source", "web:a"], work_hash: "nope" });
    expect(r.status).toBe(403);
  });
  it("refuses a work-hash no system issued", async () => {
    const r = await runBroker({ argv: ["fetch-source", "web:a"], work_hash: "whs-gia-duc-00000000-0000-0000-0000-000000000000" });
    expect(r.status).toBe(403);
  });
});
