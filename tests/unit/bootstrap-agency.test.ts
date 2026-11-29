import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { BootstrapError, bootstrapAgency, reissueFirstCode, type BootstrapInput } from '../../server/v6/bootstrapAgency';
import { acquireFileStoreGuard } from '../../server/runtime/fileStoreGuard';
import { V5Store } from '../../server/v5/store';
import { registerV5Routes } from '../../server/v5/routes';

process.env.INFERENCE_URL = 'http://127.0.0.1:9';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-'));
const input = (dataDir: string, id = 'dpupr-uji'): BootstrapInput => ({
  dataDir,
  agency: { id, name: 'Dinas PUPR Kabupaten Uji', kind: 'KABUPATEN', region: '3215', authorityIds: ['pemkab-karawang'] },
  jurisdictions: [{ adminArea: 'Karawang', roadStatus: 'KABUPATEN', decreeRefs: ['SK Bupati Uji 1/2026'] }],
  om: { name: 'Budi Contoh', title: 'Kepala Seksi' }
});
const filesUnder = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]);

async function withServer<T>(dataDir: string, fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerV5Routes(router, { dataDir });
  app.use(router);
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}
const post = async (base: string, url: string, body: unknown, token?: string) => {
  const r = await fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-v5-session': token } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};

test('bootstrap creates the agency and its first OM; the printed code signs in and the OM chooses a PIN', async () => {
  const dataDir = tmp();
  const result = bootstrapAgency(input(dataDir));
  assert.equal(result.agencyId, 'dpupr-uji');
  assert.match(result.code, /\S{6,}/);
  for (const file of filesUnder(dataDir)) assert.equal(fs.readFileSync(file, 'utf8').includes(result.code), false, `${file} holds the raw code`);
  const store = new V5Store(path.join(dataDir, 'v5'));
  const events = store.chain.events('prod').filter((e) => e.type === 'agency.bootstrapped');
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.member_id, result.memberId);
  assert.equal(JSON.stringify(events[0]).includes('Budi'), false, 'no personal name in the log');
  assert.equal(store.verify('prod').ok, true);

  await withServer(dataDir, async (base) => {
    assert.equal((await post(base, '/api/v6/session/start', { code: result.code })).body.data.step, 'SET_PIN');
    const signedIn = await post(base, '/api/v6/session', { code: result.code, pin: '739201' });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const me = await fetch(`${base}/api/v5/me`, { headers: { 'x-v5-session': signedIn.body.data.token } }).then((r) => r.json()) as any;
    assert.equal(me.data.v6Role, 'OM');
    assert.equal(me.data.agencyName, 'Dinas PUPR Kabupaten Uji');
  });
});

test('bootstrap refuses a second run for the same agency and writes nothing', () => {
  const dataDir = tmp();
  bootstrapAgency(input(dataDir));
  const before = new V5Store(path.join(dataDir, 'v5')).chain.events('prod').length;
  assert.throws(() => bootstrapAgency(input(dataDir)), (e: unknown) => e instanceof BootstrapError && /sudah ada/.test(e.message));
  assert.equal(new V5Store(path.join(dataDir, 'v5')).chain.events('prod').length, before);
});

test('bootstrap validates its input and refuses while a server holds the data directory', () => {
  const dataDir = tmp();
  const bad = input(dataDir, 'Bad Id!');
  bad.jurisdictions = [];
  assert.throws(() => bootstrapAgency(bad), (e: unknown) => e instanceof BootstrapError && /agency id/.test(e.message) && /wilayah kewenangan/.test(e.message));
  const guard = acquireFileStoreGuard(dataDir);
  try {
    assert.throws(() => bootstrapAgency(input(dataDir)), (e: unknown) => e instanceof BootstrapError && /Matikan server/.test(e.message));
  } finally {
    guard.release();
  }
});

test('a lost first code can be reissued only before the OM ever signed in', async () => {
  const dataDir = tmp();
  const first = bootstrapAgency(input(dataDir));
  const second = reissueFirstCode(dataDir, 'dpupr-uji');
  assert.notEqual(second.code, first.code);
  await withServer(dataDir, async (base) => {
    assert.equal((await post(base, '/api/v6/session/start', { code: first.code })).status, 401, 'the old code no longer works');
    assert.equal((await post(base, '/api/v6/session', { code: second.code, pin: '739201' })).status, 200);
  });
  assert.throws(() => reissueFirstCode(dataDir, 'dpupr-uji'), (e: unknown) => e instanceof BootstrapError && /belum pernah masuk/.test(e.message));
  assert.ok(new V5Store(path.join(dataDir, 'v5')).chain.events('prod').some((e) => e.type === 'agency.bootstrap_code_reissued'));
});

test('npm run bootstrap:agency prints the code once and exits 1 on a second run', () => {
  const dataDir = tmp();
  const args = ['node_modules/tsx/dist/cli.mjs', 'scripts/bootstrap/agency.ts', '--data-dir', dataDir, '--id', 'dpupr-cli', '--name', 'Dinas PUPR Kabupaten CLI', '--kind', 'KABUPATEN', '--region', '3215', '--authority', 'pemkab-karawang', '--jurisdiction', 'Karawang|KABUPATEN|SK Uji', '--om-name', 'Ani Contoh'];
  const out = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /KODE MASUK \(hanya ditampilkan SEKALI/);
  assert.match(out, /Instansi dpupr-cli dibuat/);
  let failed = false;
  try { execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { failed = (e as { status: number }).status === 1; }
  assert.equal(failed, true);
});
