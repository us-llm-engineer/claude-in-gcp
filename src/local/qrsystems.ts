// The global index of systems of refs, read side. qr itself writes it (skills/quick-read/scripts/qr: "The global index of systems of refs"); the daemon only reads it, so
// a work-hash and a DOC~UUID each name ONE qr and no qr path has to be built in. One SQLite file in the fixed global folder; QR_SUBSCRIPTIONS overrides the folder (tests).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const indexFile = (): string => path.join(process.env.QR_SUBSCRIPTIONS || path.join(os.homedir(), ".claude", "qr-subscriptions"), "systems.sqlite");
export interface SystemOf { qr_bin: string; qr_dir: string; key?: string }

// One qr. A system is a DATA folder (qr_dir) and holds no qr;
// the one qr is the quick-read skill's own script, told the system with QR_SYSTEM. The skills are mirrored one way into the cloud container at the same path,
// so the command a cloud peer runs and the script the broker runs here are the same path. qr_bin in the index is kept for older readers only.
/** The one qr. CGCP_QR_SCRIPT replaces it (tests). */
export const oneQr = (): string => process.env.CGCP_QR_SCRIPT || path.join(os.homedir(), ".claude", "skills", "quick-read", "scripts", "qr");
/** The environment of one qr run on the system folder `dir`. */
export const qrEnv = (dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, ...extra, QR_SYSTEM: dir });
/** A pinned qr in the configuration names a system: a folder, or (older configurations) a qr path inside it. */
export const systemDirOf = (pinned: string): string => (path.basename(pinned) === "qr" ? path.dirname(pinned) : pinned);

function readIndex<T>(fn: (db: DatabaseSync) => T): T | null {
  const f = indexFile();
  if (!fs.existsSync(f)) return null;
  let db: DatabaseSync | undefined;
  try { db = new DatabaseSync(f, { readOnly: true }); return fn(db); } catch { return null; } finally { try { db?.close(); } catch { /* ignored */ } }
}

/** The ONE system that holds DOC~UUID (the UUID may be cut to 8 or more characters). null: unknown to the index; {error}: held by several systems. Same rules as `qr systems resolve-ref`. */
export function systemOfRef(doc: string, uuid: string): SystemOf | { error: string } | null {
  const u = uuid.toLowerCase();
  if (u.length < 8) return null;
  return readIndex((db) => {
    if (db.prepare("SELECT 1 FROM system_ref_conflict WHERE doc = ? AND substr(uuid, 1, ?) = ?").get(doc, u.length, u)) return { error: `${doc}~${uuid} is held by more than one system of references (qr systems check): it names no single qr` };
    let rows = db.prepare("SELECT DISTINCT s.qr_bin, s.qr_dir FROM system_ref r JOIN system s ON s.key = r.system_key WHERE r.doc = ? AND r.uuid = ?").all(doc, u) as unknown as SystemOf[];
    if (!rows.length) rows = db.prepare("SELECT DISTINCT s.qr_bin, s.qr_dir FROM system_ref r JOIN system s ON s.key = r.system_key WHERE r.doc = ? AND substr(r.uuid, 1, ?) = ?").all(doc, u.length, u) as unknown as SystemOf[];
    if (rows.length > 1) return { error: `${doc}~${uuid} is held by ${rows.length} systems: ${rows.map((r) => r.qr_dir).join(", ")}` };
    return rows[0] ?? null;
  });
}

/** The ONE system that issued this work-hash (looked up by its SHA-256: the index never holds the hash), and the peer it belongs to. */
export function systemOfWorkHash(hash: string): (SystemOf & { peer: string }) | null {
  const h = crypto.createHash("sha256").update(hash.trim()).digest("hex");
  return readIndex((db) => (db.prepare("SELECT s.qr_bin, s.qr_dir, w.peer FROM system_work_hash w JOIN system s ON s.key = w.system_key WHERE w.hash_sha256 = ?").get(h) as unknown as (SystemOf & { peer: string }) | undefined) ?? null);
}

/** The systems in which this peer already has a work-hash (a peer name is one per system). */
export function systemsOfPeer(peer: string): SystemOf[] {
  return readIndex((db) => db.prepare("SELECT DISTINCT s.qr_bin, s.qr_dir FROM system_work_hash w JOIN system s ON s.key = w.system_key WHERE w.peer = ?").all(peer) as unknown as SystemOf[]) ?? [];
}

/** Every registered system whose data folder still exists (its refs.sqlite; since 2026-11-25 a system holds no qr). */
export function registeredSystems(): SystemOf[] {
  return (readIndex((db) => db.prepare("SELECT key, qr_bin, qr_dir FROM system ORDER BY qr_dir").all() as unknown as SystemOf[]) ?? []).filter((s) => fs.existsSync(path.join(s.qr_dir, "refs.sqlite")));
}

/** The registered systems that at least one project has subscribed to (a file <key>__<project id>.json in the subscription folder): the systems in active use. */
export function subscribedSystems(): SystemOf[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.dirname(indexFile())); } catch { return []; }
  const keys = new Set(names.map((n) => /^([0-9a-f]{16})__[0-9a-f-]{36}\.json$/.exec(n)?.[1]).filter((k): k is string => !!k));
  return registeredSystems().filter((s) => s.key && keys.has(s.key));
}

/** The folder of every system in the index, existing or not (a mirror must keep a vanished system's databases off the cloud too). */
export function indexedSystemDirs(): string[] {
  return readIndex((db) => (db.prepare("SELECT qr_dir FROM system").all() as unknown as { qr_dir: string }[]).map((r) => r.qr_dir)) ?? [];
}
