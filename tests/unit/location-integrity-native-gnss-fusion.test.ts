/**
 * P3 (native + Play Integrity), P4 (GNSS), P5 (fusion + calibration).
 * Play Integrity runs through the real verifier; only Google's two HTTP endpoints are simulated
 * (a locally generated RSA key signs the OAuth assertion). GNSS data here is SYNTHETIC_FIXTURE
 * unless a test sends it through the native HTTP path, where the server sets provenance.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';
import { registerV5Routes } from '../../server/v5/routes';
import type { V5Store } from '../../server/v5/store';
import { FileTokenReplayGuard, createPlayIntegrityVerifier, gnssPayloadSha256, interpretIntegrityPayload, nativeClaimRequestHash, playIntegrityConfigFromEnv, type FetchLike, type PlayIntegrityConfig } from '../../server/v5/playIntegrity';
import { analyzeGnss, parseGnssMeasurementSet, unavailableGnss, type GnssMeasurementSet, type GnssSatelliteMeasurement } from '../../server/v5/gnssIntelligence';
import { fuseLocationEvidence, type FusionInput } from '../../server/v5/locationRiskFusion';
import { evaluateFusionCalibration } from '../../server/v5/fusionCalibration';
import { assessLocationRisk } from '../../server/v5/locationRisk';
import { buildP1Assessment } from '../../server/v5/locationIntegrityP1';
import { createFingerprintVerificationService } from '../../server/v5/fingerprintVerification';
import { TEST_PIN, seedWorkspace } from '../helpers/v6Access';

process.env.INFERENCE_URL = 'http://127.0.0.1:9';
process.env['V5_SESSION-ISSUE_LIMIT'] = '200';

const PACKAGE = 'id.pavementpinn.citizen';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CONFIG: PlayIntegrityConfig = { packageName: PACKAGE, serviceAccount: { client_email: 'verifier@test.iam.example', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }, timeoutMs: 2000 };

/** Simulated Google endpoints. `payloads` maps an integrity token to its decoded tokenPayloadExternal. */
function googleFetch(payloads: Map<string, unknown>, seen: { assertions: string[] } = { assertions: [] }): FetchLike {
  return async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      const assertion = new URLSearchParams(String(init?.body)).get('assertion') ?? '';
      seen.assertions.push(assertion);
      return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
    }
    if (url === `https://playintegrity.googleapis.com/v1/${PACKAGE}:decodeIntegrityToken`) {
      assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer ya29.test');
      const token = JSON.parse(String(init?.body)).integrity_token as string;
      return payloads.has(token) ? new Response(JSON.stringify({ tokenPayloadExternal: payloads.get(token) }), { status: 200 }) : new Response('{}', { status: 400 });
    }
    return new Response('{}', { status: 404 });
  };
}
const goodPayload = (requestHash: string, overrides: Record<string, unknown> = {}) => ({
  requestDetails: { requestPackageName: PACKAGE, requestHash, timestampMillis: String(Date.now()) },
  appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: PACKAGE },
  deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
  ...overrides
});
const tmp = (name: string) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'li-native-')), name);

function claimFor(sessionId: string, mockFlag: boolean | null, extra: Record<string, unknown> = {}) {
  return { version: 1 as const, platform: 'ANDROID_NATIVE' as const, captureSessionId: sessionId, sequence: 1, capturedAt: new Date().toISOString(), latitude: -6.2006213, longitude: 106.8574412, accuracyM: 6.5, speedMps: null, altitudeM: null, headingDeg: null, mockFlag, ...extra };
}

// ---------------------------------------------------------------- P3 Play Integrity
test('Play Integrity: config needs an explicit flag, a package and a service account; no secret is echoed', () => {
  assert.equal(playIntegrityConfigFromEnv({}).config, null);
  assert.match(playIntegrityConfigFromEnv({ PLAY_INTEGRITY_ENABLED: 'true' }).problem!, /PACKAGE_NAME/);
  assert.match(playIntegrityConfigFromEnv({ PLAY_INTEGRITY_ENABLED: 'true', PLAY_INTEGRITY_PACKAGE_NAME: PACKAGE, PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: '{"bad":1}' }).problem!, /service account/);
  const ok = playIntegrityConfigFromEnv({ PLAY_INTEGRITY_ENABLED: 'true', PLAY_INTEGRITY_PACKAGE_NAME: PACKAGE, PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: JSON.stringify(CONFIG.serviceAccount) });
  assert.equal(ok.config?.packageName, PACKAGE);
});

