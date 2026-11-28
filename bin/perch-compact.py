#!/usr/bin/env python3
"""Run Perch's own /compact on one thread, in place.

Perch's /compact exists only in its interactive terminal (over ACP, and in `perch run`, the text reaches the model as a prompt).
So this opens the terminal in a pseudo-terminal on the exact thread (`perch --thread <id>`, the flag Perch itself uses for handoffs),
types /compact, waits for Perch's result row, and exits. The thread keeps its id: Perch summarises the older messages into the thread's
contextCompaction and rewrites its wire history. Nothing on the screen is printed (the splash names the signed-in account).

usage: perch-compact.py <perch-bin> <auth-dir or -> <cwd> <thread-id>
prints exactly one line: COMPACTED <n> | NOTHING | FAILED <reason> | LIMIT | BUSY | TIMEOUT <stage>
"""
import os, pty, re, select, sys, time

perch, auth, cwd, thread = sys.argv[1:5]
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-Za-z]|\r")
RESULT = re.compile(r"compacted (\d+) older message|nothing old enough to compact yet|compaction failed|usage limit")
BUSY = re.compile(r"thinking|running|waiting for Perch")

# Refuse before starting Perch at all when the thread has an interrupted turn: opening it would resume that turn, and anything typed during a
# running turn is a steering note to the model (or, if the turn ends first, a new message), never a command. Nothing is sent in that case.
state_dir = os.environ.get("PERCH_CLI_STATE_DIR", "").strip() or os.path.join(os.path.expanduser("~"), ".perch", "threads")
import glob, json
for f in glob.glob(os.path.join(state_dir, "*", thread + ".json")):
    try:
        if json.load(open(f)).get("inFlightTurn"):
            print("BUSY"); sys.exit(0)
    except (OSError, ValueError):
        pass

pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    env = dict(os.environ, TERM="xterm-256color", COLUMNS="160", LINES="50")
    if auth != "-":
        env["PERCH_CLI_AUTH_DIR"] = auth
    os.execvpe(perch, [perch, "--thread", thread, "--cwd", cwd], env)

screen = ""
def pump(seconds):
    global screen
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if fd in r:
            try:
                b = os.read(fd, 65536)
            except OSError:
                return
            screen += ANSI.sub("", b.decode("utf-8", "replace"))
def type_line(s):
    for ch in s:
        os.write(fd, ch.encode()); time.sleep(0.02)
    time.sleep(0.3); os.write(fd, b"\r")
def finish(line, typed_exit=True):
    if typed_exit:  # only when Perch is idle: /exit is then a command, not a message
        try:
            type_line("/exit"); pump(2)
        except OSError:
            pass
    try:
        os.killpg(pid, 15)  # pty.fork made the terminal process a session and group leader: this also stops the node process Perch starts
    except (ProcessLookupError, PermissionError):
        pass
    print(line)
    sys.exit(0)

pump(8)
# Second guard: if the screen shows a running turn anyway, type nothing. During a turn, typed text is a steering note the model reads (or a new
# message once the turn ends); it is never run as a command at that moment.
pump(4)
if BUSY.search(screen[-1500:]):
    finish("BUSY", typed_exit=False)  # a turn is running: type nothing (it would reach the model), stop the terminal process
mark = len(screen)
type_line("/compact")
end = time.time() + 300
m = None
while time.time() < end and not m:
    pump(1)
    m = RESULT.search(screen, mark)
if not m:
    finish("TIMEOUT compact", typed_exit=False)  # no result row: Perch may still be busy, so nothing more is typed
g = m.group(0)
finish(f"COMPACTED {m.group(1)}" if g.startswith("compacted") else "NOTHING" if g.startswith("nothing")
       else "LIMIT" if "usage limit" in g else "FAILED compaction failed")
