/**
 * One runtime, several ports (2026-10-18): alias ports answer with the same runtime id, data
 * store and sessions; a port that is already taken makes startup fail without touching its holder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { startServer } from '../../server/runtime/startServer';
import { loadServerConfig } from '../../server/config/env';
import { acquireFileStoreGuard } from '../../server/runtime/fileStoreGuard';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

test('alias ports reach the same runtime, store and session signer', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pinn-ports-'));
  const [a, b] = [await freePort(), await freePort()];
  const config = { ...loadServerConfig({ DATA_DIR: dir, NODE_ENV: 'production' } as NodeJS.ProcessEnv), host: '127.0.0.1' };
  const runtime = await startServer({ config, port: a, aliasPorts: [b] });
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const idA = await fetch(`http://127.0.0.1:${a}/api/runtime`).then((r) => r.json());
  const idB = await fetch(`http://127.0.0.1:${b}/api/runtime`).then((r) => r.json());
  assert.equal(idA.runtimeId, idB.runtimeId);
  assert.equal(idA.dataStore.storeId, idB.dataStore.storeId);
  assert.deepEqual(idA.ports, { primary: a, aliases: [b] });
  assert.equal(idB.requestPort, b);
  assert.doesNotMatch(JSON.stringify(idA), new RegExp(dir.replace(/[\\.]/g, '.')), 'no absolute store path in the response');

  // A session made through one port is valid through the other (one signer).
  const session = await fetch(`http://127.0.0.1:${a}/api/auth/anonymous`, { method: 'POST' }).then((r) => r.json());
  const me = await fetch(`http://127.0.0.1:${b}/api/auth/me`, { headers: { authorization: `Bearer ${session.token}` } }).then((r) => r.json());
  assert.equal(me.actor?.id, session.actor.id);

  const lockPath = path.join(dir, '.pavement-pinn-single-instance.lock');
  assert.equal(existsSync(lockPath), true, 'runtime owns a data-directory lock while serving');
  await assert.rejects(startServer({ config, port: await freePort() }), (error: NodeJS.ErrnoException) => error.code === 'FILE_STORE_IN_USE');
  await runtime.close();
  assert.equal(existsSync(lockPath), false, 'graceful close releases only this runtime lock');
  const restarted = await startServer({ config, port: await freePort() });
  await restarted.close();
});

test('a taken port makes startup fail and leaves its holder running', async (t) => {
  const holder = http.createServer((_req, res) => res.end('holder'));
  await new Promise<void>((r) => holder.listen(0, '127.0.0.1', () => r()));
  const taken = (holder.address() as AddressInfo).port;
  const dir = mkdtempSync(path.join(tmpdir(), 'pinn-ports-'));
  t.after(() => {
    holder.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = { ...loadServerConfig({ DATA_DIR: dir, NODE_ENV: 'production' } as NodeJS.ProcessEnv), host: '127.0.0.1' };
  await assert.rejects(startServer({ config, port: taken }), (e: NodeJS.ErrnoException) => e.code === 'EADDRINUSE');
  assert.equal(existsSync(path.join(dir, '.pavement-pinn-single-instance.lock')), false, 'startup failure after lock acquisition releases the lock');
  assert.equal(await fetch(`http://127.0.0.1:${taken}/`).then((r) => r.text()), 'holder');
});

// A lock from an older version carries no hostname, so its owner cannot be proven stopped
// (server/runtime/fileStoreGuard.ts): it must still fail closed.
test('a stale data-directory lock fails closed and is preserved for operator inspection', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pinn-ports-'));
  const lockPath = path.join(dir, '.pavement-pinn-single-instance.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, token: 'stale-fixture', startedAt: '2026-01-01T00:00:00.000Z', dataDir: dir }));
  const config = { ...loadServerConfig({ DATA_DIR: dir, NODE_ENV: 'production' } as NodeJS.ProcessEnv), host: '127.0.0.1' };
  try {
    await assert.rejects(startServer({ config, port: await freePort() }), (error: NodeJS.ErrnoException) => error.code === 'FILE_STORE_IN_USE' && /remove the stale lock manually/.test(error.message));
    assert.equal(existsSync(lockPath), true, 'startup must not guess that a lock is stale and remove it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a separate server process cannot use the same data directory until its owner exits', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pinn-ports-cross-process-'));
  const config = { ...loadServerConfig({ DATA_DIR: dir, NODE_ENV: 'test' } as NodeJS.ProcessEnv), host: '127.0.0.1', port: 0 };
  const startServerPath = path.resolve('server/runtime/startServer.ts');
  const loadConfigPath = path.resolve('server/config/env.ts');
  const childCode = `
    const { startServer } = require(${JSON.stringify(startServerPath)});
    const { loadServerConfig } = require(${JSON.stringify(loadConfigPath)});
    const config = { ...loadServerConfig({ DATA_DIR: process.argv[1], NODE_ENV: 'test' }), host: '127.0.0.1', port: 0 };
    startServer({ config }).then((runtime) => {
      process.stdout.write('LOCK_HELD\\n');
      setTimeout(() => runtime.close().then(() => process.exit(0)), 500);
    }).catch((error) => { console.error(error); process.exit(1); });
  `;
  let child: ReturnType<typeof spawn> | undefined;
  t.after(() => {
    child?.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  child = spawn(process.execPath, ['-r', 'tsx/cjs', '-e', childCode, dir], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const exited = new Promise<void>((resolve, reject) => {
    child!.once('error', reject);
    child!.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Child runtime exited with ${code}: ${output}`)));
  });
  await new Promise<void>((resolve, reject) => {
    child!.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('LOCK_HELD')) resolve();
    });
    child!.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child!.once('error', reject);
    child!.once('exit', (code) => {
      if (!output.includes('LOCK_HELD')) reject(new Error(`Child runtime exited before acquiring its lock (${code}): ${output}`));
    });
  });

  await assert.rejects(startServer({ config }), (error: NodeJS.ErrnoException) => error.code === 'FILE_STORE_IN_USE');
  await exited;
  const restarted = await startServer({ config });
  await restarted.close();
});

test('guard release preserves a lock file whose ownership token changed', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pinn-lock-owner-'));
  const guard = acquireFileStoreGuard(dir);
  t.after(() => {
    guard.release();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(guard.lockPath, JSON.stringify({ pid: process.pid, token: 'replacement-owner' }));
  guard.release();
  assert.equal(existsSync(guard.lockPath), true, 'a runtime must not unlink a lock it cannot prove it owns');
});

test('a lock left by a SIGKILLed server process is recovered by the next start, with a log line', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pinn-ports-crash-'));
  const config = { ...loadServerConfig({ DATA_DIR: dir, NODE_ENV: 'test' } as NodeJS.ProcessEnv), host: '127.0.0.1', port: 0 };
  const childCode = `
    const { startServer } = require(${JSON.stringify(path.resolve('server/runtime/startServer.ts'))});
    const { loadServerConfig } = require(${JSON.stringify(path.resolve('server/config/env.ts'))});
    const config = { ...loadServerConfig({ DATA_DIR: process.argv[1], NODE_ENV: 'test' }), host: '127.0.0.1', port: 0 };
    startServer({ config }).then(() => process.stdout.write('LOCK_HELD\\n')).catch((error) => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-r', 'tsx/cjs', '-e', childCode, dir], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (c: Buffer) => { output += c.toString(); if (output.includes('LOCK_HELD')) resolve(); });
    child.stderr!.on('data', (c: Buffer) => { output += c.toString(); });
    child.once('exit', (code) => reject(new Error(`child exited early (${code}): ${output}`)));
  });
  const lockPath = path.join(realpathSync(dir), '.pavement-pinn-single-instance.lock');
  const crashed = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(crashed.pid, child.pid);
  child.removeAllListeners('exit');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill('SIGKILL'); });
  assert.equal(existsSync(lockPath), true, 'SIGKILL leaves the lock behind');

  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
  const restarted = await startServer({ config });
  try {
    const line = warnings.find((w) => w.includes('RECOVERED a stale single-instance lock')) ?? '';
    assert.match(line, new RegExp(`pid=${child.pid}\\b`));
    assert.match(line, /is not running/);
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
  } finally {
    await restarted.close();
  }
  assert.equal(existsSync(lockPath), false);
});