test('Play Integrity: request hash binds every claim field and the GNSS digest', () => {
  const session = randomUUID();
  const base = nativeClaimRequestHash(claimFor(session, false));
  assert.notEqual(nativeClaimRequestHash(claimFor(session, true)), base, 'mock flag is bound');
  assert.notEqual(nativeClaimRequestHash({ ...claimFor(session, false), latitude: -6.3 }), base, 'coordinates are bound');
  assert.notEqual(nativeClaimRequestHash(claimFor(randomUUID(), false)), base, 'capture session is bound');
  assert.notEqual(nativeClaimRequestHash({ ...claimFor(session, false), gnssSha256: 'a'.repeat(64) }), base, 'GNSS digest is bound');
  const v = interpretIntegrityPayload(goodPayload(base), CONFIG, base);
  assert.equal(v.requestBound, true);
  assert.equal(interpretIntegrityPayload(goodPayload('other'), CONFIG, base).requestBound, false);
});

test('Play Integrity: real verifier decodes server-side, verifies binding, and refuses replay and wrong package', async () => {
  const session = randomUUID();
  const claim = claimFor(session, false);
  const hash = nativeClaimRequestHash(claim);
  const seen = { assertions: [] as string[] };
  const payloads = new Map<string, unknown>([['tok-good', goodPayload(hash)], ['tok-pkg', goodPayload(hash, { appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: 'com.other' } })], ['tok-root', goodPayload(hash, { deviceIntegrity: { deviceRecognitionVerdict: [] } })]]);
  const verifier = createPlayIntegrityVerifier(CONFIG, new FileTokenReplayGuard(tmp('tokens.json')), googleFetch(payloads, seen))!;

  const ok = await verifier.verify({ ...claim, integrityToken: 'tok-good' }, session);
  assert.deepEqual({ ...ok!, tokenIssuedAt: typeof ok!.tokenIssuedAt }, { appIntegrity: true, deviceIntegrity: true, requestBound: true, tokenIssuedAt: 'number' });
  assert.equal(verifier.lastVerdict(session)!.status, 'VERIFIED');
  // The OAuth assertion is an RS256 JWT for the Play Integrity scope, signed with the service account key.
  const [, payload] = seen.assertions[0].split('.');
  assert.equal(JSON.parse(Buffer.from(payload, 'base64url').toString()).scope, 'https://www.googleapis.com/auth/playintegrity');

  assert.equal(await verifier.verify({ ...claim, integrityToken: 'tok-good' }, session), null);
  assert.equal(verifier.lastVerdict(session)!.status, 'REPLAYED');
  await verifier.verify({ ...claim, integrityToken: 'tok-pkg' }, session);
  assert.equal(verifier.lastVerdict(session)!.packageMatches, false);
  assert.equal(verifier.lastVerdict(session)!.status, 'FAILED');
  await verifier.verify({ ...claim, integrityToken: 'tok-root' }, session);
  assert.equal(verifier.lastVerdict(session)!.status, 'FAILED');
  await verifier.verify({ ...claim, integrityToken: 'tok-unknown' }, session);
  assert.equal(verifier.lastVerdict(session)!.status, 'UNAVAILABLE', 'decode refusal is unavailable, never verified');
  const slow: FetchLike = (_u, init) => new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
  const timed = createPlayIntegrityVerifier({ ...CONFIG, timeoutMs: 200 }, new FileTokenReplayGuard(tmp('t2.json')), slow)!;
  assert.equal(await timed.verify({ ...claim, integrityToken: 'tok-slow' }, session), null);
  assert.match(timed.lastVerdict(session)!.reason, /timed out/);
  assert.equal(createPlayIntegrityVerifier(null, new FileTokenReplayGuard(tmp('t3.json'))), null, 'no credentials, no verifier');
});

