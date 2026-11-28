// Gives a cloud session's container the full original sources of a delegation (plan ~/.claude/plans/quick-read-delegation-passes.md, option A). Manual and event-driven: the delegation that opens a pass calls this once, for the
// sources of that pass; nothing polls. Off unless CGCP_JAIL=1 (src/cloud/jail.ts jailEnabled). Per source: (1) the one snapshot is copied to the VM's read-only mirror (once: it is content-addressed), (2) the root broker on the VM
// binds that one file read-only into the session's own sources/ folder. Nothing is deleted afterwards.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { oneQr, qrEnv, registeredSystems, type SystemOf } from "./qrsystems.js";
import { ssh, rsync, SSH_HOST } from "./remote.js";
import { MIRROR_ROOT } from "../cloud/jail.js";

const execFileP = promisify(execFile);
export const BROKER_BIN = "/usr/local/libexec/cgcp-jail-broker";

/** The file name a source gets inside the jail: the document name, plain characters only, `.txt`. Stable, so a second delegation of the same source reuses the same file. */
export const jailSourceName = (doc: string): string => doc.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 90) + ".txt";

/** The host path of a source's snapshot, asked of each registered system's own qr (`doc list`): the row whose name is exactly `doc`. null when no system has it, or it is not a snapshot qr made (a document registered from a file). */
export async function snapshotOf(doc: string, systems: SystemOf[] = registeredSystems(), run: (dir: string, args: string[]) => Promise<string> = async (d, a) => (await execFileP(oneQr(), a, { timeout: 30_000, maxBuffer: 4_000_000, env: qrEnv(d) })).stdout): Promise<string | null> {
  for (const s of systems) {   // each system is its data folder, read by the one qr
    let out = ""; try { out = await run(s.qr_dir, ["doc", "list", "--search", doc, "--field", "name"]); } catch { continue; }
    for (const line of out.split("\n")) {
      const c = line.split("\t"); if (c[0] !== doc || !c[4]) continue;
      const file = c[4], sources = path.join(s.qr_dir, "sources");
      return file.startsWith(sources + path.sep) || file.includes(`${path.sep}original-sources${path.sep}`) ? file : null;
    }
  }
  return null;
}

export interface JailDeps { snapshotOf: (doc: string) => Promise<string | null>; ssh: (cmd: string, timeout?: number) => Promise<unknown>; rsync: (args: string[]) => Promise<unknown> }
const real: JailDeps = { snapshotOf: (d) => snapshotOf(d), ssh, rsync };
const shq = (x: string): string => `'${x.replace(/'/g, `'\\''`)}'`;

/** Grants every source of a pass to one session. One failed source never stops the others; the result says which. */
export async function grantSources(sessionId: string, docs: string[], deps: JailDeps = real): Promise<{ granted: { doc: string; name: string }[]; failed: { doc: string; reason: string }[] }> {
  const granted: { doc: string; name: string }[] = [], failed: { doc: string; reason: string }[] = [];
  for (const doc of docs) {
    try {
      const file = await deps.snapshotOf(doc); if (!file) { failed.push({ doc, reason: "no snapshot of this source is registered here" }); continue; }
      const base = path.basename(file), name = jailSourceName(doc);
      await deps.rsync(["--rsync-path", `sudo mkdir -p ${MIRROR_ROOT} && sudo rsync`, "--chmod=F444", file, `${SSH_HOST}:${MIRROR_ROOT}/${base}`]);
      await deps.ssh(`sudo ${BROKER_BIN} ensure ${shq(sessionId)} && sudo ${BROKER_BIN} grant ${shq(sessionId)} ${shq(base)} ${shq(name)}`, 60_000);
      granted.push({ doc, name });
    } catch (e) { failed.push({ doc, reason: String((e as Error).message ?? e).slice(0, 200) }); }
  }
  return { granted, failed };
}
