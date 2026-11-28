import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFingerprintVerificationService, fingerprintConfigFromEnv } from '../../server/v5/fingerprintVerification';
import { FileFingerprintEventStore } from '../../server/v5/fingerprintEventStore';
import type { FingerprintHmacKeyring } from '../../server/v5/fingerprintReferences';

const NOW = Date.parse('2026-11-25T04:00:00.000Z');
const LINK = '0123456789abcdef'.repeat(4);
const EVENT_ID = 'evt_20261125.AbCdEf012';
const config = { enabled: true, secretKey: 'server-only-secret', region: 'ap' as const, timeoutMs: 1000 };
const keyring: FingerprintHmacKeyring = { activeVersion: 'v1', keys: { v1: Buffer.from('v1-test-key-material-at-least-32-bytes') } };
function store(t: test.TestContext, prefix = 'fp-verification') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new FileFingerprintEventStore(path.join(dir, 'fingerprint-integrity.json'), keyring, () => NOW);
}
function event(eventId = EVENT_ID, linkedId = LINK, overrides: Record<string, unknown> = {}) {
  return { event_id: eventId, linked_id: linkedId, timestamp: NOW, source: 'browser', sdk: { platform: 'js' }, identification: { visitor_id: 'raw-visitor-id-must-not-persist', visitor_found: true, confidence: { score: 0.91 } }, bot: 'not_detected', vpn: false, vpn_confidence: 'high', proxy: false, tampering: false, tampering_confidence: 'high', ...overrides };
}
const fakeFetch = (body: unknown, status = 200) => async (url: string | URL, init?: RequestInit) => {
  assert.equal(String(url), `https://ap.api.fpjs.io/v4/events/${EVENT_ID}`);
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer server-only-secret');
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};

test('verified provider signals normalize only after exact server event and linkedId checks', async (t) => {
  const events = store(t);
  const service = createFingerprintVerificationService(config, fakeFetch(event(EVENT_ID, LINK, { bot: 'bad', vpn: true, vpn_confidence: 'medium', proxy: true, tampering: true, tampering_confidence: 'low', location_spoofing: true })), () => NOW, events);
  const result = await service.verify(EVENT_ID, LINK);
  assert.equal(result.status, 'VERIFIED');
  assert.equal(result.verified, true);
  assert.equal(result.signals.bot.status, 'SUSPICIOUS');
  assert.equal(result.signals.vpn.status, 'SUSPICIOUS');
  assert.equal(result.signals.proxy.status, 'SUSPICIOUS');
  assert.equal(result.signals.browserTampering.confidence, 0.4);
  assert.equal(result.signals.deviceConsistency.observedValue, 'no_prior_pseudonymous_match');
  assert.equal(result.signals.deviceConsistency.confidence, 0.91);
  assert.equal(result.signals.geoSpoofing.status, 'UNSUPPORTED');
  assert.equal(JSON.stringify(result).includes(EVENT_ID), false);
  assert.equal(JSON.stringify(result).includes('raw-visitor-id-must-not-persist'), false);
  assert.equal(result.eventReference?.length, 64);
  assert.equal(await service.commit(EVENT_ID, LINK, 'CASE-1'), true);
});

test('another linkedId, event mismatch, stale event, and non-JS event remain unverified', async (t) => {
  const events = store(t);
  const linked = createFingerprintVerificationService(config, fakeFetch(event()), () => NOW, events);
  assert.equal((await linked.verify(EVENT_ID, 'different-link')).status, 'INVALID');
  const mismatch = createFingerprintVerificationService(config, fakeFetch(event('someone_else')), () => NOW, events);
  assert.equal((await mismatch.verify(EVENT_ID, LINK)).status, 'INVALID');
  const stale = createFingerprintVerificationService(config, fakeFetch(event(EVENT_ID, LINK, { timestamp: NOW - 31 * 60_000 })), () => NOW, events);
  assert.equal((await stale.verify(EVENT_ID, LINK)).status, 'INVALID');
  const mobileEvent = createFingerprintVerificationService(config, fakeFetch(event(EVENT_ID, LINK, { source: 'device', sdk: { platform: 'android' } })), () => NOW, events);
  assert.equal((await mobileEvent.verify(EVENT_ID, LINK)).status, 'INVALID');
});

