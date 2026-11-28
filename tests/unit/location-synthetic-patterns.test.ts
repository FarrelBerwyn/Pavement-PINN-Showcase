/** Synthetic-location pattern signals in the shadow location assessment. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLocationRisk, syntheticPatternReasons, type LocationSample } from '../../server/v5/locationRisk';

const NOW = Date.parse('2026-11-25T03:00:00.000Z');
const at = (sequence: number, t: number, over: Partial<LocationSample> = {}): LocationSample => ({
  lat: -6.2001234 + sequence * 0.0000031, lon: 106.8004321 - sequence * 0.0000027, accuracyM: 8 + (sequence % 3),
  capturedAt: new Date(t).toISOString(), speedMps: null, altitudeM: null, headingDeg: null, sequence, ...over
});
const codes = (samples: LocationSample[]) => syntheticPatternReasons(samples).map((r) => r.code);

test('ordinary noisy GPS raises no synthetic-pattern signal', () => {
  const samples = [1, 2, 3, 4, 5].map((i) => at(i, NOW - (6 - i) * 1000));
  assert.deepEqual(codes(samples), []);
  assert.equal(assessLocationRisk({ samples, receivedAt: new Date(NOW).toISOString() }).score, 0);
});

test('identical coordinate and accuracy over several seconds = no measurement noise', () => {
  const samples = [1, 2, 3, 4].map((i) => at(i, NOW - (5 - i) * 1500, { lat: -6.2001234, lon: 106.8004321, accuracyM: 5 }));
  assert.ok(codes(samples).includes('SAMPLE_JITTER_ABSENT'));
  // A cached fix repeated with the same timestamp is not counted (browsers do that).
  const cached = [1, 2, 3, 4].map((i) => at(i, NOW - 1000, { lat: -6.2001234, lon: 106.8004321, accuracyM: 5 }));
  assert.equal(codes(cached).includes('SAMPLE_JITTER_ABSENT'), false);
});

test('sub-metre accuracy, rounded coordinates and contradictory speed are each flagged with a limitation', () => {
  assert.ok(codes([at(1, NOW - 1000, { accuracyM: 0 })]).includes('ACCURACY_IMPLAUSIBLY_PRECISE'));
  const typed: [number, number][] = [[-6.2001, 106.8001], [-6.2002, 106.8002], [-6.2003, 106.8003]];
  const rounded = typed.map(([lat, lon], i) => at(i + 1, NOW - (4 - i) * 1000, { lat, lon }));
  assert.ok(codes(rounded).includes('COORDINATE_PRECISION_LOW'));
  const teleportAtZeroSpeed = [at(1, NOW - 2000, { speedMps: 0 }), at(2, NOW - 1000, { lat: -6.2101, lon: 106.8104, speedMps: 0 })];
  assert.ok(codes(teleportAtZeroSpeed).includes('SPEED_FIELD_INCONSISTENT'));
  for (const r of syntheticPatternReasons([at(1, NOW - 1000, { accuracyM: 0 }), ...teleportAtZeroSpeed.map((s, i) => ({ ...s, sequence: i + 2 }))])) {
    assert.ok(r.confidence <= 0.3 && r.limitation.length > 20);
  }
});

test('a reporter replaying an earlier exact fix is noted; a same-session resubmit is not', () => {
  const last = at(1, NOW - 1000, { lat: -6.212345, lon: 106.812345, accuracyM: 7 });
  const replay = assessLocationRisk({ samples: [last], receivedAt: new Date(NOW).toISOString(), history: [{ lat: -6.212345, lon: 106.812345, accuracyM: 7, receivedAt: new Date(NOW - 3 * 86_400_000).toISOString() }] });
  assert.ok(replay.reasons.some((r) => r.code === 'HISTORY_COORDINATE_REUSE'));
  const resubmit = assessLocationRisk({ samples: [last], receivedAt: new Date(NOW).toISOString(), history: [{ lat: -6.212345, lon: 106.812345, accuracyM: 7, receivedAt: new Date(NOW - 60_000).toISOString() }] });
  assert.equal(resubmit.reasons.some((r) => r.code === 'HISTORY_COORDINATE_REUSE'), false);
});

test('all signals together stay capped and shadow-only', () => {
  const samples = [1, 2, 3, 4].map((i) => at(i, NOW - (5 - i) * 1500, { lat: -6.2, lon: 106.8, accuracyM: 0, speedMps: 30 }));
  const r = assessLocationRisk({ samples, receivedAt: new Date(NOW).toISOString(), roadDistanceM: 900, exifDistanceM: 4000 });
  assert.equal(r.mode, 'SHADOW');
  assert.ok(r.score <= 35);
  assert.match(r.limitation, /never rejects/);
});
