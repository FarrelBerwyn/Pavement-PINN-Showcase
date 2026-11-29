import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface LockRecord {
  pid: number;
  token: string;
  /** When the lock was written (ISO). Always at or after the owner's own start. */
  startedAt: string;
  dataDir: string;
  /** Host (or container) that wrote the lock. PIDs only mean something on the same host. */
  hostname?: string;
  /** Linux boot id (/proc/sys/kernel/random/boot_id); null where the platform has none. */
  bootId?: string | null;
}

export interface HostIdentity {
  pid: number;
  hostname: string;
  bootId: string | null;
  /** Wall-clock start of this process (ms since epoch). */
  processStartedAtMs: number;
}

export interface StaleLockVerdict {
  stale: boolean;
  /** Why the lock is (or cannot be proven) stale. English, for the operator log. */
  reason: string;
}

export interface GuardOptions {
  /** Where recoveries are reported. Defaults to console.warn. */
  log?: (message: string) => void;
  /** Tests only: pretend to be another host, boot or process start. */
  identity?: Partial<HostIdentity>;
}

export interface FileStoreGuard {
  dataDir: string;
  lockPath: string;
  release: () => void;
  /** Present when a proven-stale lock was removed to start this runtime. */
  recovered?: { reason: string; previous: Partial<LockRecord> };
}

export class FileStoreGuardError extends Error {
  readonly code = 'FILE_STORE_IN_USE';

  constructor(message: string) {
    super(message);
    this.name = 'FileStoreGuardError';
  }
}

const LOCK_NAME = '.pavement-pinn-single-instance.lock';
/** Tokens of the locks this process holds right now: such a lock is never stale. */
const heldTokens = new Set<string>();

export function currentHostIdentity(): HostIdentity {
  return { pid: process.pid, hostname: os.hostname(), bootId: readBootId(), processStartedAtMs: Math.floor(performance.timeOrigin) };
}

/**
 * Decides whether an existing lock is PROVEN to belong to a process that no longer runs. Anything
 * short of proof keeps the lock (fail closed): an unreadable lock, a lock from an older version
 * without host identity, a lock from another host or container, or an owner PID that answers.
 *
 * Proof is one of, always on the same hostname:
 * - the host rebooted since the lock was written (Linux boot id changed);
 * - the recorded PID is this very process, and the lock was written before this process started
 *   (a restarted container runs as PID 1 again: the earlier PID 1 has ended);
 * - the recorded PID does not exist on this host (ESRCH).
 */
export function judgeExistingLock(existing: unknown, me: HostIdentity): StaleLockVerdict {
  const lock = (existing && typeof existing === 'object' ? existing : {}) as Partial<LockRecord>;
  if (!Number.isInteger(lock.pid) || (lock.pid as number) <= 0 || typeof lock.token !== 'string' || !lock.token) {
    return { stale: false, reason: 'owner is unreadable' };
  }
  const pid = lock.pid as number;
  if (typeof lock.hostname !== 'string' || !lock.hostname) {
    return { stale: false, reason: `lock of PID ${pid} has no host identity (written by an older version), so its owner cannot be checked` };
  }
  if (lock.hostname !== me.hostname) {
    return { stale: false, reason: `lock was written on another host or container ("${lock.hostname}"), whose processes cannot be checked from "${me.hostname}"` };
  }
  if (heldTokens.has(lock.token)) return { stale: false, reason: `owner PID ${pid} is this process, which still holds the lock` };
  if (typeof lock.bootId === 'string' && lock.bootId && me.bootId && lock.bootId !== me.bootId) {
    return { stale: true, reason: `host "${me.hostname}" rebooted since the lock was written (boot id ${lock.bootId} -> ${me.bootId}), so PID ${pid} from that boot has ended` };
  }
  if (pid === me.pid) {
    const written = typeof lock.startedAt === 'string' ? Date.parse(lock.startedAt) : NaN;
    if (Number.isFinite(written) && written < me.processStartedAtMs) {
      return { stale: true, reason: `recorded PID ${pid} is this process itself, which started after the lock was written (${lock.startedAt}): the earlier process with that PID (e.g. PID 1 in a restarted container) has ended` };
    }
    return { stale: false, reason: `recorded PID ${pid} is this process, but the lock was not written before this process started` };
  }
  if (pidIsAlive(pid)) return { stale: false, reason: `owner PID ${pid} is still running on "${me.hostname}"` };
  return { stale: true, reason: `recorded PID ${pid} is not running on "${me.hostname}"` };
}

/**
 * A fail-closed, same-host guard for the JSON/file-backed runtime. It is not a distributed lock:
 * the file protocol cannot coordinate separate hosts or protect against hostile filesystem access.
 *
 * A lock left by a crash is removed automatically only when `judgeExistingLock` proves its owner
 * has ended; the removal happens under a second, exclusive recovery lock (so two starters cannot
 * both "recover" and both run) and is always logged. Everything else refuses to start.
 */
