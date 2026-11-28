import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileFingerprintEventStore } from '../../server/v5/fingerprintEventStore';
import { fingerprintReference, fingerprintReferences, type FingerprintHmacKeyring } from '../../server/v5/fingerprintReferences';

const OLD = Buffer.from('old-key-material-at-least-thirty-two-bytes');
const NEW = Buffer.from('new-key-material-at-least-thirty-two-bytes');
const keyV1: FingerprintHmacKeyring = { activeVersion: 'v1', keys: { v1: OLD } };
const keyV2Overlap: FingerprintHmacKeyring = { activeVersion: 'v2', keys: { v1: OLD, v2: NEW } };
const link = (n: string) => `submission-link-${n}`;
function fixture(t: test.TestContext, ring = keyV1, eventTtl = 86_400_000, visitorTtl = 90 * 86_400_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-event-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const file = path.join(dir, 'integrity.json');
  return { file, now: () => now, advance: (ms: number) => { now += ms; }, make: (keys = ring) => new FileFingerprintEventStore(file, keys, () => now, eventTtl, visitorTtl) };
}

test('event replay binds to one linked submission and survives store restart', async (t) => {
  const f = fixture(t);
  const first = await f.make().consume('raw-event-1', link('A'), 'raw-visitor-a');
  assert.equal(first.status, 'FIRST_USE');
  assert.equal(first.priorCaseCount, 0);
  assert.equal((await f.make().consume('raw-event-1', link('A'), 'raw-visitor-a')).status, 'SAME_SUBMISSION');
  assert.equal((await f.make().consume('raw-event-1', link('B'), 'raw-visitor-a')).status, 'REPLAY_CONFLICT');
  assert.equal(await f.make().commit('raw-event-1', link('A'), 'CASE-A'), true);
  assert.equal((await f.make().consume('raw-event-1', link('B'), 'raw-visitor-a')).status, 'REPLAY_CONFLICT', 'a committed event cannot be associated with another case');
  assert.equal(await f.make().commit('raw-event-1', link('B'), 'CASE-B'), false, 'a committed event cannot be committed to a second case');
  const restarted = f.make();
  const otherEvent = await restarted.consume('raw-event-2', link('B'), 'raw-visitor-a');
  assert.equal(otherEvent.status, 'FIRST_USE');
  assert.equal(otherEvent.priorCaseCount, 1, 'same raw visitor pseudonym links reports without storing the raw value');
  assert.equal(await restarted.commit('raw-event-2', link('B'), 'CASE-B'), true);
  const persisted = fs.readFileSync(f.file, 'utf8');
  for (const raw of ['raw-event-1', 'raw-event-2', 'raw-visitor-a', link('A'), link('B')]) assert.equal(persisted.includes(raw), false, `raw ${raw} must not persist`);
  assert.equal(persisted.includes(first.eventReference), true, 'only event HMAC reference is persisted');
});

test('different independent submissions cannot concurrently consume one event ID', async (t) => {
  const f = fixture(t);
  const store = f.make();
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, i) => store.consume('one-raw-event', link(`independent-${i}`), null)));
  assert.equal(attempts.filter((r) => r.status === 'FIRST_USE').length, 1);
  assert.equal(attempts.filter((r) => r.status === 'REPLAY_CONFLICT').length, 11);
  const sameKeyAttempts = await Promise.all(Array.from({ length: 10 }, () => store.consume('same-key-event', link('same'), null)));
  assert.equal(sameKeyAttempts.every((r) => r.status === 'FIRST_USE' || r.status === 'SAME_SUBMISSION'), true);
});

test('event reservation and visitor index have bounded retention and case deletion', async (t) => {
  const f = fixture(t, keyV1, 1_000, 2_000);
  const store = f.make();
  await store.consume('old-event', link('old'), 'visitor-old');
  await store.commit('old-event', link('old'), 'CASE-OLD');
  assert.equal((await store.consume('new-event', link('new'), 'visitor-old')).priorCaseCount, 1);
  const erased = await store.deleteCaseReferences('CASE-OLD');
  assert.equal(erased.visitorCaseReferencesRemoved, 1);
  assert.equal(erased.eventBindingsDetached, 1);
  assert.equal((await store.consume('newer-event', link('newer'), 'visitor-old')).priorCaseCount, 0);
  const restarted = f.make();
  const repeatedDelete = await restarted.deleteCaseReferences('CASE-OLD');
  assert.deepEqual(repeatedDelete, { visitorCaseReferencesRemoved: 0, eventBindingsDetached: 0 }, 'delete retry is safe after a lost acknowledgement');
  f.advance(2_001);
  await restarted.prune();
  assert.equal((await f.make().consume('old-event', link('after-expiry'), 'visitor-old')).status, 'FIRST_USE');
  assert.equal((await f.make().consume('after-expiry-event', link('later'), 'visitor-old')).priorCaseCount, 0);
});

test('replayed commit does not extend the configured visitor retention period', async (t) => {
  const f = fixture(t, keyV1, 10_000, 2_000);
  const first = f.make();
  await first.consume('retained-event', link('retained'), 'visitor-retained');
  await first.commit('retained-event', link('retained'), 'CASE-RETAINED');
  f.advance(1_000);
  await f.make().commit('retained-event', link('retained'), 'CASE-RETAINED');
  f.advance(1_001);
  assert.equal((await f.make().consume('later-event', link('later'), 'visitor-retained')).priorCaseCount, 0, 'retention expires from first commit despite retries');
});

test('versioned pseudonyms are deterministic, visitor-scoped, and overlap during key rotation', async (t) => {
  const oldA = fingerprintReference(keyV1, 'visitor_id', 'visitor-A');
  const oldAgain = fingerprintReference(keyV1, 'visitor_id', 'visitor-A');
  const oldB = fingerprintReference(keyV1, 'visitor_id', 'visitor-B');
  const eventRef = fingerprintReference(keyV1, 'event_id', 'visitor-A');
  const linkRef = fingerprintReference(keyV1, 'linked_id', 'visitor-A');
  assert.deepEqual(oldA, oldAgain);
  assert.notEqual(oldA.value, oldB.value);
  assert.notEqual(oldA.value, eventRef.value, 'HMAC(visitor_id) uses a separate domain from HMAC(event_id)');
  assert.notEqual(oldA.value, linkRef.value, 'HMAC(visitor_id) uses a separate domain from HMAC(linkedId)');
  const f = fixture(t, keyV1);
  const oldStore = f.make();
  await oldStore.consume('event-old', link('old'), 'visitor-A');
  await oldStore.commit('event-old', link('old'), 'CASE-OLD');
  const rotated = f.make(keyV2Overlap);
  const newUse = await rotated.consume('event-new', link('new'), 'visitor-A');
  assert.equal(newUse.priorCaseCount, 1, 'keeping old key version during rotation preserves visitor match');
  assert.equal(newUse.eventReference, fingerprintReference(keyV2Overlap, 'event_id', 'event-new').value);
  assert.notDeepEqual(fingerprintReferences(keyV2Overlap, 'visitor_id', 'visitor-A').map((r) => r.value), [oldA.value]);
});
