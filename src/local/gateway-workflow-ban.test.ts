// "Never let Cloud agents in GCP touch the Workflow UI database. Ban it." Local-peer audit 2026-11-22: the ban held only by reading; this pins it.
// None of the workflow servers (by name, by what they run, or by their port) may be proxied to a cloud session; an unrelated server still is.
import { describe, expect, it } from "vitest";
import { isWorkflowUi, selectServers } from "./gateway.js";

const launch = (server: string) => ({ command: "node", args: ["/home/user/.claude/mcp-servers/visualize-work-flow/bin/launch.mjs", server] });

describe("the cloud gateway never proxies the workflow servers", () => {
  const config = { mcpServers: {
    "visualize-work-flow": launch("web"),
    manage_workflow: launch("workflow"),
    manage_workflow_graph: launch("graph"),
    manage_lab_workflow: launch("lab"),
    renamed_innocently: launch("workflow"),
    by_port: { url: "http://127.0.0.1:18640/mcp" },
    unrelated: { command: "npx", args: ["some-other-server"] },
  } };
  it("only the unrelated server is proxied", () => {
    expect(selectServers(config, []).map((s) => s.name)).toEqual(["unrelated"]);
  });
  it("a rename does not let a workflow server through (matched by what it runs)", () => {
    expect(isWorkflowUi("renamed_innocently", launch("workflow"))).toBe(true);
    expect(isWorkflowUi("by_port", { url: "http://localhost:18640/x" })).toBe(true);
  });
  it("an unrelated entry is not caught", () => {
    expect(isWorkflowUi("unrelated", { command: "npx", args: ["some-other-server"] })).toBe(false);
  });
});
