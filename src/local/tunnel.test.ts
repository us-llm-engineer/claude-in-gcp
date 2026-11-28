import net from "node:net";
import { describe, expect, it } from "vitest";
import { IAP_TUNNEL_PORT, iapTunnelArgs, sshRoute, tunnelListening } from "./remote.js";

// one shared IAP tunnel instead of one gcloud ProxyCommand per ssh connection.
describe("the ssh route to the VM", () => {
  it("with no external address, every ssh goes to the shared local tunnel and keeps the VM's host-key name", () => {
    const r = sshRoute(null, { vmName: "claude-in-gcp-1" });
    expect(r).toContain("HostName 127.0.0.1");
    expect(r).toContain(`Port ${IAP_TUNNEL_PORT}`);
    expect(r).toContain("HostKeyAlias claude-in-gcp-1");
    expect(r).not.toMatch(/ProxyCommand/); // the per-connection gcloud process is gone
  });
  it("with an external address, ssh goes straight to it", () => {
    expect(sshRoute("34.1.2.3", { vmName: "v" })).toBe("HostName 34.1.2.3");
  });
  it("the shared tunnel listens on loopback only, on the fixed port", () => {
    const a = iapTunnelArgs({ vmName: "v", zone: "z", project: "p" });
    expect(a).toContain(`--local-host-port=127.0.0.1:${IAP_TUNNEL_PORT}`);
    expect(a).toContain("--zone=z");
    expect(a).toContain("--project=p");
    expect(a).not.toContain("--listen-on-stdin");
    expect(iapTunnelArgs({ vmName: "v", zone: "z" }).some((x) => x.startsWith("--project"))).toBe(false);
  });
});

describe("tunnel readiness probe", () => {
  it("sees a listener and a closed port", async () => {
    const srv = net.createServer((s) => s.end());
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    expect(await tunnelListening(port)).toBe(true);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await tunnelListening(port)).toBe(false);
  });
});
