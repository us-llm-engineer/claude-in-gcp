// The per-session jail of a cloud Claude Code session.
// PURE PLANNERS: they build argument lists, run nothing and touch no file, so the isolation rules can be tested without the cloud VM. agentd uses them only when CGCP_JAIL=1
// (off by default); until the VM has run the result (propagation of the per-file mounts is UNVERIFIED), nothing starts a session through them.
//
// Rules:
//  * every session runs as its OWN operating-system user and in its OWN mount namespace: it sees its working folder (read-write), its sources/ folder, a read-only system, and nothing else;
//  * the mirror of original-sources/ is never visible in a jail; a granted source reaches the session as ONE read-only file bound into its sources/ folder by the root broker;
//  * no sharing between sessions (a sharing feature is a later build).
import crypto from "node:crypto";
import path from "node:path";

export const JAIL_ROOT = "/srv/cgcp/jails";      // per session: <root>/<user>/sources (the folder bound at launch; the broker binds single files into it)
export const MIRROR_ROOT = "/srv/cgcp/original-sources";   // read-only mirror of the local original-sources/; no jail ever sees it

const SAFE_ID = /^[A-Za-z0-9._-]{8,80}$/;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** A stable Linux user name for a session: `cj-` and 10 hex characters of the id's hash (never the id itself). */
export function jailUser(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error("jail: not a session id");
  return "cj-" + crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 10);
}
export const jailSourcesDir = (sessionId: string, root = JAIL_ROOT): string => path.join(root, jailUser(sessionId), "sources");

/** The command that starts one session's process inside its jail: sudo to its own user, then bwrap with a new namespace for everything but the network. */
export function jailLaunch(o: { sessionId: string; cwd: string; command: string[]; root?: string; home?: string }): string[] {
  const user = jailUser(o.sessionId), cwd = path.resolve(o.cwd), home = o.home ?? path.join(JAIL_ROOT, user, "home");
  if (!path.isAbsolute(cwd) || cwd === "/" || cwd.includes("\0")) throw new Error("jail: the working folder must be an absolute folder other than /");
  if (!o.command.length) throw new Error("jail: nothing to run");
  return [
    "sudo", "-n", "-u", user, "--",
    "bwrap", "--unshare-all", "--share-net", "--die-with-parent", "--new-session", "--clearenv",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf", "--ro-bind", "/etc/ssl", "/etc/ssl",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--bind", home, "/home/session",
    "--bind", cwd, cwd,
    "--bind", jailSourcesDir(o.sessionId, o.root), path.join(cwd, "sources"),   // the one folder the broker adds single granted files to
    "--setenv", "HOME", "/home/session", "--setenv", "PATH", "/usr/bin:/bin", "--chdir", cwd,
    "--", ...o.command,
  ];
}

/** The root broker's commands that give a session ONE source file, read-only, at sources/<name>: a bind of that single file onto a placeholder, then a read-only remount. The mirror folder itself is never bound. */
export function grantMount(o: { sessionId: string; source: string; name: string; root?: string; mirror?: string }): string[][] {
  if (!SAFE_NAME.test(o.name) || o.name.startsWith(".")) throw new Error("jail: the file name is a plain name (no slash, no leading dot)");
  if (!SAFE_NAME.test(o.source) && !/^[A-Za-z0-9._:~/-]{1,300}$/.test(o.source)) throw new Error("jail: not a snapshot name");
  const mirror = path.resolve(o.mirror ?? MIRROR_ROOT), file = path.resolve(mirror, path.basename(o.source)), target = path.join(jailSourcesDir(o.sessionId, o.root), o.name);
  if (path.dirname(file) !== mirror) throw new Error("jail: the source must be a file directly in the mirror");
  return [["install", "-m", "0444", "-o", String(jailUid(o.sessionId)), "/dev/null", target], ["mount", "--bind", file, target], ["mount", "-o", "remount,bind,ro", target]];   // the owner is the numeric uid: a session container has no host user
}

/** The commands that take the file away again (the pass ended and the Worker's jail is to be cleaned): unmount, then remove the placeholder. */
export function revokeMount(o: { sessionId: string; name: string; root?: string }): string[][] {
  if (!SAFE_NAME.test(o.name) || o.name.startsWith(".")) throw new Error("jail: the file name is a plain name (no slash, no leading dot)");
  const target = path.join(jailSourcesDir(o.sessionId, o.root), o.name);
  return [["umount", target], ["rm", "-f", target]];
}

export const jailEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CGCP_JAIL === "1";

// ---- Option A: ONE CONTAINER PER SESSION, started from the VM host ----------------------------------------------------------------
// Cloud sessions run in one shared container with one user and no capabilities, so bubblewrap and per-session users cannot work there. A container per session gives the same isolation with Docker's own tools:
// its own uid, no capabilities, only its working folder and its own sources/ folder mounted. The sources folder is mounted with bind-propagation=rslave, so the ONE file the root broker binds into it on the host
// after the container started becomes visible inside (the propagation bin/jail-selftest verified for the bubblewrap variant).
export const containerName = (sessionId: string): string => "cgcp-s-" + jailUser(sessionId).slice(3);
/** A stable numeric uid in a range no real user uses (20000 to 59999), from the same hash as the user name. */
export const jailUid = (sessionId: string): number => 20000 + (parseInt(crypto.createHash("sha256").update(sessionId).digest("hex").slice(10, 18), 16) % 40000);

/** The `docker run` that starts one session's container. `env` is passed by name and value, nothing else leaks in. Pure: runs nothing. */
export function dockerRun(o: { sessionId: string; cwd: string; image: string; command: string[]; env?: Record<string, string>; root?: string; memory?: string; interactive?: boolean }): string[] {
  const cwd = path.resolve(o.cwd), uid = jailUid(o.sessionId);
  if (!path.isAbsolute(cwd) || cwd === "/" || cwd.includes("\0") || cwd.includes(",")) throw new Error("jail: the working folder must be an absolute folder other than / and without a comma");
  if (!/^[A-Za-z0-9._/:@-]{1,200}$/.test(o.image)) throw new Error("jail: not an image name");
  if (!o.command.length) throw new Error("jail: nothing to run");
  const env = Object.entries(o.env ?? {}).flatMap(([k, v]) => { if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`jail: not an environment name: ${k}`); return ["-e", `${k}=${v}`]; });
  return [
    "docker", "run", o.interactive ? "-i" : "-d", "--rm", "--name", containerName(o.sessionId), "--network", "host",
    "--user", `${uid}:${uid}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", o.memory ?? "2g",
    "--tmpfs", "/tmp", "--tmpfs", "/home/session:uid=" + uid,
    "--mount", `type=bind,source=${cwd},target=${cwd}`,
    "--mount", `type=bind,source=${jailSourcesDir(o.sessionId, o.root)},target=/home/user/sources,bind-propagation=rslave`,   // inside the container only: a mount point under the working folder would create a folder in the human's synced project
    "--workdir", cwd, "-e", "HOME=/home/session", ...env,
    o.image, ...o.command,
  ];
}