// ---------------------------------------------------------------- P4 GNSS (synthetic fixtures)
const sat = (svid: number, cn0: number | null, extra: Partial<GnssSatelliteMeasurement> = {}): GnssSatelliteMeasurement => ({ svid, constellation: svid % 2 ? 'GPS' : 'GALILEO', cn0DbHz: cn0, carrierFrequencyHz: 1.57542e9, pseudorangeRateMps: -400 + svid * 97, agcDb: 2, usedInFix: true, ...extra });
const set = (epochs: GnssSatelliteMeasurement[][], extra: Partial<GnssMeasurementSet> = {}): GnssMeasurementSet => ({ schemaVersion: 'gnss-measurements/1', provenance: 'SYNTHETIC_FIXTURE', platform: 'ANDROID_NATIVE', androidApiLevel: 33, rawMeasurementsSupported: true, epochs: epochs.map((satellites, i) => ({ timeMs: 1_790_000_000_000 + i * 1000, satellites })), ...extra });
const openSky = (shift = 0) => [sat(1, 45 + shift), sat(2, 41), sat(3, 37), sat(4, 33), sat(5, 47), sat(6, 39), sat(7, 30), sat(8, 43)];

test('GNSS fixtures: open sky is NO_ANOMALY; each disturbance gets its own hypothesis, not "spoofing"', () => {
  const normal = analyzeGnss(set([openSky(), openSky(0.4)]));
  assert.equal(normal.hypothesis, 'NO_ANOMALY');
  assert.equal(normal.availability, 'AVAILABLE');
  assert.equal(normal.synthetic, true, 'fixtures are always marked synthetic');

  const uniform = analyzeGnss(set([[1, 2, 3, 4, 5, 6, 7].map((i) => sat(i, 46 + (i % 2) * 0.5, { pseudorangeRateMps: 120 + i * 0.3 }))]));
  assert.equal(uniform.hypothesis, 'SPOOFING_INDICATED');
  assert.ok(uniform.indicators.some((i) => i.code === 'CN0_UNIFORM_ACROSS_SATELLITES'));
  assert.ok(uniform.indicators.some((i) => i.code === 'DOPPLER_UNIFORM_ACROSS_SATELLITES'));

  const jammed = analyzeGnss(set([[1, 2, 3, 4, 5, 6].map((i) => sat(i, 18 + i, { agcDb: -12 }))]));
  assert.equal(jammed.hypothesis, 'JAMMING_INDICATED');

  const canyon = analyzeGnss(set([[sat(1, 46), sat(2, 44), sat(3, 19), sat(4, 21), sat(5, 17), sat(6, 42)]]));
  assert.equal(canyon.hypothesis, 'MULTIPATH_OR_URBAN_CANYON');

  const indoor = analyzeGnss(set([[1, 2, 3, 4, 5].map((i) => sat(i, 17 + i * 1.7))]));
  assert.equal(indoor.hypothesis, 'POOR_RECEPTION');

  const frozen = analyzeGnss(set([openSky(), openSky(), openSky()]));
  assert.ok(frozen.indicators.some((i) => i.code === 'MEASUREMENTS_FROZEN_ACROSS_EPOCHS'));
});

test('GNSS: missing fields stay null, missing data is UNAVAILABLE/UNSUPPORTED/INSUFFICIENT, never clean', () => {
  const partial = analyzeGnss(set([openSky().map((s) => ({ ...s, agcDb: null, pseudorangeRateMps: null }))]));
  assert.equal(partial.availability, 'PARTIAL');
  assert.equal(analyzeGnss(null).availability, 'UNAVAILABLE');
  assert.equal(analyzeGnss(set([openSky()], { rawMeasurementsSupported: false })).availability, 'UNSUPPORTED');
  assert.equal(analyzeGnss(set([[sat(1, 40), sat(2, 41)]])).hypothesis, 'INSUFFICIENT_DATA');
  assert.equal(unavailableGnss('UNSUPPORTED', 'PWA').hypothesis, 'INSUFFICIENT_DATA');
  assert.equal(parseGnssMeasurementSet({ ...set([openSky()]), epochs: [{ timeMs: 1, satellites: [{ svid: 1, constellation: 'GPS', cn0DbHz: 999 }] }] }, 'ANDROID_NATIVE_VERIFIED'), null, 'out-of-range C/N0 is rejected');
  assert.equal(parseGnssMeasurementSet({ ...set([openSky()]), provenance: 'ANDROID_NATIVE_VERIFIED' }, 'ANDROID_NATIVE_UNVERIFIED')!.provenance, 'ANDROID_NATIVE_UNVERIFIED', 'the server, not the client, sets provenance');
});

