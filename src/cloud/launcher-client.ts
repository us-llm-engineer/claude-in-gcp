// agentd's side of the per-session launcher (cloud/launcher.py, plan ~/.claude/plans/quick-read-delegation-passes.md, option A): the Agent SDK's `spawnClaudeCodeProcess` hook, but the process is a
// container the VM host starts for this one session. The wire format is the launcher's: a JSON header line, then frames (1 byte type, 4 bytes big-endian length, payload).
import net from "node:net";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

export const TO_LAUNCHER = { stdin: 0, stdinEnd: 1, kill: 2 } as const;
export const FROM_LAUNCHER = { stdout: 0, stderr: 1, exit: 2, refusal: 3 } as const;
export const LAUNCHER_SOCKET = process.env.CGCP_LAUNCHER_SOCKET ?? "/run/cgcp/launcher.sock";

export function encodeFrame(kind: number, payload: Buffer | string = Buffer.alloc(0)): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload, head = Buffer.alloc(5);
  head.writeUInt8(kind, 0); head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** Cuts a byte stream into frames, whatever the chunk boundaries are. */
export class FrameReader {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): { kind: number; payload: Buffer }[] {
    this.buf = Buffer.concat([this.buf, chunk]); const out: { kind: number; payload: Buffer }[] = [];
    for (;;) {
      if (this.buf.length < 5) break;
      const n = this.buf.readUInt32BE(1); if (n > 16 * 1024 * 1024) throw new Error("launcher frame too large");
      if (this.buf.length < 5 + n) break;
      out.push({ kind: this.buf.readUInt8(0), payload: this.buf.subarray(5, 5 + n) }); this.buf = this.buf.subarray(5 + n);
    }
    return out;
  }
}

/** The environment a session container may be given: the names the launcher allows; anything else is dropped here as well, so the secrets of agentd's own environment never leave it. */
export const SESSION_ENV = /^(ANTHROPIC_[A-Z_]+|CLAUDE_[A-Z_]+|DISABLE_[A-Z_]+|ENABLE_[A-Z_]+|CGCP_[A-Z_]+|MCP_[A-Z_]+|NODE_[A-Z_]+|BASH_[A-Z_]+|TERM|LANG|LC_[A-Z_]+|NO_COLOR|FORCE_COLOR|CI)$/;
export const filterEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === "string" && SESSION_ENV.test(k) && !/(OPENCODE|SECRET|PASSWORD|FORWARD|CGCP_TOKEN_FILE)/.test(k)) as [string, string][]);

/** Starts the session's process through the launcher. The SDK passes the claude command and its arguments; the launcher always runs ITS claude, so `command` is not sent. */
export function spawnViaLauncher(o: { sessionId: string; token: string; socket?: string; connect?: typeof net.connect; onStderr?: (s: string) => void }, spawn: SpawnOptions): SpawnedProcess {
  const sock = (o.connect ?? net.connect)(o.socket ?? LAUNCHER_SOCKET), events = new EventEmitter(), stdout = new PassThrough();
  const state = { killed: false, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null };
  const reader = new FrameReader();
  // The header goes first, written NOW (the socket queues it before anything the caller writes while it connects): a frame ahead of the header would be read as the header.
  sock.write(JSON.stringify({ token: o.token, session_id: o.sessionId, cwd: spawn.cwd, env: filterEnv(spawn.env), args: spawn.args }) + "\n");
  const finish = (code: number | null, signal: NodeJS.Signals | null) => { if (state.exitCode !== null || state.signalCode !== null) return; state.exitCode = code; state.signalCode = signal; stdout.end(); events.emit("exit", code, signal); };
  sock.on("data", (d: Buffer) => {
    try {
      for (const f of reader.push(d)) {
        if (f.kind === FROM_LAUNCHER.stdout) stdout.write(f.payload);
        else if (f.kind === FROM_LAUNCHER.stderr) o.onStderr?.(f.payload.toString());
        else if (f.kind === FROM_LAUNCHER.exit) { const j = JSON.parse(f.payload.toString()) as { code: number | null; signal: NodeJS.Signals | null }; finish(j.code, j.signal); sock.end(); }
        else if (f.kind === FROM_LAUNCHER.refusal) { o.onStderr?.(`launcher refused: ${f.payload.toString()}\n`); finish(126, null); sock.end(); }
      }
    } catch { finish(1, null); sock.destroy(); }
  });
  sock.on("error", (e) => { o.onStderr?.(`launcher unreachable: ${e.message}\n`); finish(127, null); });
  sock.on("close", () => finish(state.exitCode ?? 1, null));
  const stdin = new Writable({
    write(chunk, _enc, cb) { sock.write(encodeFrame(TO_LAUNCHER.stdin, chunk as Buffer), () => cb()); },
    final(cb) { sock.write(encodeFrame(TO_LAUNCHER.stdinEnd), () => cb()); },
  });
  spawn.signal?.addEventListener("abort", () => { state.killed = true; sock.write(encodeFrame(TO_LAUNCHER.kill, "SIGTERM")); });
  return {
    stdin, stdout,
    get killed() { return state.killed; }, get exitCode() { return state.exitCode; }, get signalCode() { return state.signalCode; },
    kill(signal: NodeJS.Signals) { state.killed = true; return sock.write(encodeFrame(TO_LAUNCHER.kill, signal)); },
    on(event: "exit" | "error", listener: (...a: never[]) => void) { events.on(event, listener as never); },
    once(event: "exit" | "error", listener: (...a: never[]) => void) { events.once(event, listener as never); },
    off(event: "exit" | "error", listener: (...a: never[]) => void) { events.off(event, listener as never); },
  } as SpawnedProcess;
}
