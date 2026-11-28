// The VM's scale, with the semantics of claude-science-mcp's start_vm: same compute does nothing; a different compute stops, resizes and restarts.
// Every call to the outside goes through `run`, so the decisions are testable without a cloud.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CONFIG, type Config } from "./config.js";
import type { ComputeChoice, VmState } from "../shared/protocol.js";

const execFileP = promisify(execFile);

export const COMPUTE: Record<ComputeChoice, string> = { "ec2-small": "e2-small", "ec2-medium": "e2-medium", "ec2-standard-2": "e2-standard-2" };
const FRIENDLY = Object.fromEntries(Object.entries(COMPUTE).map(([k, v]) => [v, k]));

/** Any Compute Engine machine type is accepted (n2-highmem-8, e2-custom-4-8192, ...), plus the friendly ec2-* names. Google Cloud rejects one that does not exist. */
export function machineTypeOf(compute: string): string {
  const t = (COMPUTE as Record<string, string>)[compute] ?? compute;
  if (!/^[a-z][a-z0-9]*-[a-z0-9-]*[a-z0-9]$/.test(t) || t.length > 63) throw new Error(`not a machine type: ${compute} (examples: ec2-small, e2-standard-4, n2-highmem-8)`);
  return t;
}

export interface VmInfo { state: VmState; compute: string | null; ip?: string | null; }
export type Run = (args: string[]) => Promise<{ stdout: string }>;

const realRun: Run = (args) => execFileP("gcloud", args, { timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });

export function makeVm({ run = realRun, cfg = CONFIG, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) }: { run?: Run; cfg?: Config; sleep?: (ms: number) => Promise<void> } = {}) {
  const scope = () => ["--zone", cfg.zone, ...(cfg.project ? ["--project", cfg.project] : [])];
  const inst = (sub: string, ...rest: string[]) => run(["compute", "instances", sub, cfg.vmName, ...rest, ...scope()]);

  async function describe(): Promise<VmInfo> {
    let out: string;
    try {
      out = (await inst("describe", "--format=value(status,machineType.basename(),networkInterfaces[0].accessConfigs[0].natIP)")).stdout.trim();
    } catch (e) {
      if (/was not found|notFound/i.test(String((e as any).stderr ?? (e as Error).message))) return { state: "absent", compute: null };
      return { state: "unknown", compute: null };
    }
    const [status, machine, ip] = out.split(/\s+/);
    const compute = FRIENDLY[machine] ?? machine ?? null;
    if (status === "RUNNING") return { state: "running", compute, ip: ip || null };
    if (status === "PROVISIONING" || status === "STAGING") return { state: "starting", compute };
    return { state: "stopped", compute };
  }

  async function waitRunning() {
    for (let i = 0; i < 90; i++) {
      if ((await describe()).state === "running") return;
      await sleep(2000);
    }
    throw new Error("the VM did not reach RUNNING");
  }

  async function create(machine: string) {
    try {
      await run(["compute", "disks", "describe", cfg.disk.name, "--format=value(name)", ...scope()]);
    } catch {
      await run(["compute", "disks", "create", cfg.disk.name, `--size=${cfg.disk.sizeGb}GB`, "--type=pd-balanced", ...scope()]);
    }
    await run(["compute", "instances", "create", cfg.vmName, `--machine-type=${machine}`, "--image-family=debian-12", "--image-project=debian-cloud",
      "--boot-disk-size=40GB", `--disk=name=${cfg.disk.name},device-name=cgcp,mode=rw,auto-delete=no`, ...scope()]);
  }

  /** Returns what it did, so a caller knows whether the VM must be provisioned or reconnected. */
  async function start(compute: string, opts: { force?: boolean; sessionsRunning?: number } = {}): Promise<"created" | "started" | "resized" | "unchanged"> {
    const machine = machineTypeOf(compute);
    const now = await describe();
    if (now.state === "unknown") throw new Error("could not read the VM's state from Google Cloud");
    if (now.state === "absent") { await create(machine); await waitRunning(); return "created"; }
    const same = machineTypeOf(now.compute ?? machine) === machine;
    if (now.state === "running" && same) return "unchanged";
    // A repeat request while the VM boots must wait for that boot, never stop it.
    if (now.state === "starting" && same) { await waitRunning(); return "started"; }
    if (!same && now.state === "running" && (opts.sessionsRunning ?? 0) > 0 && !opts.force) {
      throw new Error(`${opts.sessionsRunning} session(s) are running on the VM; a resize restarts it. Pass force to resize anyway (hosted sessions resume by themselves).`);
    }
    if (now.state === "running" || now.state === "starting") await inst("stop");
    if (!same) await inst("set-machine-type", `--machine-type=${machine}`);
    await inst("start");
    await waitRunning();
    return same ? "started" : "resized";
  }

  const stop = async () => { if ((await describe()).state === "running") await inst("stop"); };
  return { describe, start, stop };
}
