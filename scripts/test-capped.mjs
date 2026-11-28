// Each test suite should run under 3 minutes. Beyond that the run stops itself and the next step is a smaller selection.
// Runs vitest (all arguments pass through) and STOPS it at the cap. A stopped run is a failure (exit 124) that says which files had finished, so the next step is a smaller selection, never a longer wait.
import { spawn } from "node:child_process";
const CAP_S = Number(process.env.TEST_CAP_SECONDS ?? 170);
const args = ["vitest", "run", ...process.argv.slice(2)];
const t0 = Date.now();
const done = new Set(), started = new Set();
const child = spawn("npx", args, { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, FORCE_COLOR: "0" } });
const onData = (b) => {
  const s = b.toString(); process.stdout.write(s);
  for (const m of s.matchAll(/^\s*[✓❯×]\s+(src\/\S+\.test\.ts)/gm)) done.add(m[1]);
};
child.stdout.on("data", onData); child.stderr.on("data", onData);
let stopped = false;
const timer = setTimeout(() => {
  stopped = true;
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
}, CAP_S * 1000);
child.on("exit", (code) => {
  clearTimeout(timer);
  const s = ((Date.now() - t0) / 1000).toFixed(0);
  if (stopped) {
    console.error(`\nSTOPPED at ${CAP_S} s: this selection does not fit in 3 minutes (${done.size} files had reported). Test less: pick the files that own the change (npx vitest run <file> ...), prune random cases (PARITY_SEEDS), or shrink fixtures. Do not raise the cap.`);
    process.exit(124);
  }
  console.error(`\ntest run took ${s} s (cap ${CAP_S} s)`);
  process.exit(code ?? 1);
});
