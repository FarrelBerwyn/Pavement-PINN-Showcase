/**
 * Single-instance lock with safe automatic recovery (Putaran 3, butir 1). A stale lock is removed
 * only when its owner is PROVEN to have ended; every other case keeps refusing to start, and two
 * live processes are never allowed to share a data directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireFileStoreGuard, currentHostIdentity, judgeExistingLock, type HostIdentity } from '../../server/runtime/fileStoreGuard';

const LOCK = '.pavement-pinn-single-instance.lock';
const DEAD_PID = 2147483647; // above every pid_max: never a running process
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinn-guard-')));
const me = (over: Partial<HostIdentity> = {}): HostIdentity => ({ ...currentHostIdentity(), ...over });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const writeLock = (dir: string, lock: object) => fs.writeFileSync(path.join(dir, LOCK), JSON.stringify(lock));
const readLock = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, LOCK), 'utf8'));

test('judge: unprovable locks are never stale', () => {
  const host = me();
  assert.equal(judgeExistingLock({}, host).stale, false, 'unreadable');
  assert.equal(judgeExistingLock({ pid: 'x', token: 't' }, host).stale, false, 'pid not an integer');
  assert.equal(judgeExistingLock({ pid: DEAD_PID }, host).stale, false, 'no token');
  const legacy = judgeExistingLock({ pid: DEAD_PID, token: 't', startedAt: ago(60_000) }, host);
  assert.equal(legacy.stale, false, 'older lock without host identity');
  assert.match(legacy.reason, /no host identity/);
  const other = judgeExistingLock({ pid: DEAD_PID, token: 't', startedAt: ago(60_000), hostname: `${host.hostname}-other` }, host);
  assert.equal(other.stale, false, 'another host or container');
  assert.match(other.reason, /another host or container/);
});

test('judge: a dead PID on the same host is stale, a running one is not', () => {
  const host = me();
  const dead = judgeExistingLock({ pid: DEAD_PID, token: 't', startedAt: ago(60_000), hostname: host.hostname }, host);
  assert.deepEqual([dead.stale, /is not running/.test(dead.reason)], [true, true]);
  const alive = judgeExistingLock({ pid: process.ppid, token: 't', startedAt: ago(60_000), hostname: host.hostname }, host);
  assert.deepEqual([alive.stale, /still running/.test(alive.reason)], [false, true]);
});

test('judge: own PID counts only for a lock written before this process started (restarted container)', () => {
  const host = me({ pid: 1, hostname: 'c0ffee', processStartedAtMs: Date.now() });
  const before = judgeExistingLock({ pid: 1, token: 't', startedAt: ago(3_600_000), hostname: 'c0ffee' }, host);
  assert.equal(before.stale, true);
  assert.match(before.reason, /this process itself/);
  const after = judgeExistingLock({ pid: 1, token: 't', startedAt: new Date(Date.now() + 1000).toISOString(), hostname: 'c0ffee' }, host);
  assert.equal(after.stale, false, 'a lock written after this process started is not from an earlier run');
  assert.equal(judgeExistingLock({ pid: 1, token: 't', hostname: 'c0ffee' }, host).stale, false, 'no lock time: no proof');
  assert.equal(judgeExistingLock({ pid: 1, token: 't', startedAt: ago(3_600_000), hostname: 'other-container' }, host).stale, false,
    'PID 1 in ANOTHER container sharing the volume is alive and must be refused');
});

test('judge: a changed boot id proves the owner ended, even if its PID number is in use again', () => {
  const host = me({ bootId: 'boot-b' });
  const verdict = judgeExistingLock({ pid: process.ppid, token: 't', startedAt: ago(60_000), hostname: host.hostname, bootId: 'boot-a' }, host);
  assert.equal(verdict.stale, true);
  assert.match(verdict.reason, /rebooted/);
  assert.equal(judgeExistingLock({ pid: process.ppid, token: 't', startedAt: ago(60_000), hostname: host.hostname, bootId: 'boot-b' }, host).stale, false, 'same boot: the PID check decides');
});

test('acquire: a dead-PID lock on this host is removed, logged, and replaced by ours', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeLock(dir, { pid: DEAD_PID, token: 'crashed', startedAt: ago(60_000), dataDir: dir, hostname: os.hostname() });
  const logs: string[] = [];
  const guard = acquireFileStoreGuard(dir, { log: (m) => logs.push(m) });
  assert.ok(guard.recovered, 'recovery reported');
  assert.equal(guard.recovered!.previous.token, 'crashed');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /RECOVERED a stale single-instance lock/);
  assert.match(logs[0], new RegExp(`pid=${DEAD_PID}`));
  assert.match(logs[0], /is not running/);
  const now = readLock(dir);
  assert.deepEqual([now.pid, now.hostname], [process.pid, os.hostname()]);
  assert.ok('bootId' in now, 'the new lock records the boot id (null off Linux)');
  assert.equal(fs.existsSync(path.join(dir, `${LOCK}.recovery`)), false, 'recovery lock cleaned up');
  guard.release();
  assert.equal(fs.existsSync(path.join(dir, LOCK)), false);
});

test('acquire: restarted container (same hostname, PID 1 again, lock older than the process) recovers', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeLock(dir, { pid: 1, token: 'previous-run', startedAt: ago(3_600_000), dataDir: dir, hostname: 'a1b2c3d4' });
  const logs: string[] = [];
  const guard = acquireFileStoreGuard(dir, { log: (m) => logs.push(m), identity: { pid: 1, hostname: 'a1b2c3d4', processStartedAtMs: Date.now() - 500 } });
  t.after(() => guard.release());
  assert.match(guard.recovered?.reason ?? '', /this process itself/);
  assert.match(logs.join('\n'), /hostname=a1b2c3d4/);
});

test('acquire: every unprovable case refuses and preserves the lock', (t) => {
  const cases: Array<[string, object | string, Partial<HostIdentity>?]> = [
    ['corrupt', '{"pid": 12'],
    ['legacy without hostname', { pid: DEAD_PID, token: 'x', startedAt: ago(60_000) }],
    ['other container with PID 1', { pid: 1, token: 'x', startedAt: ago(60_000), hostname: 'other-container' }, { pid: 1, hostname: 'this-container' }],
    ['own PID, lock not older than the process', { pid: process.pid, token: 'x', startedAt: new Date(Date.now() + 5_000).toISOString(), hostname: os.hostname() }],
    ['running owner on this host', { pid: process.ppid, token: 'x', startedAt: ago(60_000), hostname: os.hostname() }]
  ];
  for (const [name, lock, identity] of cases) {
    const dir = tmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const body = typeof lock === 'string' ? lock : JSON.stringify(lock);
    fs.writeFileSync(path.join(dir, LOCK), body);
    const logs: string[] = [];
    assert.throws(() => acquireFileStoreGuard(dir, { log: (m) => logs.push(m), identity }),
      (e: NodeJS.ErrnoException) => e.code === 'FILE_STORE_IN_USE' && /remove the stale lock manually/.test(e.message), name);
    assert.equal(fs.readFileSync(path.join(dir, LOCK), 'utf8'), body, `${name}: lock untouched`);
    assert.deepEqual(logs, [], `${name}: nothing recovered`);
  }
});

test('acquire: the same process cannot take a lock it already holds', (t) => {
  const dir = tmp();
  const guard = acquireFileStoreGuard(dir);
  t.after(() => { guard.release(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.throws(() => acquireFileStoreGuard(dir, { identity: { processStartedAtMs: Date.now() + 60_000 } }),
    (e: NodeJS.ErrnoException) => e.code === 'FILE_STORE_IN_USE' && /still holds the lock/.test(e.message));
});

test('acquire: an interrupted recovery is not guessed away', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeLock(dir, { pid: DEAD_PID, token: 'crashed', startedAt: ago(60_000), dataDir: dir, hostname: os.hostname() });
  fs.writeFileSync(path.join(dir, `${LOCK}.recovery`), '{}');
  assert.throws(() => acquireFileStoreGuard(dir, { log: () => undefined }), /recovering the stale lock/);
  assert.equal(readLock(dir).token, 'crashed', 'stale lock kept');
});

// ---- separate processes -------------------------------------------------------------------

const GUARD_PATH = path.resolve('server/runtime/fileStoreGuard.ts');
/** A child that waits for `go`, tries the lock, prints OK/REFUSED, then holds it until `done`. */
const CHILD = `
  const fs = require('node:fs');
  const path = require('node:path');
  const { acquireFileStoreGuard } = require(${JSON.stringify(GUARD_PATH)});
  const [dir, signals] = process.argv.slice(1);
  const wait = (name) => new Promise((r) => { const t = setInterval(() => { if (fs.existsSync(path.join(signals, name))) { clearInterval(t); r(); } }, 10); });
  process.stdout.write('READY\\n');
  wait('go').then(async () => {
    let guard;
    try { guard = acquireFileStoreGuard(dir, { log: (m) => process.stdout.write('LOG ' + m + '\\n') }); process.stdout.write('OK\\n'); }
    catch (e) { process.stdout.write('REFUSED ' + e.message + '\\n'); }
    await wait('done');
    guard?.release();
    process.exit(0);
  });
`;