export function acquireFileStoreGuard(dataDir: string, options: GuardOptions = {}): FileStoreGuard {
  fs.mkdirSync(dataDir, { recursive: true });
  const canonicalDataDir = fs.realpathSync(dataDir);
  const lockPath = path.join(canonicalDataDir, LOCK_NAME);
  const me: HostIdentity = { ...currentHostIdentity(), ...options.identity };
  const log = options.log ?? ((message: string) => console.warn(message));
  const token = randomUUID();
  const record: LockRecord = { pid: me.pid, token, startedAt: new Date().toISOString(), dataDir: canonicalDataDir, hostname: me.hostname, bootId: me.bootId };

  let recovered: FileStoreGuard['recovered'];
  let fd = tryCreate(lockPath);
  if (fd === null) {
    const first = readLock(lockPath);
    if (first === MISSING) {
      // The owner released it between our attempt and the read: one more normal attempt.
      fd = tryCreate(lockPath);
      if (fd === null) throw refusal('the lock changed owner while starting', canonicalDataDir, lockPath);
    } else {
      const verdict = judgeExistingLock(first, me);
      if (!verdict.stale) throw refusal(verdict.reason, canonicalDataDir, lockPath);
      const previous = first as Partial<LockRecord>;
      fd = recoverStaleLock(lockPath, previous, me, canonicalDataDir, () => log(
        `[file-store-guard] RECOVERED a stale single-instance lock in ${canonicalDataDir}: ${verdict.reason}. ` +
        `Previous owner: pid=${previous.pid} hostname=${previous.hostname ?? '?'} bootId=${previous.bootId ?? '-'} lockedAt=${previous.startedAt ?? '?'}. ` +
        `New owner: pid=${me.pid} hostname=${me.hostname}. Lock: ${lockPath}`)).fd;
      recovered = { reason: verdict.reason, previous };
    }
  }

  try {
    fs.writeFileSync(fd, JSON.stringify(record));
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch { /* keep the original startup error */ }
    throw error;
  }
  heldTokens.add(token);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    heldTokens.delete(token);
    try { fs.closeSync(fd as number); } catch { /* already closed */ }
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockRecord>;
      if (current.token === token && current.pid === me.pid) fs.unlinkSync(lockPath);
    } catch { /* never remove a lock we cannot prove belongs to this runtime */ }
  };
  process.once('exit', release);
  return { dataDir: canonicalDataDir, lockPath, release, ...(recovered ? { recovered } : {}) };
}

/**
 * Removes a stale lock and creates ours while holding `<lock>.recovery` exclusively. Under that
 * lock the stale lock is read and judged again, and must still be the very lock judged before
 * (same token); otherwise someone else got there first and we refuse. A starter that does not
 * see the stale lock at all only ever creates (never removes), so at most one process ends up
 * holding the lock.
 */
function recoverStaleLock(lockPath: string, judged: Partial<LockRecord>, me: HostIdentity, dataDir: string, logRemoval: () => void): { fd: number } {
  const recoveryPath = `${lockPath}.recovery`;
  const recoveryFd = tryCreate(recoveryPath);
  if (recoveryFd === null) {
    throw refusal(`another process is recovering the stale lock right now (or a recovery was interrupted; if no PAVEMENT-PINN process runs, remove ${recoveryPath})`, dataDir, lockPath);
  }
  try {
    fs.writeFileSync(recoveryFd, JSON.stringify({ pid: me.pid, hostname: me.hostname, at: new Date().toISOString() }));
    const again = readLock(lockPath);
    if (again === MISSING) {
      // Released or recovered between our two reads; take it the normal way or refuse.
      const fd = tryCreate(lockPath);
      if (fd === null) throw refusal('the lock changed owner during recovery', dataDir, lockPath);
      return { fd };
    }
    const lock = again as Partial<LockRecord>;
    const verdict = judgeExistingLock(lock, me);
    if (!verdict.stale || lock.token !== judged.token) throw refusal(verdict.stale ? 'the lock changed owner during recovery' : verdict.reason, dataDir, lockPath);
    fs.unlinkSync(lockPath);
    logRemoval(); // logged the moment it is removed, whatever happens next
    const fd = tryCreate(lockPath);
    if (fd === null) throw refusal('another process took the lock during recovery', dataDir, lockPath);
    return { fd };
  } finally {
    try { fs.closeSync(recoveryFd); } catch { /* already closed */ }
    try { fs.unlinkSync(recoveryPath); } catch { /* nothing to clean */ }
  }
}

const MISSING = Symbol('missing');

function readLock(lockPath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return MISSING;
    return {}; // incomplete or corrupt lock: unreadable, so refuse safely
  }
}

function tryCreate(file: string): number | null {
  try {
    return fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}

function refusal(reason: string, dataDir: string, lockPath: string): FileStoreGuardError {
  return new FileStoreGuardError(
    `File-backed PAVEMENT-PINN store is already guarded (${reason}). DATA_DIR: ${dataDir}. ` +
    `The lock is removed automatically only when its owner is proven stopped. ` +
    `If the owner is confirmed stopped, inspect and remove the stale lock manually: ${lockPath}`
  );
}

function readBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return id || null;
  } catch {
    return null;
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