// ---------------------------------------------------------------- P5 fusion
const NOW = Date.now();
function p1With(samples: { lat: number; lon: number; t: number; acc?: number }[], opts: { road?: number | null; nativeStatus?: 'MOCK_INDICATED' | null; nativeEnabled?: boolean; accuracyM?: number } = {}) {
  const s = samples.map((x, i) => ({ lat: x.lat, lon: x.lon, accuracyM: x.acc ?? 8.3 + i * 0.4, capturedAt: new Date(x.t).toISOString(), speedMps: null, altitudeM: null, headingDeg: null, sequence: i + 1 }));
  const at = new Date(NOW).toISOString();
  const risk = assessLocationRisk({ samples: s, receivedAt: at, reportedPoint: [s.at(-1)!.lat, s.at(-1)!.lon], roadDistanceM: opts.road ?? 20, exifDistanceM: null });
  return buildP1Assessment({ stage: 'SUBMISSION', assessmentId: `LIP1-${randomUUID()}`, assessmentVersion: 1, previousAssessmentId: null, assessedAt: at, captureSessionId: randomUUID(), locationSource: 'device_gps', accuracyM: opts.accuracyM ?? 9, capturedAt: new Date(NOW - 1000).toISOString(), gpsSamplesStatus: 'AVAILABLE', sampleCount: s.length, historyCount: 0, roadDistanceM: opts.road ?? 20, exif: 'NOT_PRESENT', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: opts.nativeStatus ?? null, nativeEnabled: opts.nativeEnabled ?? false });
}
const steady = [0, 1, 2, 3].map((i) => ({ lat: -6.2 + i * 0.0000031 + 0.00000017, lon: 106.8 - i * 0.0000027, t: NOW - (4 - i) * 1500 }));
const fingerprintBlank = async () => createFingerprintVerificationService({ enabled: false, secretKey: null, region: 'us', timeoutMs: 100 }).verify(undefined, null);
const fuse = async (overrides: Partial<FusionInput>) => fuseLocationEvidence({ platform: 'PWA', p1: p1With(steady), fingerprint: await fingerprintBlank(), native: null, playIntegrity: null, gnss: unavailableGnss('UNSUPPORTED', 'PWA'), assessedAt: new Date(NOW).toISOString(), ...overrides });
const integersOnly = (v: unknown): boolean => typeof v === 'number' ? Number.isInteger(v) : Array.isArray(v) ? v.every(integersOnly) : v && typeof v === 'object' ? Object.values(v).every(integersOnly) : true;

test('fusion: a clean PWA report is LOW risk; native layers are UNSUPPORTED, not clean, and add no risk', async () => {
  const p1 = p1With(steady);
  const f = await fuse({ p1 });
  assert.equal(f.riskLevel, 'LOW');
  assert.equal(f.score, 0);
  assert.deepEqual(f.layers.applicable, ['P1_LOCATION', 'FINGERPRINT']);
  assert.deepEqual(f.layers.collected, ['P1_LOCATION']);
  assert.equal(f.coverageBps, 5000);
  assert.equal(f.evidence.find((e) => e.layer === 'ANDROID_NATIVE')!.availability, 'UNSUPPORTED');
  assert.ok(f.missingSignals.some((m) => m.startsWith('FINGERPRINT:')));
  assert.ok(integersOnly(f), 'fusion goes to the audit chain: integers only');
  assert.equal((await fuse({ p1 })).fusionId, f.fusionId, 'deterministic identity');
  assert.notEqual((await fuse({ p1: p1With(steady) })).fusionId, f.fusionId, 'another assessment, another identity');
});

test('fusion: missing evidence never raises risk; it lowers coverage and confidence', async () => {
  const jump = [{ lat: -6.07, lon: 106.87, t: NOW - 4000 }, { lat: -6.2, lon: 106.8, t: NOW - 2000 }];
  const withProviderMissing = await fuse({ p1: p1With(jump), fingerprint: null });
  const withProviderBlank = await fuse({ p1: p1With(jump) });
  assert.equal(withProviderMissing.score, withProviderBlank.score);
  assert.ok(withProviderMissing.score > 0);
  assert.equal(withProviderMissing.layers.collected.includes('FINGERPRINT'), false);
});

