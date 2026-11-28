import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface LockRecord {
  pid: number;
  token: string;
  startedAt: string;
  dataDir: string;
}

export class FileStoreGuardError extends Error {
  readonly code = 'FILE_STORE_IN_USE';

  constructor(message: string) {
    super(message);
    this.name = 'FileStoreGuardError';
  }
}

/**
 * A fail-closed, same-host guard for the JSON/file-backed runtime. It is not a distributed lock:
 * the file protocol cannot coordinate separate hosts or protect against hostile filesystem access.
 */
export function acquireFileStoreGuard(dataDir: string): { dataDir: string; lockPath: string; release: () => void } {
  fs.mkdirSync(dataDir, { recursive: true });
  const canonicalDataDir = fs.realpathSync(dataDir);
  const lockPath = path.join(canonicalDataDir, '.pavement-pinn-single-instance.lock');
  const token = randomUUID();
  const record: LockRecord = { pid: process.pid, token, startedAt: new Date().toISOString(), dataDir: canonicalDataDir };
  let fd: number;

  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let existing: Partial<LockRecord> = {};
    try { existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockRecord>; } catch { /* incomplete lock: refuse safely */ }
    const pid = Number.isInteger(existing.pid) ? existing.pid : null;
    const alive = pid !== null && pidIsAlive(pid);
    const owner = pid === null ? 'owner is unreadable' : alive ? `owner PID ${pid} is still running` : `recorded PID ${pid} is not running`;
    throw new FileStoreGuardError(
      `File-backed PAVEMENT-PINN store is already guarded (${owner}). DATA_DIR: ${canonicalDataDir}. ` +
      `If the owner is confirmed stopped, inspect and remove the stale lock manually: ${lockPath}`
    );
  }

  try {
    fs.writeFileSync(fd, JSON.stringify(record));
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch { /* keep the original startup error */ }
    throw error;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockRecord>;
      if (current.token === token && current.pid === process.pid) fs.unlinkSync(lockPath);
    } catch { /* never remove a lock we cannot prove belongs to this runtime */ }
  };
  process.once('exit', release);
  return { dataDir: canonicalDataDir, lockPath, release };
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
