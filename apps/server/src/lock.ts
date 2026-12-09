import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { BridgeError } from "@openbot-zalo/core";
/** Advisory inter-process lock on a *separate* SQLite file. OS releases it after a crash. */
export function lockDataDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (
    !st.isDirectory() ||
    realpathSync(dir) !== resolve(dir) ||
    (st.mode & 0o077) !== 0 ||
    st.uid !== process.getuid?.()
  )
    throw new BridgeError(
      "configuration",
      "DATA_DIR must be a private, owned directory on local disk (mode 0700, no symlinks)",
    );
  const db = new Database(join(dir, "supervisor.lock.db"), { create: true });
  try {
    db.exec(
      "PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER)",
    );
  } catch {
    db.close();
    throw new BridgeError("lock-unavailable", "Cannot obtain single-supervisor lock for DATA_DIR");
  }
  return () => db.close();
}