test('fusion: correlated browser-GPS indicators count once (strongest item), not summed', async () => {
  const jumpWithMismatch = p1With([{ lat: -6.07, lon: 106.87, t: NOW - 4000 }, { lat: -6.2, lon: 106.8, t: NOW - 2000 }]);
  const f = await fuse({ p1: jumpWithMismatch });
  const browser = f.evidence.filter((e) => e.group === 'BROWSER_GPS_FEED' && e.effectiveBps > 0);
  assert.ok(browser.length >= 1);
  assert.equal(f.contributing.filter((c) => c.group === 'BROWSER_GPS_FEED').length, 1);
  assert.equal(f.score, Math.round(Math.max(...browser.map((e) => e.effectiveBps)) / 100));
});

test('fusion: poor GPS quality is a confidence limitation, not risk', async () => {
  const poor = p1With(steady.map((s) => ({ ...s, acc: 180 })), { accuracyM: 180 });
  assert.equal(poor.detectionStatus, 'LOW_QUALITY', 'quality alone is not SUSPICIOUS');
  const f = await fuse({ p1: poor });
  assert.equal(f.score, 0);
  assert.equal(f.qualityLimited, true);
  assert.ok(f.confidenceBps < (await fuse({})).confidenceBps);
});

test('fusion: verified native mock indicator leads to PRIORITY_REVIEW; synthetic GNSS is excluded', async () => {
  const p1 = p1With(steady, { nativeStatus: 'MOCK_INDICATED', nativeEnabled: true });
  assert.equal(p1.detectionStatus, 'MOCK_DETECTED');
  const spoofFixture = analyzeGnss(set([[1, 2, 3, 4, 5, 6, 7].map((i) => sat(i, 46, { pseudorangeRateMps: 120 }))]));
  const f = await fuse({ platform: 'ANDROID_NATIVE', p1, native: { status: 'MOCK_INDICATED', source: 'ANDROID_NATIVE', confidence: 0.7, reason: 'isMock true', limitation: 'marker only', assessedAt: new Date(NOW).toISOString() }, gnss: spoofFixture });
  assert.equal(f.recommendedReviewerAction, 'PRIORITY_REVIEW');
  assert.equal(f.assessmentStatus, 'MOCK_DETECTED');
  assert.ok(f.contributing.some((c) => c.group === 'NATIVE_MOCK'));
  assert.equal(f.evidence.find((e) => e.layer === 'GNSS')!.reasonCode, 'GNSS_SYNTHETIC_EXCLUDED');
  assert.equal(f.contributing.some((c) => c.group === 'GNSS_SIGNAL'), false);
});

test('calibration: synthetic or small datasets never count as validated; metrics are exact', () => {
  const rows = [
    { score: 80, label: 'MANIPULATED', provenance: 'SYNTHETIC' }, { score: 40, label: 'MANIPULATED', provenance: 'SYNTHETIC' },
    { score: 10, label: 'MANIPULATED', provenance: 'SYNTHETIC' }, { score: 30, label: 'GENUINE', provenance: 'SYNTHETIC' },
    { score: 5, label: 'GENUINE', provenance: 'SYNTHETIC' }, { score: 0, label: 'GENUINE', provenance: 'SYNTHETIC' }
  ] as const;
  const r = evaluateFusionCalibration(rows, [35]);
  assert.equal(r.datasetStatus, 'SYNTHETIC_ONLY');
  assert.equal(r.validated, false);
  assert.deepEqual(r.thresholds[0], { threshold: 35, tp: 2, fp: 0, tn: 3, fn: 1, precision: 1, recall: 0.6667, falsePositiveRate: 0, falseNegativeRate: 0.3333 });
  assert.equal(evaluateFusionCalibration(rows.map((x) => ({ ...x, provenance: 'REAL_WORLD_PILOT' as const }))).validated, false, 'too few real rows');
  assert.equal(evaluateFusionCalibration([]).datasetStatus, 'EMPTY');
});

