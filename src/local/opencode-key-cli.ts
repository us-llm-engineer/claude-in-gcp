// bin/install-opencode-key runs this: the same rotation the authenticate page runs (opencode-key.ts), for the command line.
import { DEFAULT_ENV_FILE, defaultDeps, syncOpenCodeKey } from "./opencode-key.js";

const envFile = process.argv[2] ?? DEFAULT_ENV_FILE;
try {
  const r = await syncOpenCodeKey(defaultDeps(envFile), (step, state, message) => { if (state !== "running") console.log(`${step}: ${state} - ${message}`); });
  console.log(`done: version ${r.version}, VM ${r.vm}${r.vm === "unreachable" ? " (restart the daemon with start-workflow --gcp when it is on)" : ""}`);
} catch (e) {
  console.error(`failed: ${(e as Error).message}`);
  process.exit(1);
}
