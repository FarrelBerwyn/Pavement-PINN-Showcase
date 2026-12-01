/**
 * Citizen device registration stays limited to 10 per address per hour in production. The limit is
 * configurable (WORKFLOW_REGISTER_LIMIT) only so an isolated test server can create many devices from
 * one loopback address; without the variable the production default applies. The refusal is a
 * RATE_LIMITED error (the landing page explains it instead of calling the server unreachable).
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../../server/app';
import { createWorkflowRuntime } from '../../server/services/workflowRuntime';
import { AccountStore } from '../../server/repositories/accountStore';

let server: Server;
let base = '';
let dir = '';

before(async () => {
  delete process.env.WORKFLOW_REGISTER_LIMIT;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinn-register-limit-'));
  const workflow = createWorkflowRuntime({ seed: false, demoAuthEnabled: false, accounts: new AccountStore(path.join(dir, 'accounts.json')), sessionSecret: 'b'.repeat(40) });
  await workflow.ready;
  await new Promise<void>((resolve) => { server = createApp({ workflow }).listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('production default: 10 citizen device registrations per address per hour, the 11th is RATE_LIMITED', async () => {
  const register = (i: number) => fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `warga-limit-${i}@perangkat.pavement-pinn.id`, password: `sandi-uji-${i}-panjang`, name: 'Warga' })
  });
  for (let i = 1; i <= 10; i++) {
    const r = await register(i);
    assert.notEqual(r.status, 429, `registration ${i} is within the default limit`);
  }
  const refused = await register(11);
  assert.equal(refused.status, 429);
  const body = await refused.json() as { error?: { code?: string } };
  assert.equal(body.error?.code, 'RATE_LIMITED', 'the client can tell a refusal from an unreachable server');
});
