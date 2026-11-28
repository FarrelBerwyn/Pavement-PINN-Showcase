import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { EvidenceRecord } from '../../server/v5/capture';
import { FileFingerprintEventStore } from '../../server/v5/fingerprintEventStore';
import type { FingerprintHmacKeyring } from '../../server/v5/fingerprintReferences';
import { registerV5Routes } from '../../server/v5/routes';
import { V5Store } from '../../server/v5/store';
import type { EvidenceRef, V5Actor } from '../../src/domain/v5/model';
import { TEST_PIN, seedWorkspace } from '../helpers/v6Access';

const keyring: FingerprintHmacKeyring = { activeVersion: 'http-v1', keys: { 'http-v1': Buffer.from('http-case-deletion-test-key-material-32b') } };
const device: V5Actor = { kind: 'DEVICE', accountId: 'device-test', personId: null, role: 'CITIZEN', scope: [] };
const rawVisitor = 'http-raw-fingerprint-visitor';
const evidence = (id: string, caseId: string): EvidenceRecord => ({
  id, ownerId: 'opaque-device', kind: 'OVERVIEW', stage: null, captureTrust: 'LIVE_NONCE', sha256Public: 'a'.repeat(64), sha256OriginalEnc: 'b'.repeat(64), phash: null,
  gps: null, receivedAt: '2026-11-25T00:00:00.000Z', clientTime: null, checks: {}, warnings: [],
  privacy: { facesBlurred: 0, platesBlurred: null, status: 'APPLIED' }, ai: { status: 'NOT_RUN', modelId: null, device: null, detections: [], width: null, height: null }, marker: null, values: null,
  usedByCaseId: caseId, clipEmbedding: null
});

