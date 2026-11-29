import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

type Entry = { digest: string; expiresAt: number; state: 'RESERVED' | 'PROCESSING' | 'COMPLETE'; startedAt?: number; operationAt?: string; leaseUntil?: number; processingOwner?: string; status?: number; body?: unknown };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export type IdempotencyFaultBoundary = 'AFTER_RESERVATION' | 'AFTER_PROCESSING_STATE' | 'BEFORE_RESPONSE_JOURNAL_COMMIT' | 'AFTER_RESPONSE_JOURNAL_COMMIT';
class IdempotencyLockTimeout extends Error {}

/** Durable idempotency for a shared DATA_DIR. PROCESSING reservations serialize concurrent submits. */
export function idempotency(file: string, recover?: (correlationId: string) => { status: number; body: unknown } | null, options: { leaseMs?: number; lockWaitMs?: number; fault?: (boundary: IdempotencyFaultBoundary) => void } = {}) {
  const lockPath = `${file}.lock`;
  const leaseMs = Math.max(1, options.leaseMs ?? 120_000);
  // All keys in one journal serialize on its lock. Permit scheduler/filesystem stalls
  // under parallel test or host load; the bound remains finite and clients can retry.
  const lockWaitMs = Math.max(100, options.lockWaitMs ?? 10_000);
  const transact = async <T>(fn: (entries: Record<string, Entry>) => T): Promise<T> => {
    await mkdir(path.dirname(file), { recursive: true });
    const started = Date.now();
    let lock;
    while (!lock) {
      try { lock = await open(lockPath, 'wx', 0o600); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows can report EPERM for wx collision with an existing exclusive lock;
        // EACCES is treated as contention only when the lock path is confirmed present.
        const occupied = code === 'EEXIST' || code === 'EPERM' || (code === 'EACCES' && await stat(lockPath).then(() => true).catch(() => false));
        if (!occupied) throw error;
        const age = await stat(lockPath).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
        if (age > 30_000) await unlink(lockPath).catch(() => undefined);
        else if (Date.now() - started > lockWaitMs) throw new IdempotencyLockTimeout('idempotency store lock wait expired');
        else await delay(10);
      }
    }
    try {
      let entries: Record<string, Entry> = {};
      try { entries = JSON.parse(await readFile(file, 'utf8')) as Record<string, Entry>; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const now = Date.now();
      for (const [key, value] of Object.entries(entries)) if (value.expiresAt <= now) delete entries[key];
      const before = JSON.stringify(entries);
      const result = fn(entries);
      const serialized = JSON.stringify(entries);
      if (serialized === before) return result;
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      const out = await open(tmp, 'wx', 0o600);
      try { await out.writeFile(serialized); await out.sync(); } finally { await out.close(); }
      await rename(tmp, file);
      let dirFd;
      try { dirFd = await open(path.dirname(file), 'r'); await dirFd.sync(); } catch { /* directory fsync is unsupported on some platforms */ }
      finally { await dirFd?.close(); }
      return result;
    } finally { await lock.close(); await unlink(lockPath).catch(() => undefined); }
  };
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.get('Idempotency-Key');
    if (key && !/^[A-Za-z0-9_-]{16,128}$/.test(key)) {
      res.status(400).json({ success: false, error: { code: 'IDEMPOTENCY_KEY_INVALID', message: 'The Idempotency-Key is invalid.' } }); return;
    }
    const session = req.get('x-v5-session') ?? '';
    const digest = createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
    // Compatibility for older clients: identical payloads from the same signed session dedupe.
    const scope = createHash('sha256').update(`${session}:${key ?? `legacy-${digest}`}`).digest('hex');
    try {
      const deadline = Date.now() + 30_000;
      let reservation: { type: 'CONFLICT' } | { type: 'REPLAY'; status: number; body: unknown } | { type: 'IN_PROGRESS' } | { type: 'NEW'; owner: string; operationAt: string };
      do {
        reservation = await transact((entries) => {
        const current = entries[scope];
        if (current && current.digest !== digest) return { type: 'CONFLICT' as const };
        if (current?.state === 'COMPLETE') return { type: 'REPLAY' as const, status: current.status!, body: current.body };
        // Recover abandoned reservations after process death using a bounded lease.
        if (current && (current.leaseUntil ?? (current.startedAt ?? 0) + leaseMs) > Date.now()) return { type: 'IN_PROGRESS' as const };
        const recovered = recover?.(scope);
        if (recovered) {
          entries[scope] = { ...current!, digest, expiresAt: Date.now() + 24 * 60 * 60_000, state: 'COMPLETE', status: recovered.status, body: recovered.body };
          return { type: 'REPLAY' as const, ...recovered };
        }
        const owner = randomUUID();
        const startedAt = current?.startedAt ?? Date.now();
        const operationAt = current?.operationAt ?? new Date(startedAt).toISOString();
        entries[scope] = { digest, expiresAt: Date.now() + 24 * 60 * 60_000, startedAt, operationAt, leaseUntil: Date.now() + leaseMs, processingOwner: owner, state: 'RESERVED' };
        return { type: 'NEW' as const, owner, operationAt };
        });
        if (reservation.type !== 'IN_PROGRESS') break;
        await delay(100);
      } while (Date.now() < deadline);
      if (reservation.type === 'CONFLICT') { res.status(409).json({ success: false, error: { code: 'IDEMPOTENCY_CONFLICT', message: 'This key was already used for a different request.' } }); return; }
      if (reservation.type === 'IN_PROGRESS') { res.setHeader('Retry-After', '2'); res.status(503).json({ success: false, error: { code: 'IDEMPOTENCY_RETRY', message: 'Submission is still processing. Retry with the same Idempotency-Key.' } }); return; }
      if (reservation.type === 'REPLAY') { res.status(reservation.status).json(reservation.body); return; }
      const owner = reservation.owner;
      options.fault?.('AFTER_RESERVATION');
      const promoted = await transact((entries) => {
        const current = entries[scope];
        if (!current || current.processingOwner !== owner || current.state !== 'RESERVED') return false;
        entries[scope] = { ...current, state: 'PROCESSING' };
        return true;
      });
      if (!promoted) { res.status(503).json({ success: false, error: { code: 'IDEMPOTENCY_RETRY', message: 'Retry this submission with the same Idempotency-Key.' } }); return; }
      options.fault?.('AFTER_PROCESSING_STATE');
      const originalJson = res.json.bind(res);
      (req.body as Record<string, unknown>).__idempotencyCorrelationId = scope;
      (req.body as Record<string, unknown>).__idempotencyAt = reservation.operationAt;
      res.json = ((body: unknown) => {
        try { options.fault?.('BEFORE_RESPONSE_JOURNAL_COMMIT'); }
        catch { res.status(503).end(); return res; }
        // A server error is not an answer to keep: release the key so the same request may be retried.
        // 2xx and 4xx answers are kept and replayed as before.
        const failed = res.statusCode >= 500;
        void transact((entries) => { const current = entries[scope]; if (current?.digest === digest && current.processingOwner === owner) { if (failed) delete entries[scope]; else entries[scope] = { ...current, state: 'COMPLETE', status: res.statusCode, body }; } return undefined; })
          .then(() => { options.fault?.('AFTER_RESPONSE_JOURNAL_COMMIT'); originalJson(body); })
          .catch(() => { if (!res.headersSent) res.status(503).end(); });
        return res;
      }) as Response['json'];
      next();
    } catch (error) {
      if (error instanceof IdempotencyLockTimeout) {
        res.setHeader('Retry-After', '2');
        res.status(503).json({ success: false, error: { code: 'IDEMPOTENCY_RETRY', message: 'Submission journal is busy. Retry with the same Idempotency-Key.' } });
        return;
      }
      res.status(503).json({ success: false, error: { code: 'IDEMPOTENCY_UNAVAILABLE', message: 'This service is temporarily unavailable.' } });
    }
  };
}
