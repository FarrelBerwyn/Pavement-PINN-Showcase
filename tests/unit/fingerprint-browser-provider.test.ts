import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserFingerprintProvider, type FingerprintAgent } from '../../src/services/fingerprintProvider';

const enabled = { enabled: true, publicKey: 'public-browser-key', region: 'ap' as const };
const noWait = { minStartDelayMs: 0, getTimeoutMs: 20, maxWaitMs: 100 };
const validKey = 'a'.repeat(32);
const sessionId = '2c730aaa-1320-44cd-b6fb-77ba1e7cf657';

test('browser adapter remains optional and rejects invalid local binding inputs', async () => {
  let loads = 0;
  const provider = createBrowserFingerprintProvider({ enabled: false, publicKey: 'key' }, async () => { loads++; throw new Error('must not load'); }, noWait);
  assert.equal(await provider.eventId(validKey, sessionId), null);
  assert.equal(loads, 0);
  const enabledProvider = createBrowserFingerprintProvider(enabled, async () => { loads++; return { get: async () => ({ event_id: 'event-id-123' }) }; }, noWait);
  assert.equal(await enabledProvider.eventId('short', sessionId), null);
  assert.equal(await enabledProvider.eventId(validKey, 'not-a-session'), null);
  assert.equal(loads, 0);
});

test('blocked SDK loading, invalid event response, and timeout fail open', async () => {
  const blocked = createBrowserFingerprintProvider(enabled, async () => { throw new Error('blocked script'); }, noWait);
  assert.equal(await blocked.eventId(validKey, sessionId), null);
  const malformed = createBrowserFingerprintProvider(enabled, async () => ({ get: async () => ({ event_id: 42 }) }), noWait);
  assert.equal(await malformed.eventId(validKey, sessionId), null);
  const stalled: FingerprintAgent = { get: async () => new Promise(() => undefined) };
  const timed = createBrowserFingerprintProvider(enabled, async () => stalled, { ...noWait, maxWaitMs: 5 });
  assert.equal(await timed.eventId(validKey, sessionId), null);
});

test('browser adapter sends only the derived submission link and returns event ID', async () => {
  let requestedUrl = '';
  let requestedRegion: string | undefined;
  let requestedLinkedId = '';
  let requestedTimeout: number | undefined;
  const provider = createBrowserFingerprintProvider(enabled, async (url, region) => {
    requestedUrl = url;
    requestedRegion = region;
    return {
      get: async (options) => {
        requestedLinkedId = options?.linkedId ?? '';
        requestedTimeout = options?.timeout;
        return { event_id: '1700000000000.abcDEF' };
      }
    };
  }, noWait);
  assert.equal(await provider.eventId(validKey, sessionId), '1700000000000.abcDEF');
  assert.equal(requestedUrl, 'https://fpjscdn.net/v4/public-browser-key');
  assert.equal(requestedRegion, 'ap');
  assert.match(requestedLinkedId, /^[a-f0-9]{64}$/);
  assert.notEqual(requestedLinkedId, validKey);
  assert.equal(requestedTimeout, 20);
});