// ---------------------------------------------------------------- HTTP: native intake, GNSS binding, providers
let server: Server;
let base = '';
let store: V5Store;
let codes: Record<string, string> = {};
let dataDir = '';
const payloads = new Map<string, unknown>();

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-native-http-'));
  codes = seedWorkspace(dataDir);
  const app = express();
  app.use(express.json({ limit: '7mb' }));
  const router = express.Router();
  const verifier = createPlayIntegrityVerifier(CONFIG, new FileTokenReplayGuard(path.join(dataDir, 'pi-tokens.json')), googleFetch(payloads));
  store = registerV5Routes(router, { dataDir, lenientCapture: true, playIntegrityVerifier: verifier, nativeIntakeEnabled: true }).store;
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const call = async (url: string, opts: { token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token, 'x-v6-pin': TEST_PIN } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: res.status, body: (await res.json()) as any };
};
const device = async () => (await call('/api/v5/session/device', { body: {} })).body.data.token as string;
async function photo(token: string) {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0, 38]), Buffer.from(randomUUID()), Buffer.from([0xff, 0xd9])]);
  const { nonce } = (await call('/api/v5/capture/nonce', { token, body: { action: 'OVERVIEW', evidenceDigest: createHash('sha256').update(bytes).digest('hex') } })).body.data;
  return (await call('/api/v5/evidence', { token, body: { nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind: 'OVERVIEW', gps: { lat: -6.2006, lon: 106.8574, accuracyM: 8 }, clientTime: new Date().toISOString() } })).body.data.id as string;
}
async function nativeSubmit(opts: { mockFlag: boolean | null; token?: string; gnss?: unknown; gnssDigest?: string | null; tokenValue?: string }) {
  const citizen = await device();
  const session = randomUUID();
  const gnssSha256 = opts.gnssDigest === undefined ? (opts.gnss === undefined ? undefined : gnssPayloadSha256(opts.gnss)) : opts.gnssDigest;
  const claim = claimFor(session, opts.mockFlag, gnssSha256 ? { gnssSha256 } : {});
  const integrityToken = opts.tokenValue ?? `tok-${randomUUID()}`;
  payloads.set(integrityToken, goodPayload(nativeClaimRequestHash(claim)));
  const evidenceId = await photo(citizen);
  return call('/api/v5/cases', { token: citizen, body: {
    mode: 'SINGLE', evidenceIds: [evidenceId], lat: claim.latitude, lon: claim.longitude, accuracyM: claim.accuracyM, locationSource: 'device_gps', locationCapturedAt: claim.capturedAt,
    locationConfirmation: { confirmed: true, at: new Date().toISOString() }, captureSessionId: session,
    nativeLocationClaim: { ...claim, integrityToken }, ...(opts.gnss === undefined ? {} : { gnssMeasurements: opts.gnss })
  } });
}

