/**
 * Normal use vs adversarial profiles through the P1 engine, the submission-path assessment and the
 * fusion. Pins down what the browser path can and cannot separate:
 *   - ordinary bad conditions (indoor, clock offset, laptop Wi-Fi fix) are LOW_QUALITY, not SUSPICIOUS;
 *   - physically impossible jumps are SUSPICIOUS even when diluted among steady readings;
 *   - scripted shortcuts (no check, no trail) are visible to reviewers through the protocol layer;
 *   - KNOWN LIMITS are asserted as such, so a future change cannot silently claim more: a realistic
 *     mock feed and a cached fix on a still phone are indistinguishable from client data alone.
 * Synthetic profiles: they test the rules, they are not a detection-rate measurement.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assessLocationRisk, type LocationHistoryPoint, type LocationSample } from '../../server/v5/locationRisk';
import { buildP1Assessment } from '../../server/v5/locationIntegrityP1';
import { fuseLocationEvidence } from '../../server/v5/locationRiskFusion';
import { PROTOCOL_POLICY, assessSubmissionProtocol, type ProtocolInput } from '../../server/v5/locationProtocol';
import { unavailableGnss } from '../../server/v5/gnssIntelligence';
import { FileLocationPreflightStore, MAX_PENDING_RECORDS, MAX_PREFLIGHTS_PER_ACTOR, MAX_PREFLIGHTS_PER_SESSION, type PreflightInput } from '../../server/v5/locationPreflight';
import { bannedWordsIn } from '../../src/domain/v5/wording';

const NOW = Date.parse('2026-11-30T03:00:00.000Z');
const at = new Date(NOW).toISOString();
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
const jit = (m: number) => (rnd() * 2 * m) / 111_000;

function trail(n: number, o: { lat?: number; lon?: number; acc?: number | ((i: number) => number); jitterM?: number; stepS?: number; ageS?: number } = {}): LocationSample[] {
  return Array.from({ length: n }, (_, i) => ({
    lat: (o.lat ?? -6.2006213) + (o.jitterM ? jit(o.jitterM) : 0), lon: (o.lon ?? 106.8574412) + (o.jitterM ? jit(o.jitterM) : 0),
    accuracyM: typeof o.acc === 'function' ? o.acc(i) : o.acc ?? 8,
    capturedAt: new Date(NOW - (o.ageS ?? 0) * 1000 - (n - 1 - i) * (o.stepS ?? 1.5) * 1000).toISOString(),
    speedMps: null, altitudeM: null, headingDeg: null, sequence: i + 1
  }));
}

interface Profile { samples: LocationSample[]; source?: 'device_gps' | 'map_pin' | 'manual'; history?: LocationHistoryPoint[]; pointAcc?: number; captureAgeS?: number; protocol?: Partial<ProtocolInput> }
function run(p: Profile) {
  const last = p.samples.at(-1);
  const point: [number, number] = last ? [last.lat, last.lon] : [-6.2006213, 106.8574412];
  const source = p.source ?? 'device_gps';
  const risk = assessLocationRisk({ samples: p.samples, receivedAt: at, reportedPoint: point, history: p.history, roadDistanceM: 15, exifDistanceM: null });
  const p1 = buildP1Assessment({
    stage: 'SUBMISSION', assessmentId: 'LIP1-00000000-0000-4000-8000-000000000001', assessmentVersion: 1, previousAssessmentId: null, assessedAt: at, captureSessionId: null,
    locationSource: source, accuracyM: p.pointAcc ?? last?.accuracyM ?? 10, capturedAt: source === 'device_gps' ? new Date(NOW - (p.captureAgeS ?? 1) * 1000).toISOString() : null,
    gpsSamplesStatus: p.samples.length ? 'AVAILABLE' : 'UNAVAILABLE', sampleCount: p.samples.length, historyCount: p.history?.length ?? 0, roadDistanceM: 15,
    exif: 'NOT_PRESENT', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: null, nativeEnabled: false
  });
  const protocol = assessSubmissionProtocol({ platform: 'PWA', locationSource: source, gpsSamplesStatus: p.samples.length ? 'PROVIDED' : 'NONE', bindingOutcome: 'BOUND', locationChangedM: 0, ledger: { attempts: 1, refused: 0, distinctInputs: 1, statuses: ['NORMAL'] }, ...p.protocol });
  const fusion = fuseLocationEvidence({ platform: 'PWA', p1, fingerprint: null, native: null, playIntegrity: null, gnss: unavailableGnss('UNSUPPORTED', 'pwa'), protocol, assessedAt: at });
  return { p1, protocol, fusion, codes: protocol.indicators.map((i) => i.code) };
}

// ---- Normal use: never SUSPICIOUS for ordinary conditions -----------------------------------------
test('normal: phone outdoors with good GPS is NORMAL, LOW, routine, no deviation', () => {
  const r = run({ samples: trail(8, { jitterM: 3, acc: (i) => 6 + i * 0.3 }) });
  assert.equal(r.p1.detectionStatus, 'NORMAL');
  assert.equal(r.fusion.recommendedReviewerAction, 'ROUTINE');
  assert.deepEqual(r.codes, []);
});

test('normal: indoor / dense alley (80 m accuracy) is LOW_QUALITY, not SUSPICIOUS, no risk', () => {
  const r = run({ samples: trail(8, { jitterM: 25, acc: 80 }), pointAcc: 80 });
  assert.equal(r.p1.detectionStatus, 'LOW_QUALITY');
  assert.equal(r.fusion.score, 0);
  assert.equal(r.fusion.recommendedReviewerAction, 'ROUTINE');
});

test('normal: phone clock six minutes late is LOW_QUALITY', () => {
  assert.equal(run({ samples: trail(6, { jitterM: 3, acc: 7 }), captureAgeS: 6 * 60 }).p1.detectionStatus, 'LOW_QUALITY');
});

test('normal: laptop Wi-Fi fix (1200 m accuracy) is LOW_QUALITY with LOW risk', () => {
  const r = run({ samples: trail(4, { jitterM: 50, acc: 1200 }), pointAcc: 1200 });
  assert.equal(r.p1.detectionStatus, 'LOW_QUALITY');
  assert.equal(r.p1.riskLevel, 'LOW');
});

test('normal: map pin chosen in the form is SIGNAL_UNAVAILABLE without deviation', () => {
  const r = run({ samples: [], source: 'map_pin' });
  assert.equal(r.p1.detectionStatus, 'SIGNAL_UNAVAILABLE');
  assert.deepEqual(r.codes, []);
});

// ---- Adversarial profiles ------------------------------------------------------------------------
test('attack: naive devtools override (identical coordinates) is SUSPICIOUS', () => {
  assert.equal(run({ samples: trail(6, { acc: 10, stepS: 1 }) }).p1.detectionStatus, 'SUSPICIOUS');
});

test('attack: same-session teleport Jakarta→Surabaya in 10 minutes is SUSPICIOUS and reviewed', () => {
  const r = run({ samples: trail(6, { lat: -7.2575, lon: 112.7521, jitterM: 3 }), history: [{ lat: -6.2006, lon: 106.8574, accuracyM: 8, receivedAt: new Date(NOW - 600_000).toISOString() }] });
  assert.equal(r.p1.detectionStatus, 'SUSPICIOUS');
  assert.notEqual(r.fusion.recommendedReviewerAction, 'ROUTINE');
});

test('attack: one 5 km jump in 3 s among steady readings is no longer diluted below the threshold', () => {
  const samples = [...trail(3, { jitterM: 2, ageS: 6 }), ...trail(3, { lat: -6.17, lon: 106.82, jitterM: 2 })].map((s, i) => ({ ...s, sequence: i + 1 }));
  const r = run({ samples });
  assert.equal(r.p1.detectionStatus, 'SUSPICIOUS');
  assert.ok(r.p1.reasons.find((x) => x.code === 'SAMPLE_MOVEMENT_IMPLAUSIBLE')!.points >= 10);
});

test('attack: scripted call without a pre-submit check and without the GPS trail is visible to reviewers', () => {
  const r = run({ samples: [], protocol: { bindingOutcome: 'NOT_PROVIDED', ledger: null } });
  assert.equal(r.p1.detectionStatus, 'SIGNAL_UNAVAILABLE', 'the location status stays neutral for missing data');
  assert.deepEqual(r.codes.sort(), ['GPS_TRAIL_MISSING_FOR_DEVICE_GPS', 'PRE_SUBMIT_CHECK_SKIPPED']);
  // Visible to the reviewer as context, but absent data never adds risk: a network failure during the
  // check, or a browser whose location watch delivers nothing, looks exactly the same.
  const protocolItems = r.fusion.evidence.filter((e) => e.layer === 'SUBMISSION_PROTOCOL');
  assert.equal(protocolItems.length, 2);
  assert.ok(protocolItems.every((e) => e.direction === 'NEUTRAL' && e.effectiveBps === 0));
  assert.equal(r.fusion.contributing.some((c) => c.group === 'SUBMISSION_PROTOCOL'), false);
  assert.equal(r.fusion.score, 0);
});

test('attack: tuning through repeated checks until NORMAL weighs more than repetition alone', () => {
  const tuned = run({ samples: trail(8, { jitterM: 3 }), protocol: { ledger: { attempts: 6, refused: 2, distinctInputs: 6, statuses: ['SUSPICIOUS', 'SUSPICIOUS', 'NORMAL'] } } });
  const retried = run({ samples: trail(8, { jitterM: 3 }), protocol: { ledger: { attempts: 4, refused: 0, distinctInputs: 4, statuses: ['LOW_QUALITY', 'LOW_QUALITY', 'LOW_QUALITY', 'LOW_QUALITY'] } } });
  assert.equal(tuned.protocol.indicators.find((i) => i.code === 'PRE_SUBMIT_CHECK_REPEATED')!.confidenceBps, 5000);
  assert.equal(retried.protocol.indicators.find((i) => i.code === 'PRE_SUBMIT_CHECK_REPEATED')!.confidenceBps, 3000);
  assert.ok(tuned.fusion.score > retried.fusion.score);
  assert.equal(tuned.p1.detectionStatus, 'NORMAL', 'the submission-path layer never changes the location status');
});

test('normal: one retry after moving outdoors is not noted as repetition', () => {
  const r = run({ samples: trail(8, { jitterM: 3 }), protocol: { ledger: { attempts: 2, refused: 0, distinctInputs: 2, statuses: ['LOW_QUALITY', 'NORMAL'] } } });
  assert.deepEqual(r.codes, []);
});

// ---- Known limits (documented, not hidden) --------------------------------------------------------
test('KNOWN LIMIT: a mock-location app with realistic jitter reads NORMAL in the browser path', () => {
  // Only an attested native signal (isMock + Play Integrity) or verified GNSS can separate this.
  assert.equal(run({ samples: trail(8, { jitterM: 2.5, acc: (i) => 7 + (i % 3) }) }).p1.detectionStatus, 'NORMAL');
});

test('KNOWN LIMIT: a cached fix on a still phone and a naive override give the same indicator', () => {
  const still = run({ samples: trail(5, { acc: 12, stepS: 2 }) });
  const override = run({ samples: trail(6, { acc: 10, stepS: 1 }) });
  assert.equal(still.p1.detectionStatus, override.p1.detectionStatus);
  assert.deepEqual(still.p1.reasons.map((r) => r.code), override.p1.reasons.map((r) => r.code));
});

test('every submission-path indicator carries neutral basis and limitation text', () => {
  const p = assessSubmissionProtocol({ platform: 'PWA', locationSource: 'device_gps', gpsSamplesStatus: 'IGNORED_INVALID', bindingOutcome: 'BOUND_INPUT_CHANGED', locationChangedM: 400, ledger: { attempts: 6, refused: 3, distinctInputs: 6, statuses: ['SUSPICIOUS', 'NORMAL'] } });
  assert.ok(p.indicators.length >= 3);
  for (const i of [...p.indicators, ...assessSubmissionProtocol({ platform: 'PWA', locationSource: 'device_gps', gpsSamplesStatus: 'NONE', bindingOutcome: 'ALREADY_USED', locationChangedM: null, ledger: null }).indicators]) {
    assert.ok(i.basis.length > 10 && i.limitation.length > 10, i.code);
    assert.deepEqual(bannedWordsIn(`${i.basis} ${i.limitation}`), [], i.code);
    assert.ok(Number.isInteger(i.confidenceBps) && i.confidenceBps > 0 && i.confidenceBps <= 10_000);
  }
});

// ---- Pre-submit check store limits ----------------------------------------------------------------
const input = (session: string | null, shift = 0): PreflightInput => ({ captureSessionId: session, lat: -6.2 + shift * 1e-6, lon: 106.8, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: at, samples: [] });

test('preflight store refuses checks over the per-session and per-actor limits and counts them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-ledger-'));
  try {
    const store = new FileLocationPreflightStore(path.join(dir, 'p.json'));
    const s = '11111111-1111-4111-8111-111111111111';
    for (let i = 0; i < MAX_PREFLIGHTS_PER_SESSION; i++) assert.deepEqual(await store.admit('actor-a', input(s, i)), { allowed: true });
    assert.deepEqual(await store.admit('actor-a', input(s, 99)), { allowed: false, reason: 'SESSION_LIMIT' });
    const ledger = await store.ledgerFor('actor-a', s);
    assert.deepEqual({ attempts: ledger!.attempts, refused: ledger!.refused, distinct: ledger!.distinctInputs }, { attempts: MAX_PREFLIGHTS_PER_SESSION, refused: 1, distinct: MAX_PREFLIGHTS_PER_SESSION });
    assert.equal(await store.ledgerFor('actor-b', s), null);

    // Rotating capture sessions does not escape the per-actor limit.
    let allowed = MAX_PREFLIGHTS_PER_SESSION;
    for (let i = 0; i < 40; i++) if ((await store.admit('actor-a', input(`22222222-2222-4222-8222-${String(i).padStart(12, '0')}`))).allowed) allowed++;
    assert.equal(allowed, MAX_PREFLIGHTS_PER_ACTOR);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preflight store keeps at most MAX_PENDING_RECORDS pending checks (oldest dropped first)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-ledger-'));
  try {
    const file = path.join(dir, 'p.json');
    let clock = NOW;
    const store = new FileLocationPreflightStore(file, () => clock);
    const stub = (n: number) => ({ assessmentId: `LIP1-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, assessmentVersion: 1, captureSessionId: null, detectionStatus: 'NORMAL' }) as never;
    // Seed directly above the cap (fast), then one save trims it.
    const records: Record<string, unknown> = {};
    for (let n = 0; n < MAX_PENDING_RECORDS + 5; n++) records[`LIP1-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`] = { kind: 'PENDING', actorRef: 'x', inputDigest: 'd', pointE6: [0, 0], assessment: stub(n), createdAt: NOW + n, expiresAt: NOW + 3_600_000 };
    fs.writeFileSync(file, JSON.stringify({ version: 1, records }));
    clock = NOW + 10_000;
    await store.save('actor-z', input(null), stub(999_999));
    const kept = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).records as Record<string, { kind: string }>).filter(([, r]) => r.kind === 'PENDING').map(([k]) => k);
    assert.equal(kept.length, MAX_PENDING_RECORDS);
    assert.ok(!kept.includes('LIP1-00000000-0000-4000-8000-000000000000'), 'the oldest pending check is dropped');
    assert.ok(kept.includes('LIP1-00000000-0000-4000-8000-000000999999'), 'the newest is kept');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Cross-session correlation by network address is deferred to a later release; its unit tests and
// design live in docs/backlog/NETWORK_CORRELATION.md and the backlog/p7-network-correlation branch.
