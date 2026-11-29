import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';
import { registerV5Routes } from '../../server/v5/routes';

// Small limits so the test reaches them; each test file runs in its own process.
process.env['V5_SESSION-ISSUE_LIMIT'] = '3';
process.env.INFERENCE_URL = 'http://127.0.0.1:9';

let server: Server;
let base = '';

before(async () => {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerV5Routes(router, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'v5-limits-')) });
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const post = (url: string, headers: Record<string, string> = {}) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

test('device sessions are limited per IP: a made-up session header does not open a new bucket', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await post('/api/v5/session/device', { 'x-v5-session': `random-${i}-${Math.random()}` })).status);
  assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
  assert.equal(statuses[3], 429, `got ${statuses.join(',')}`);
});

test('a session token is accepted only in its exact two-part form', async () => {
  // The limit above is spent for this IP, so take a token from a fresh process-wide router instead.
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerV5Routes(router, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'v5-tokens-')) });
  app.use(router);
  const local = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
  try {
    const token = ((await (await fetch(`${url}/api/v5/session/device`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { data: { token: string } }).data.token;
    const me = async (t: string) => (await fetch(`${url}/api/v5/me`, { headers: { 'x-v5-session': t } })).status;
    assert.equal(await me(token), 200);
    assert.equal(await me(`${token}.anything`), 401, 'a third part is not ignored');
    // The last base64url character of a 32-byte HMAC carries 2 unused bits: other letters decode to the same bytes.
    const last = token.at(-1)!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const idx = alphabet.indexOf(last);
    const variant = `${token.slice(0, -1)}${alphabet[(idx & ~3) | ((idx + 1) & 3)]}`;
    assert.notEqual(variant, token);
    assert.equal(await me(variant), 401, 'a non-canonical signature spelling is refused');
  } finally {
    local.close();
  }
});

test('whole-chain verification is public but rate limited per IP', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 61; i++) statuses.push((await fetch(`${base}/api/v5/public/chain/prod/verify`)).status);
  assert.equal(statuses.filter((s) => s === 200).length, 60);
  assert.equal(statuses.at(-1), 429);
});