test('HTTP: verified native isMock=true gives MOCK_DETECTED, never a rejection, and a separate Play Integrity verdict', async () => {
  const sent = await nativeSubmit({ mockFlag: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.state, 'TRIAGE', 'native mock indication never rejects');
  assert.equal(sent.body.data.locationIntegrityP1.status, 'MOCK_DETECTED');
  const rec = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(rec.platform, 'ANDROID_NATIVE');
  assert.equal(rec.native!.status, 'MOCK_INDICATED');
  assert.equal(rec.playIntegrity!.status, 'VERIFIED');
  assert.deepEqual(rec.playIntegrity!.deviceIntegrity, ['MEETS_DEVICE_INTEGRITY']);
  assert.equal(rec.fusion!.recommendedReviewerAction, 'PRIORITY_REVIEW');
  assert.equal(store.get(sent.body.data.caseId)!.hazard, false, 'severity untouched');
  assert.doesNotMatch(JSON.stringify(sent.body.data.locationIntegrityP1), /tok-|integrity|PLAY_|deviceIntegrity/i, 'no provider data reaches the citizen');
});

test('HTTP: a replayed integrity token is not trusted, and no MOCK_DETECTED comes from it', async () => {
  const first = await nativeSubmit({ mockFlag: false, tokenValue: 'tok-replay-1' });
  assert.equal(store.get(first.body.data.caseId)!.locationIntegrityP1!.playIntegrity!.status, 'VERIFIED');
  const replay = await nativeSubmit({ mockFlag: true, tokenValue: 'tok-replay-1' });
  assert.equal(replay.status, 200);
  const rec = store.get(replay.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(rec.playIntegrity!.status, 'REPLAYED');
  assert.equal(rec.native!.status, 'NATIVE_SIGNAL_UNVERIFIED');
  assert.notEqual(rec.current.detectionStatus, 'MOCK_DETECTED');
  assert.equal(rec.current.detectionStatus, 'SUSPICIOUS', 'a replayed token is not NORMAL either: the single status reflects it');
  assert.ok(replay.body.data.locationIntegrityP1.topics.includes('DEVICE_INTEGRITY'), JSON.stringify(replay.body.data.locationIntegrityP1.topics));
  assert.ok(rec.fusion!.contributing.some((c) => c.group === 'APP_INTEGRITY'), 'replay is itself an indicator for review');
});

/** A measurement set whose epochs end `endsAgoMs` before now (the claim is captured at now). */
const timedSet = (endsAgoMs: number) => {
  const s = set([openSky(), openSky(0.4)], { provenance: 'ANDROID_NATIVE_VERIFIED' });
  return { ...s, epochs: s.epochs.map((e, i, all) => ({ ...e, timeMs: Date.now() - endsAgoMs - (all.length - 1 - i) * 1000 })) };
};

test('HTTP: GNSS counts as verified only when its digest is inside the token-bound claim', async () => {
  const gnss = timedSet(500);
  const bound = await nativeSubmit({ mockFlag: false, gnss });
  const boundRec = store.get(bound.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(boundRec.gnss!.provenance, 'ANDROID_NATIVE_VERIFIED');
  assert.equal(boundRec.gnss!.hypothesis, 'NO_ANOMALY');
  assert.equal(boundRec.gnss!.synthetic, false, 'server-set provenance, not the client field');

  const tampered = await nativeSubmit({ mockFlag: false, gnss, gnssDigest: 'f'.repeat(64) });
  assert.equal(store.get(tampered.body.data.caseId)!.locationIntegrityP1!.gnss!.provenance, 'ANDROID_NATIVE_UNVERIFIED');
  const malformed = await nativeSubmit({ mockFlag: false, gnss: { schemaVersion: 'gnss-measurements/1', epochs: 'x' } });
  assert.equal(store.get(malformed.body.data.caseId)!.locationIntegrityP1!.gnss!.availability, 'UNAVAILABLE');
});

test('HTTP: a PWA report records native, Play Integrity and GNSS as UNSUPPORTED', async () => {
  const citizen = await device();
  const evidenceId = await photo(citizen);
  const sent = await call('/api/v5/cases', { token: citizen, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -6.2106, lon: 106.8474, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() }, mockFlag: true } });
  const rec = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(rec.platform, 'PWA');
  assert.equal(rec.native, null);
  assert.equal(rec.gnss!.availability, 'UNSUPPORTED');
  assert.equal(rec.fusion!.evidence.find((e) => e.layer === 'PLAY_INTEGRITY')!.availability, 'UNSUPPORTED');
});

test('HTTP: provider readiness is staff-only and carries no secret', async () => {
  assert.equal((await call('/api/v5/location-integrity/providers', { token: await device() })).status, 403);
  const coord = (await call('/api/v6/session', { body: { code: codes['ACC-COORD'], pin: TEST_PIN } })).body.data.token as string;
  const r = await call('/api/v5/location-integrity/providers', { token: coord });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.playIntegrity.status, 'CONFIGURED_NOT_LIVE_VALIDATED');
  assert.equal(r.body.data.androidNativeIntake.status, 'ENABLED');
  assert.doesNotMatch(JSON.stringify(r.body), /PRIVATE KEY|ya29|client_email|verifier@/);
});

test('restart: a preflight saved before a restart still binds after it', async () => {
  const citizen = await device();
  const session = randomUUID();
  const point = { lat: -6.2206, lon: 106.8374 };
  const samples = [0, 1, 2, 3].map((i) => ({ sequence: i + 1, lat: point.lat + i * 0.0000031, lon: point.lon - i * 0.0000027, accuracyM: 8 + i * 0.7, t: Date.now() - (4 - i) * 1500, speedMps: null, altitudeM: null, headingDeg: null }));
  const body = { ...point, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), captureSessionId: session, gpsSamples: samples };
  const seen = (await call('/api/v5/location-integrity/preflight', { token: citizen, body })).body.data.assessment;
  const evidenceId = await photo(citizen);
  // A second runtime over the same data dir stands in for the restarted process.
  const app = express();
  app.use(express.json({ limit: '7mb' }));
  const router = express.Router();
  const restarted = registerV5Routes(router, { dataDir, lenientCapture: true });
  app.use(router);
  const second = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const url = `http://127.0.0.1:${(second.address() as AddressInfo).port}`;
    const res = await fetch(`${url}/api/v5/cases`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-v5-session': citizen }, body: JSON.stringify({ mode: 'SINGLE', evidenceIds: [evidenceId], ...body, locationConfirmation: { confirmed: true, at: new Date().toISOString(), assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status } }) });
    const sent = await res.json() as any;
    assert.equal(res.status, 200, JSON.stringify(sent));
    assert.equal(restarted.store.get(sent.data.caseId)!.locationIntegrityP1!.binding.outcome, 'BOUND');
  } finally { second.close(); }
});

