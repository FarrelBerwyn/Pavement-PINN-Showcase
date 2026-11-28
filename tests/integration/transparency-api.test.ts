/** Public transparency endpoints and the auditor export, over HTTP. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';
import { registerV5Routes } from '../../server/v5/routes';
import { registerHealthRoutes } from '../../server/routes/health.routes';
import type { V5Store } from '../../server/v5/store';
import { verifyConsistency, verifyInclusion } from '../../server/v5/merkle';
import { TEST_PIN, seedWorkspace } from '../helpers/v6Access';

let server: Server;
let base = '';
let store: V5Store;
let codes: Record<string, string> = {};

const call = async (url: string, opts: { token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token, 'x-v6-pin': TEST_PIN } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: res.status, body: (await res.json()) as any };
};
const login = async (accountId: string) => (await call('/api/v6/session', { body: { code: codes[accountId], pin: TEST_PIN } })).body.data.token as string;

before(async () => {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-transparency-api-'));
  codes = seedWorkspace(dataDir);
  store = registerV5Routes(router, { dataDir }).store;
  registerHealthRoutes(router);
  app.use(router);
  for (let i = 1; i <= 5; i++) store.chain.append('prod', { type: 'test.event', entity: { type: 'case', id: `CASE-${i}` }, actor: { ref: 'system:test', role: 'SYSTEM', kind: 'SYSTEM' }, server_received_at: '2026-11-01T03:00:00.000Z', payload: { n: i } });
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

test('the public tree head, keys and checks need no login and carry no personal data', async () => {
  const r = await call('/api/v5/public/transparency/prod');
  assert.equal(r.status, 200);
  const d = r.body.data;
  assert.ok(d.treeHead.size >= 5);
  assert.equal(d.eventLog.ok, true);
  assert.equal(d.checkpoints.ok, true);
  assert.equal(d.keys[0].alg, 'Ed25519');
  assert.match(d.keys[0].spkiPem, /BEGIN PUBLIC KEY/);
  assert.doesNotMatch(JSON.stringify(d), /PRIVATE KEY/);
  assert.equal((await call('/api/v5/public/transparency/other')).status, 404);
});

test('inclusion and consistency proofs from the API verify locally', async () => {
  const head = (await call('/api/v5/public/transparency/prod')).body.data.treeHead;
  const inc = (await call(`/api/v5/public/transparency/prod/inclusion?seq=3&size=${head.size}`)).body.data;
  assert.equal(verifyInclusion(inc.eventHash, inc.leafIndex, inc.size, inc.path, head.root), true);
  const con = (await call(`/api/v5/public/transparency/prod/consistency?first=2&second=${head.size}`)).body.data;
  assert.equal(verifyConsistency(2, head.size, con.firstRoot, con.secondRoot, con.path), true);
  assert.equal(con.secondRoot, head.root);
  assert.equal((await call('/api/v5/public/transparency/prod/consistency?first=9999')).status, 400);
  assert.equal((await call('/api/v5/public/transparency/prod/inclusion?seq=0')).status, 400);
});

test('audit export: auditors get the byte-exact log; field engineers and anonymous callers do not', async () => {
  assert.equal((await call('/api/v5/audit/export/prod')).status, 401);
  const fe = await login('ACC-SUPERVISE');
  assert.equal((await call('/api/v5/audit/export/prod', { token: fe })).status, 403);
  const auditor = await login('ACC-AUDIT');
  const r = await call('/api/v5/audit/export/prod', { token: auditor });
  assert.equal(r.status, 200);
  assert.equal(r.body.format, 'pavement-pinn-audit-export/1');
  assert.equal(r.body.eventsJsonl, store.chain.readText('prod'));
});

test('reference data health lists installed tables without their contents', async () => {
  const r = await call('/api/health/reference-data');
  assert.equal(r.status, 200);
  assert.ok(['original-full', 'reconstructed-partial', 'unknown'].includes(r.body.data.pack));
  assert.ok(Array.isArray(r.body.data.files));
  for (const f of r.body.data.files) assert.deepEqual(Object.keys(f).sort(), ['available', 'file', 'rows']);
});
