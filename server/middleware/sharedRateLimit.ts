import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

type Bucket = { count: number; resetAt: number };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** File-backed fixed-window limiter. Atomic lock + rename coordinates workers sharing DATA_DIR. */
export function sharedRateLimit(file: string, route: string, limit: number, windowMs: number, keyFn?: (req: Request) => string) {
  const lockFile = `${file}.lock`;
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await mkdir(path.dirname(file), { recursive: true });
      const start = Date.now();
      let lock;
      while (!lock) {
        try { lock = await open(lockFile, 'wx', 0o600); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const age = await stat(lockFile).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
          if (age > 30_000) await unlink(lockFile).catch(() => undefined);
          else if (Date.now() - start > 2_000) throw new Error('shared rate-limit lock unavailable');
          else await pause(10);
        }
      }
      try {
        const now = Date.now();
        let state: Record<string, Bucket> = {};
        try { state = JSON.parse(await readFile(file, 'utf8')) as Record<string, Bucket>; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const identity = keyFn?.(req) ?? req.ip ?? 'unknown';
        const key = `${route}:${createHash('sha256').update(identity).digest('hex')}`;
        let bucket = state[key];
        if (!bucket || bucket.resetAt <= now) bucket = state[key] = { count: 0, resetAt: now + windowMs };
        bucket.count++;
        for (const [k, v] of Object.entries(state)) if (v.resetAt <= now) delete state[k];
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        await rename(tmp, file);
        if (bucket.count > limit) {
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
          res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' } });
          return;
        }
      } finally {
        await lock.close();
        await unlink(lockFile).catch(() => undefined);
      }
      next();
    } catch {
      // Fail closed when durable abuse controls cannot be updated.
      res.status(503).json({ success: false, error: { code: 'RATE_LIMIT_UNAVAILABLE', message: 'This service is temporarily unavailable.' } });
    }
  };
}
