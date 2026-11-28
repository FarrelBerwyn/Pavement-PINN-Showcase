import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { V5Actor } from '../../src/domain/v5/model';
import type { EvidenceRecord } from '../../server/v5/capture';
import { CaptureService } from '../../server/v5/capture';
import { deleteCaseWithPrivacyCleanup, recoverPendingCaseDeletions } from '../../server/v5/caseDeletion';
import { FileFingerprintEventStore } from '../../server/v5/fingerprintEventStore';
import type { FingerprintHmacKeyring } from '../../server/v5/fingerprintReferences';
import { V5Store } from '../../server/v5/store';

const keys: FingerprintHmacKeyring = { activeVersion: 'test-v1', keys: { 'test-v1': Buffer.from('privacy-lifecycle-test-key-material-32-bytes') } };
const staff: V5Actor = { kind: 'PERSON', accountId: 'staff-private-id', personId: 'person-private-id', role: 'ADMIN', scope: '*' };
const device: V5Actor = { kind: 'DEVICE', accountId: 'device-private-id', personId: null, role: 'CITIZEN', scope: [] };
const rawEvent = 'raw-fingerprint-event-private';
const rawVisitor = 'raw-fingerprint-visitor-private';
const linkedId = 'raw-link-reference-private';

function setup(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-privacy-life-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'v5');
  const deletionLedger = path.join(root, 'durable-deletion-ledger', 'case-deletions.jsonl');
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'originals'), { recursive: true });
  const evidenceId = `EV-${'a'.repeat(24)}`;
  const record: EvidenceRecord = {
    id: evidenceId, ownerId: 'opaque-owner', kind: 'OVERVIEW', stage: null, captureTrust: 'LIVE_NONCE',
    sha256Public: 'a'.repeat(64), sha256OriginalEnc: 'b'.repeat(64), phash: null, gps: null, receivedAt: '2026-11-25T00:00:00.000Z', clientTime: null,
    checks: {}, warnings: [], privacy: { facesBlurred: 0, platesBlurred: null, status: 'APPLIED' },
    ai: { status: 'NOT_RUN', modelId: null, device: null, detections: [], width: null, height: null }, marker: null, values: null, usedByCaseId: '', clipEmbedding: null
  };
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify([record]));
  fs.writeFileSync(path.join(dir, 'evidence', `${evidenceId}.jpg`), 'public-evidence');
  fs.writeFileSync(path.join(dir, 'originals', `${evidenceId}.enc`), 'encrypted-evidence');
  fs.writeFileSync(path.join(dir, 'originals', `${evidenceId}.key`), 'secret-key-material');
  const makeStore = () => new V5Store(dir, undefined, deletionLedger);
  const store = makeStore();
  const now = '2026-11-25T00:00:00.000Z';
  const c = store.newCase({ createdAt: now, createdBy: { kind: 'DEVICE', ref: 'opaque-device-ref', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 }, captureTrust: 'LIVE_NONCE' }, 'IDN', 'privacy-case-correlation');
  record.usedByCaseId = c.id;
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify([record]));
  store.record(c, {}, 'case.submitted', { case_id: c.id }, device, now);
  const capture = new CaptureService(dir, true);
  const fingerprint = new FileFingerprintEventStore(path.join(dir, 'fingerprint-integrity.json'), keys);
  return { dir, deletionLedger, makeStore, c, store, capture, fingerprint, evidenceId, now };
}

async function addFingerprintReference(f: ReturnType<typeof setup>) {
  assert.equal((await f.fingerprint.consume(rawEvent, linkedId, rawVisitor)).status, 'FIRST_USE');
  assert.equal(await f.fingerprint.commit(rawEvent, linkedId, f.c.id), true);
}

test('case deletion removes case evidence and provider references, audits minimally, and is retry-safe', async (t) => {
  const f = setup(t);
  await addFingerprintReference(f);
  assert.equal(await deleteCaseWithPrivacyCleanup(f.store, f.capture, f.fingerprint, f.c.id, staff, 'PRIVACY_REQUEST', f.now), true);
  assert.equal(f.store.get(f.c.id), null);
  assert.equal(f.store.caseDeletion(f.c.id)?.status, 'COMPLETE');
  assert.equal(f.capture.get(f.evidenceId), null);
  for (const file of [`evidence/${f.evidenceId}.jpg`, `originals/${f.evidenceId}.enc`, `originals/${f.evidenceId}.key`]) assert.equal(fs.existsSync(path.join(f.dir, file)), false);
  assert.deepEqual(await f.fingerprint.deleteCaseReferences(f.c.id), { visitorCaseReferencesRemoved: 0, eventBindingsDetached: 0 });
  assert.equal((await f.fingerprint.consume('next-event', 'next-link', rawVisitor)).priorCaseCount, 0);
  assert.equal((await f.fingerprint.consume(rawEvent, linkedId, rawVisitor)).status, 'REPLAY_CONFLICT', 'only the short-lived event HMAC tombstone remains to prevent replay');
  assert.equal(f.store.verify('prod').ok, true, 'audit chain remains valid after case removal');
  const prodLog = fs.readFileSync(f.store.chain.fileFor('prod'), 'utf8');
  assert.equal(prodLog.includes('case.deleted'), true);
  assert.equal(prodLog.includes(rawVisitor), false);
  assert.equal(prodLog.includes(rawEvent), false);
  const persisted = fs.readFileSync(path.join(f.dir, 'fingerprint-integrity.json'), 'utf8');
  for (const raw of [rawVisitor, rawEvent, linkedId]) assert.equal(persisted.includes(raw), false);
  const caseSnapshot = fs.readFileSync(path.join(f.dir, 'cases.json'), 'utf8');
  assert.equal(caseSnapshot.includes(rawVisitor), false);
  const ledgerRecord = fs.readFileSync(f.deletionLedger, 'utf8');
  for (const raw of [rawVisitor, rawEvent, linkedId, staff.accountId, staff.personId!]) assert.equal(ledgerRecord.includes(raw), false, 'deletion ledger stores only hashed actor reference and reason code');
  assert.equal(await deleteCaseWithPrivacyCleanup(f.store, f.capture, f.fingerprint, f.c.id, staff, 'PRIVACY_REQUEST', f.now), true, 'repeated deletion is idempotent');
  assert.equal(f.store.chain.events('prod').filter((event) => event.type === 'case.deleted' && event.entity.id === f.c.id).length, 1);
});

