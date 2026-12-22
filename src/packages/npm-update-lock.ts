import { randomUUID } from 'crypto';
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';

const LOCK_NAME = '.claude-gateway-update.lock';
const PIDLESS_LOCK_GRACE_MS = 60_000;

interface LockSnapshot {
  content: string;
  identity: string;
  movedIdentity: string;
  mtimeMs: number;
}

function snapshot(file: string): LockSnapshot | undefined {
  try {
    const stat = lstatSync(file, { bigint: true });
    // Never follow or remove a symlink, directory or device at the lock path.
    if (!stat.isFile()) throw new Error(`update lock is not a regular file: ${file}`);
    const content = readFileSync(file, 'utf8');
    return {
      content,
      identity: JSON.stringify([content, String(stat.dev), String(stat.ino), String(stat.mtimeNs), String(stat.ctimeNs)]),
      movedIdentity: JSON.stringify([content, String(stat.dev), String(stat.ino), String(stat.mtimeNs)]),
      mtimeMs: Number(stat.mtimeMs),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Legacy PID-only locks have no start identity. On Linux, only reclaim a live
 * PID when its kernel start time is later than the lock was written.
 * Unknown start time (including other platforms) must preserve the owner. */
function legacyStale(lock: LockSnapshot): boolean {
  const pid = Number(lock.content.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) {
    return Date.now() - lock.mtimeMs > PIDLESS_LOCK_GRACE_MS;
  }
  // The SQLite transaction excludes any active updated caller in this process.
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return false;
  try {
    const boot = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'));
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
    if (!boot || !/^\d+$/.test(ticks ?? '')) return false;
    // Linux exposes these counters in USER_HZ (100 on supported x64/arm64).
    // btime has second precision: require a full second beyond the lock time.
    const started = Number(boot[1]) * 1000 + Number(ticks) * 10;
    return Number.isFinite(started) && started > lock.mtimeMs + 1000;
  } catch {
    return false;
  }
}

function assertRegularIfPresent(file: string): void {
  try {
    if (!lstatSync(file).isFile()) throw new Error(`update lock is not a regular file: ${file}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Hold a kernel-backed SQLite write lock for the entire update. The database
 * is permanent: unlinking it would let two processes lock different inodes.
 * A crash releases the transaction automatically, without PID/timeout guesses.
 * The plain PID file remains for compatibility with older gateway versions. */
export function acquireUpdateLock(npmRoot: string): (() => void) | null {
  const file = join(npmRoot, LOCK_NAME);
  const marker = `${file}.owner`;
  const database = `${file}.sqlite`;
  assertRegularIfPresent(database);
  const db = new DatabaseSync(database);
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    // Do not turn permission errors or corruption into a misleading "busy".
    const code = (error as Error & { errcode?: number }).errcode;
    if (code === 5 || code === 6) return null; // SQLITE_BUSY / SQLITE_LOCKED
    throw error;
  }

  try {
    const seen = snapshot(file);
    if (seen) {
      assertRegularIfPresent(marker);
      let previous: string | undefined;
      try { previous = readFileSync(marker, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      // A matching marker identifies a lock created under this SQLite mutex.
      // Acquiring the transaction proves that its owner has already gone.
      if (previous !== seen.identity && !legacyStale(seen)) {
        db.close();
        return null;
      }
      // Older updaters do not take the SQLite mutex. Recheck before moving,
      // then verify the exact inode moved rather than deleting by pathname.
      if (snapshot(file)?.identity !== seen.identity) {
        db.close();
        return null;
      }
      const claimed = `${file}.stale-${randomUUID()}`;
      try { renameSync(file, claimed); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        db.close();
        return null;
      }
      if (snapshot(claimed)?.movedIdentity !== seen.movedIdentity) {
        // Never overwrite a third owner's lock when returning the moved file.
        try { linkSync(claimed, file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        unlinkSync(claimed);
        db.close();
        return null;
      }
      unlinkSync(claimed);
    }
    writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    const owned = snapshot(file)!;
    assertRegularIfPresent(marker);
    // Replace the directory entry, never truncate a possibly hard-linked inode.
    try { unlinkSync(marker); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    writeFileSync(marker, owned.identity, { flag: 'wx', mode: 0o600 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        if (snapshot(file)?.identity === owned.identity) {
          unlinkSync(file);
          unlinkSync(marker);
        }
      } finally {
        db.close();
      }
    };
  } catch (error) {
    db.close();
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}