test('provider failures, missing signals, null fields, and invalid configuration fail open without safe verdicts', async (t) => {
  const events = store(t);
  assert.equal((await createFingerprintVerificationService({ ...config, enabled: false }, fetch, () => NOW, events).verify(EVENT_ID, LINK)).status, 'NOT_CONFIGURED');
  assert.equal((await createFingerprintVerificationService(config, fetch, () => NOW, events).verify(null, LINK)).status, 'NOT_SUBMITTED');
  assert.equal((await createFingerprintVerificationService(config, fetch, () => NOW, events).verify('../bad', LINK)).status, 'INVALID');
  const timeout = createFingerprintVerificationService(config, async (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))), () => NOW, events);
  assert.equal((await timeout.verify(EVENT_ID, LINK)).status, 'TIMEOUT');
  const serverError = createFingerprintVerificationService(config, fakeFetch({ error: 'denied' }, 403), () => NOW, events);
  assert.equal((await serverError.verify(EVENT_ID, LINK)).status, 'FAILED');
  const notFound = createFingerprintVerificationService(config, fakeFetch({ error: 'not found' }, 404), () => NOW, events);
  assert.equal((await notFound.verify(EVENT_ID, LINK)).status, 'FAILED');
  const malformedResponse = createFingerprintVerificationService(config, async () => new Response('{', { status: 200 }), () => NOW, events);
  assert.equal((await malformedResponse.verify(EVENT_ID, LINK)).status, 'FAILED');
  const missingFields = createFingerprintVerificationService(config, fakeFetch(event(EVENT_ID, LINK, { bot: null, vpn: null, proxy: null, tampering: null, identification: null, location_spoofing: true })), () => NOW, store(t));
  const partial = await missingFields.verify(EVENT_ID, LINK);
  assert.equal(partial.status, 'VERIFIED');
  assert.equal(partial.signals.vpn.status, 'UNAVAILABLE');
  assert.equal(partial.signals.deviceConsistency.status, 'UNAVAILABLE');
  assert.equal(partial.signals.geoSpoofing.status, 'UNSUPPORTED');
  const noStore = await createFingerprintVerificationService(config, fakeFetch(event()), () => NOW).verify(EVENT_ID, LINK);
  assert.equal(noStore.status, 'FAILED', 'provider evidence stays unavailable without durable replay protection');
  assert.equal(fingerprintConfigFromEnv({ FINGERPRINT_ENABLED: 'true', FINGERPRINT_SHADOW_MODE: 'true', FINGERPRINT_API_KEY: 'secret', FINGERPRINT_REGION: 'not-a-region' }).configurationError !== null, true);
  assert.equal(fingerprintConfigFromEnv({ FINGERPRINT_ENABLED: 'true', FINGERPRINT_SHADOW_MODE: 'false', FINGERPRINT_API_KEY: 'secret' }).enabled, false);
  assert.equal(fingerprintConfigFromEnv({ FINGERPRINT_ENABLED: 'true', FINGERPRINT_SHADOW_MODE: 'true', FINGERPRINT_API_KEY: 'secret', FINGERPRINT_REGION: 'ap' }).enabled, true);
  assert.equal(fingerprintConfigFromEnv({ FINGERPRINT_ENABLED: 'true', FINGERPRINT_API_KEY: 'secret' }).enabled, false);
  assert.equal(fingerprintConfigFromEnv({}).visitorRetentionDays, 90, 'visitor pseudonym retention defaults to 90 days');
  assert.equal(fingerprintConfigFromEnv({ FINGERPRINT_VISITOR_RETENTION_DAYS: '999' }).visitorRetentionDays, 365, 'retention configuration has a hard upper bound');
});