test('DELETE case HTTP authorization, idempotency, evidence/reference cleanup, audit and recovery', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-case-delete-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const v5dir = path.join(dataDir, 'v5');
  const evidenceDir = path.join(v5dir, 'evidence');
  const originalsDir = path.join(v5dir, 'originals');
  const ledgerPath = path.join(root, 'durable-ledger', 'case-deletions.jsonl');
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.mkdirSync(originalsDir, { recursive: true });
  const originalEnv = {
    ledger: process.env.V5_DELETION_LEDGER_PATH,
    fingerprintKeys: process.env.FINGERPRINT_PSEUDONYM_KEYS_JSON,
    fingerprintEnabled: process.env.FINGERPRINT_ENABLED,
    fingerprintShadow: process.env.FINGERPRINT_SHADOW_MODE,
    requireLedger: process.env.V5_DELETION_LEDGER_REQUIRED
  };
  process.env.V5_DELETION_LEDGER_PATH = ledgerPath;
  process.env.FINGERPRINT_PSEUDONYM_KEYS_JSON = JSON.stringify({ activeVersion: 'http-v1', keys: { 'http-v1': keyring.keys['http-v1'].toString('base64') } });
  process.env.FINGERPRINT_ENABLED = 'false';
  process.env.FINGERPRINT_SHADOW_MODE = 'true';
  process.env.V5_DELETION_LEDGER_REQUIRED = 'false';
  t.after(() => {
    for (const [name, value] of Object.entries({ V5_DELETION_LEDGER_PATH: originalEnv.ledger, FINGERPRINT_PSEUDONYM_KEYS_JSON: originalEnv.fingerprintKeys, FINGERPRINT_ENABLED: originalEnv.fingerprintEnabled, FINGERPRINT_SHADOW_MODE: originalEnv.fingerprintShadow, V5_DELETION_LEDGER_REQUIRED: originalEnv.requireLedger })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  const codes = seedWorkspace(dataDir);
  const store = new V5Store(v5dir, undefined, ledgerPath);
  const now = '2026-11-25T00:00:00.000Z';
  const cases: { id: string; evidenceId: string; eventId: string; linkId: string }[] = [];
  for (const suffix of ['one', 'two']) {
    const evidenceId = `EV-${suffix === 'one' ? '1' : '2'}${'a'.repeat(23)}`;
    const c = store.newCase({ createdAt: now, createdBy: { kind: 'DEVICE', ref: 'device-hmac-ref', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 }, captureTrust: 'LIVE_NONCE' }, 'IDN', `delete-http-${suffix}`);
    const ev = evidence(evidenceId, c.id);
    const ref: EvidenceRef = { id: evidenceId, sha256: ev.sha256Public, kind: ev.kind, stage: null, captureTrust: 'LIVE_NONCE' };
    store.record(c, { agencyId: 'AGENCY-TEST', authorityId: 'AUTH-JKT-PROV', evidence: [ref] }, 'case.submitted', { case_id: c.id }, device, now);
    fs.writeFileSync(path.join(evidenceDir, `${evidenceId}.jpg`), 'public-image');
    fs.writeFileSync(path.join(originalsDir, `${evidenceId}.enc`), 'encrypted-original');
    fs.writeFileSync(path.join(originalsDir, `${evidenceId}.key`), 'original-key');
    cases.push({ id: c.id, evidenceId, eventId: `event-${suffix}-unique`, linkId: `linked-${suffix}-unique` });
  }
  fs.writeFileSync(path.join(v5dir, 'evidence.json'), JSON.stringify(cases.map((item) => evidence(item.evidenceId, item.id))));
  const fingerprintStore = new FileFingerprintEventStore(path.join(v5dir, 'fingerprint-integrity.json'), keyring);
  for (const item of cases) {
    await fingerprintStore.consume(item.eventId, item.linkId, rawVisitor);
    assert.equal(await fingerprintStore.commit(item.eventId, item.linkId, item.id), true);
  }

  const startApi = (fault?: (boundary: 'AFTER_INTENT' | 'AFTER_CASE_REMOVED' | 'AFTER_EVIDENCE_ERASURE' | 'AFTER_FINGERPRINT_ERASURE') => void) => {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    const router = express.Router();
    const runtime = registerV5Routes(router, { dataDir, lenientCapture: true, caseDeletionFault: fault });
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    return new Promise<{ server: Server; base: string; store: V5Store }>((resolve, reject) => {
      server.once('error', reject);
      server.once('listening', () => {
        server.off('error', reject);
        runningServers.push(server);
        resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store: runtime.store });
      });
    });
  };
  const runningServers: Server[] = [];
  const request = async (base: string, route: string, method: string, token?: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { ...(token ? { 'x-v5-session': token, 'x-v6-pin': TEST_PIN } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const parsed = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text();
    return { status: response.status, body: parsed };
  };
  const login = async (base: string, accountId: string) => {
    const response = await request(base, '/api/v6/session', 'POST', undefined, { code: codes[accountId], pin: TEST_PIN });
    assert.equal(response.status, 200);
    return (response.body as { data: { token: string } }).data.token;
  };
  const waitForComplete = async (runtimeStore: V5Store, id: string) => {
    for (let i = 0; i < 100 && runtimeStore.caseDeletion(id)?.status !== 'COMPLETE'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(runtimeStore.caseDeletion(id)?.status, 'COMPLETE');
  };

  let api = await startApi();
  t.after(async () => {
    await Promise.all(runningServers.filter((server) => server.listening).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });
  const admin = await login(api.base, 'ACC-ADMIN');
  const nonAdmin = await login(api.base, 'ACC-INSPECT');
  const deletionPath = `/api/v5/cases/${cases[0].id}`;

  await t.test('unauthenticated and non-ADMIN actors are refused', async () => {
    assert.equal((await request(api.base, deletionPath, 'DELETE', undefined, { reasonCode: 'PRIVACY_REQUEST' })).status, 401);
    assert.equal((await request(api.base, deletionPath, 'DELETE', nonAdmin, { reasonCode: 'PRIVACY_REQUEST' })).status, 403);
    assert.ok(api.store.get(cases[0].id));
  });
  await t.test('ADMIN deletion requires a valid reason code', async () => {
    assert.equal((await request(api.base, deletionPath, 'DELETE', admin)).status, 400);
    assert.equal((await request(api.base, deletionPath, 'DELETE', admin, { reasonCode: 'bad reason' })).status, 400);
    assert.ok(api.store.get(cases[0].id));
  });
  await t.test('ADMIN deletion removes evidence and references, records actor, and safely retries', async () => {
    const deleted = await request(api.base, deletionPath, 'DELETE', admin, { reasonCode: 'PRIVACY_REQUEST' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal((deleted.body as any).data.privacyCleanup, 'COMPLETE');
    assert.equal(api.store.get(cases[0].id), null);
    assert.equal(api.store.caseDeletion(cases[0].id)?.status, 'COMPLETE');
    for (const file of [`evidence/${cases[0].evidenceId}.jpg`, `originals/${cases[0].evidenceId}.enc`, `originals/${cases[0].evidenceId}.key`]) assert.equal(fs.existsSync(path.join(v5dir, file)), false);
    assert.equal((await request(api.base, `/api/v5/evidence/${cases[0].evidenceId}/image`, 'GET')).status, 404);
    assert.equal((await request(api.base, `/api/v5/cases/${cases[0].id}/review-detail`, 'GET', admin)).status, 404);
    const retry = await request(api.base, deletionPath, 'DELETE', admin);
    assert.equal(retry.status, 200);
    const event = api.store.chain.events('prod').filter((row) => row.type === 'case.deleted' && row.entity.id === cases[0].id);
    assert.equal(event.length, 1);
    assert.match(event[0].actor.ref, /^staff:/);
    assert.notEqual(event[0].actor.ref, 'ACC-ADMIN');
    assert.equal(event[0].payload.reason_code, 'PRIVACY_REQUEST');
    assert.equal(api.store.verify('prod').ok, true);
    const restartedFingerprint = new FileFingerprintEventStore(path.join(v5dir, 'fingerprint-integrity.json'), keyring);
    assert.equal((await restartedFingerprint.consume('continuity-after-delete', 'new-case-link', rawVisitor)).priorCaseCount, 1, 'the other undeleted case still contributes visitor continuity');
    assert.equal((await restartedFingerprint.consume(cases[0].eventId, cases[0].linkId, rawVisitor)).status, 'REPLAY_CONFLICT', 'submission link is erased but event HMAC remains as replay tombstone');
  });

  await new Promise<void>((resolve) => api.server.close(() => resolve()));
  let injectOnce = true;
  api = await startApi((boundary) => {
    if (injectOnce && boundary === 'AFTER_CASE_REMOVED') { injectOnce = false; throw new Error('test interruption'); }
  });
  const adminAfterRestart = await login(api.base, 'ACC-ADMIN');
  const recoveryPath = `/api/v5/cases/${cases[1].id}`;
  const interrupted = await request(api.base, recoveryPath, 'DELETE', adminAfterRestart, { reasonCode: 'PRIVACY_REQUEST' });
  assert.equal(interrupted.status, 503);
  assert.equal(api.store.caseDeletion(cases[1].id)?.status, 'CASE_REMOVED');
  assert.equal((await request(api.base, `/api/v5/evidence/${cases[1].evidenceId}/image`, 'GET')).status, 404, 'durable deletion intent hides evidence before asynchronous cleanup finishes');
  assert.equal((await request(api.base, `/api/v5/evidence/${cases[1].evidenceId}`, 'GET')).status, 404);
  await new Promise<void>((resolve) => api.server.close(() => resolve()));
  api = await startApi();
  await waitForComplete(api.store, cases[1].id);
  assert.equal((await request(api.base, recoveryPath, 'DELETE', await login(api.base, 'ACC-ADMIN'))).status, 200);
  assert.equal((await request(api.base, `/api/v5/cases/${cases[1].id}/review-detail`, 'GET', await login(api.base, 'ACC-ADMIN'))).status, 404);
  assert.equal(api.store.chain.events('prod').filter((row) => row.type === 'case.deleted' && row.entity.id === cases[1].id).length, 1);
  const afterAllDeleted = new FileFingerprintEventStore(path.join(v5dir, 'fingerprint-integrity.json'), keyring);
  assert.equal((await afterAllDeleted.consume('continuity-after-all-delete', 'fresh-link', rawVisitor)).priorCaseCount, 0, 'all deleted case references are removed after recovery');
  assert.equal(api.store.verify('prod').ok, true);
});