interface Child { proc: ChildProcess; out: () => string; exited: Promise<void> }
function startChild(dir: string, signals: string): Child {
  const proc = spawn(process.execPath, ['-r', 'tsx/cjs', '-e', CHILD, dir, signals], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout!.on('data', (c: Buffer) => { out += c.toString(); });
  proc.stderr!.on('data', (c: Buffer) => { out += c.toString(); });
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  return { proc, out: () => out, exited };
}
async function until(check: () => boolean, what: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const decided = (c: Child) => /\n?(OK|REFUSED)/.test(c.out());

test('two live processes at the same time: the second is refused and the lock stays with the first', async (t) => {
  const dir = tmp();
  const signals = tmp();
  const first = startChild(dir, signals);
  t.after(async () => { fs.writeFileSync(path.join(signals, 'done'), ''); first.proc.kill(); await first.exited; fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(signals, { recursive: true, force: true }); });
  await until(() => first.out().includes('READY'), 'child ready');
  fs.writeFileSync(path.join(signals, 'go'), '');
  await until(() => decided(first), 'child decision');
  assert.match(first.out(), /\bOK\b/, first.out());
  const owner = readLock(dir);
  assert.equal(owner.pid, first.proc.pid);
  assert.throws(() => acquireFileStoreGuard(dir, { log: () => assert.fail('must not recover a live lock') }),
    (e: NodeJS.ErrnoException) => e.code === 'FILE_STORE_IN_USE' && /still running/.test(e.message));
  assert.equal(readLock(dir).token, owner.token, 'lock untouched');
});

test('several processes recovering the same stale lock at once: exactly one wins', async (t) => {
  const dir = tmp();
  const signals = tmp();
  writeLock(dir, { pid: DEAD_PID, token: 'crashed', startedAt: ago(60_000), dataDir: dir, hostname: os.hostname() });
  const children = Array.from({ length: 5 }, () => startChild(dir, signals));
  t.after(async () => {
    fs.writeFileSync(path.join(signals, 'done'), '');
    for (const c of children) c.proc.kill();
    await Promise.all(children.map((c) => c.exited));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(signals, { recursive: true, force: true });
  });
  await until(() => children.every((c) => c.out().includes('READY')), 'children ready');
  fs.writeFileSync(path.join(signals, 'go'), '');
  await until(() => children.every(decided), 'all decisions');
  const winners = children.filter((c) => /\bOK\b/.test(c.out()));
  assert.equal(winners.length, 1, children.map((c) => c.out()).join('\n---\n'));
  assert.equal(children.filter((c) => /RECOVERED a stale single-instance lock/.test(c.out())).length, 1, 'the one removal is logged once');
  assert.equal(readLock(dir).pid, winners[0].proc.pid, 'the lock belongs to the winner');
  for (const loser of children.filter((c) => c !== winners[0])) assert.match(loser.out(), /REFUSED .*FILE-BACKED|REFUSED .*already guarded/i);
});