test('privacy: the fusion written to the append-only log carries no provider event reference', async () => {
  const fp = await fingerprintBlank();
  const verified = { ...fp, status: 'VERIFIED' as const, verified: true, eventReference: 'hmac-ref-abcdef0123456789' };
  const f = await fuse({ fingerprint: verified });
  assert.doesNotMatch(JSON.stringify(f), /hmac-ref|abcdef0123/);
  assert.ok(f.evidence.filter((e) => e.layer === 'FINGERPRINT').every((e) => /event verified server-side/.test(e.provenance)));
});

test('HTTP: GNSS recorded long before the claimed fix is not evidence, even with a bound digest', async () => {
  const stale = await nativeSubmit({ mockFlag: false, gnss: timedSet(10 * 60_000) });
  const rec = store.get(stale.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(rec.native!.status, 'VERIFIED_NATIVE_SIGNAL', 'the claim itself is verified');
  assert.equal(rec.gnss!.provenance, 'ANDROID_NATIVE_UNVERIFIED', 'but its GNSS epochs are 10 minutes old');
  assert.match(rec.gnss!.limitations[0], /600 s away from the claimed fix/);
  assert.equal(rec.fusion!.contributing.some((c) => c.group === 'GNSS_SIGNAL'), false);
});

test('Play Integrity: a stale or future-dated token is STALE, never VERIFIED, and adds no risk', async () => {
  const { assessNativeLocationClaim } = await import('../../server/v5/nativeIntegrity');
  for (const [label, issuedMs] of [['10 minutes old', Date.now() - 10 * 60_000], ['5 minutes in the future', Date.now() + 5 * 60_000]] as const) {
    const session = randomUUID();
    const claim = claimFor(session, true);
    const token = `tok-stale-${randomUUID()}`;
    const payload = goodPayload(nativeClaimRequestHash(claim));
    (payload.requestDetails as Record<string, unknown>).timestampMillis = String(issuedMs);
    const verifier = createPlayIntegrityVerifier(CONFIG, new FileTokenReplayGuard(tmp('stale.json')), googleFetch(new Map([[token, payload]])))!;
    const native = await assessNativeLocationClaim({ ...claim, integrityToken: token }, session, verifier);
    const verdict = verifier.lastVerdict(session)!;
    assert.equal(verdict.status, 'STALE', label);
    assert.equal(native.status, 'NATIVE_SIGNAL_UNVERIFIED', `${label}: the isMock flag is not trusted`);
    const f = await fuse({ platform: 'ANDROID_NATIVE', native, playIntegrity: verdict, gnss: analyzeGnss(null) });
    const item = f.evidence.find((e) => e.layer === 'PLAY_INTEGRITY')!;
    assert.equal(item.availability, 'VERIFICATION_FAILED');
    assert.equal(item.effectiveBps, 0, `${label}: a stale token is not a finding`);
    assert.notEqual(f.assessmentStatus, 'MOCK_DETECTED');
  }
});

test('privacy: raw native claims, integrity tokens and raw GNSS measurements are never persisted', async () => {
  const sent = await nativeSubmit({ mockFlag: false, gnss: timedSet(500), tokenValue: `tok-privacy-${randomUUID()}` });
  const c = store.get(sent.body.data.caseId)!;
  const persisted = [JSON.stringify(c), ...store.eventsFor(c.id, c.chainId).map((e) => JSON.stringify(e.payload))].join('\n');
  // Only derived results are kept: no token, no per-satellite values, no claim coordinates or mock boolean.
  // `"epochs":<n>` in the analysis summary is a count; a raw measurement list would be `"epochs":[`.
  const raw = /tok-privacy-|integrityToken|"cn0DbHz"|"pseudorangeRateMps"|"agcDb"|"epochs":\[|"svid"|"mockFlag"|gnssSha256/.exec(persisted);
  assert.equal(raw, null, raw ? `raw field persisted: ${persisted.slice(Math.max(0, raw.index - 160), raw.index + 80)}` : '');
  const tokenStore = fs.readFileSync(path.join(dataDir, 'pi-tokens.json'), 'utf8');
  assert.doesNotMatch(tokenStore, /tok-privacy-/, 'the replay guard keeps a hash, not the token');
});