test('partial deletion cleanup recovers at each durable boundary after service restart', async (t) => {
  for (const boundary of ['AFTER_INTENT', 'AFTER_CASE_REMOVED', 'AFTER_EVIDENCE_ERASURE', 'AFTER_FINGERPRINT_ERASURE'] as const) {
    await t.test(boundary, async (st) => {
      const f = setup(st);
      await addFingerprintReference(f);
      await assert.rejects(deleteCaseWithPrivacyCleanup(f.store, f.capture, f.fingerprint, f.c.id, staff, 'PRIVACY_REQUEST', f.now, (seen) => {
        if (seen === boundary) throw new Error('simulated process interruption');
      }), /simulated process interruption/);
      const restartedStore = f.makeStore();
      const restartedCapture = new CaptureService(f.dir, true);
      const restartedFingerprint = new FileFingerprintEventStore(path.join(f.dir, 'fingerprint-integrity.json'), keys);
      const recovered = await recoverPendingCaseDeletions(restartedStore, restartedCapture, restartedFingerprint);
      assert.deepEqual(recovered, { completed: 1, pending: 0 });
      assert.equal(restartedStore.get(f.c.id), null);
      assert.equal((await restartedFingerprint.consume(`after-recovery-${boundary}`, 'later-link', rawVisitor)).priorCaseCount, 0);
      assert.equal(restartedCapture.get(f.evidenceId), null);
      assert.equal(restartedStore.pendingCaseDeletions().length, 0);
      assert.equal(restartedStore.verify('prod').ok, true);
      assert.equal(restartedStore.chain.events('prod').filter((event) => event.type === 'case.deleted' && event.entity.id === f.c.id).length, 1, 'audit append is deterministic across recovery');
    });
  }
});

test('restore of a pre-deletion backup is reconciled against the separately retained tombstone ledger', async (t) => {
  const f = setup(t);
  await addFingerprintReference(f);
  const backupFiles = [
    'cases.json', 'evidence.json', 'fingerprint-integrity.json',
    `evidence/${f.evidenceId}.jpg`, `originals/${f.evidenceId}.enc`, `originals/${f.evidenceId}.key`
  ];
  const backup = new Map(backupFiles.map((file) => [file, fs.readFileSync(path.join(f.dir, file))]));
  assert.equal(await deleteCaseWithPrivacyCleanup(f.store, f.capture, f.fingerprint, f.c.id, staff, 'PRIVACY_REQUEST', f.now), true);

  // Simulate restoring an old data backup while keeping the independent tombstone ledger.
  for (const [file, bytes] of backup) {
    const target = path.join(f.dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  const restoredStore = f.makeStore();
  assert.equal(restoredStore.caseDeletion(f.c.id)?.status, 'PENDING', 'external tombstone is applied while loading the restored snapshot');
  assert.equal(restoredStore.get(f.c.id), null, 'restored report is not visible before cleanup completes');
  assert.equal(restoredStore.list().some((row) => row.id === f.c.id), false, 'restored report is absent from listings before cleanup completes');
  const restoredCapture = new CaptureService(f.dir, true);
  const restoredFingerprint = new FileFingerprintEventStore(path.join(f.dir, 'fingerprint-integrity.json'), keys);
  const recovery = await recoverPendingCaseDeletions(restoredStore, restoredCapture, restoredFingerprint);
  assert.deepEqual(recovery, { completed: 1, pending: 0 });
  assert.equal(restoredStore.get(f.c.id), null);
  assert.equal(restoredCapture.get(f.evidenceId), null);
  assert.equal((await restoredFingerprint.consume('restore-check', 'other-report', rawVisitor)).priorCaseCount, 0);
  assert.equal(restoredStore.verify('prod').ok, true);
  assert.equal(restoredStore.chain.events('prod').filter((event) => event.type === 'case.deleted' && event.entity.id === f.c.id).length, 1);
});

test('production mode refuses to start if the independent deletion ledger is missing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-missing-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeDir = path.join(root, 'v5');
  const ledger = path.join(root, 'ledger', 'case-deletions.jsonl');
  assert.throws(() => new V5Store(storeDir, undefined, ledger, true), /CASE_DELETION_LEDGER_MISSING/);
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, '');
  assert.doesNotThrow(() => new V5Store(storeDir, undefined, ledger, true));
});

test('expired visitor pseudonyms are removed by explicit cleanup and cannot drive continuity', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-privacy-expiry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 1_000;
  const make = () => new FileFingerprintEventStore(path.join(root, 'integrity.json'), keys, () => now, 10_000, 1_000);
  const first = make();
  await first.consume('expires-event', 'expires-link', rawVisitor);
  await first.commit('expires-event', 'expires-link', 'CASE-EXPIRES');
  now += 1_001;
  await make().prune();
  assert.equal((await make().consume('later-event', 'later-link', rawVisitor)).priorCaseCount, 0);
  assert.equal(fs.readFileSync(path.join(root, 'integrity.json'), 'utf8').includes(rawVisitor), false);
});
