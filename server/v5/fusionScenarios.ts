/**
 * Deterministic fusion scenario matrix (P5 calibration harness). Every scenario is SYNTHETIC: it
 * exercises the fusion rules (correlation groups, noisy-OR, missing evidence, provenance), it is not
 * a performance measurement. `scripts/location/fusion-scenarios.ts` prints the matrix;
 * tests/unit/location-fusion-scenarios.test.ts asserts it.
 */
import { assessLocationRisk, type LocationHistoryPoint, type LocationSample } from './locationRisk';
import { buildP1Assessment } from './locationIntegrityP1';
import { crossLayerIndicators, fuseLocationEvidence, type FusionAssessment, type FusionInput } from './locationRiskFusion';
import { analyzeGnss, parseGnssMeasurementSet, unavailableGnss, type GnssSatelliteMeasurement } from './gnssIntelligence';
import type { FingerprintAssessment, ProviderSignal } from './fingerprintVerification';
import type { NativeLocationAssessment } from './nativeIntegrity';
import type { PlayIntegrityVerdict } from './playIntegrity';

export const SCENARIO_NOW = Date.parse('2026-11-30T03:00:00.000Z');
const at = new Date(SCENARIO_NOW).toISOString();
let seq = 0;
const id = () => `LIP1-00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

function samples(points: [number, number, number][], accuracy = 8.3, exact = false): LocationSample[] {
  return points.map(([lat, lon, ageMs], i) => ({ lat, lon, accuracyM: exact ? accuracy : accuracy + i * 0.4, capturedAt: new Date(SCENARIO_NOW - ageMs).toISOString(), speedMps: null, altitudeM: null, headingDeg: null, sequence: i + 1 }));
}
const STEADY: [number, number, number][] = [0, 1, 2, 3].map((i) => [-6.2 + i * 0.0000031 + 0.00000017, 106.8 - i * 0.0000027, (4 - i) * 1500]);
const JUMP: [number, number, number][] = [[-6.07, 106.87, 4000], [-6.2, 106.8, 2000]];

function p1(opts: { points?: [number, number, number][]; road?: number | null; accuracy?: number; exifM?: number | null; native?: NativeLocationAssessment['status'] | null; nativeEnabled?: boolean; reported?: [number, number]; exact?: boolean; history?: LocationHistoryPoint[]; cross?: Parameters<typeof crossLayerIndicators>[0] }) {
  const s = samples(opts.points ?? STEADY, opts.accuracy, opts.exact);
  const risk = assessLocationRisk({ samples: s, receivedAt: at, history: opts.history, reportedPoint: opts.reported ?? (s.length ? [s.at(-1)!.lat, s.at(-1)!.lon] : [-6.2, 106.8]), roadDistanceM: opts.road === undefined ? 20 : opts.road, exifDistanceM: opts.exifM ?? null });
  return buildP1Assessment({ stage: 'SUBMISSION', assessmentId: id(), assessmentVersion: 1, previousAssessmentId: null, assessedAt: at, captureSessionId: '11111111-1111-4111-8111-111111111111', locationSource: 'device_gps', accuracyM: opts.accuracy ?? 9, capturedAt: new Date(SCENARIO_NOW - 1000).toISOString(), gpsSamplesStatus: s.length ? 'AVAILABLE' : 'UNAVAILABLE', sampleCount: s.length, historyCount: opts.history?.length ?? 0, roadDistanceM: opts.road === undefined ? 20 : opts.road, exif: opts.exifM === undefined || opts.exifM === null ? 'NOT_PRESENT' : 'COMPARED', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: opts.native ?? null, nativeEnabled: opts.nativeEnabled ?? false, crossLayer: opts.cross ? crossLayerIndicators(opts.cross) : [] });
}

const sig = (status: ProviderSignal['status'], confidence: number | null = null): ProviderSignal => ({ observedValue: status === 'SUSPICIOUS' ? true : status === 'NOT_DETECTED' ? false : null, status, confidence, evidenceSource: 'Fingerprint Server API v4', observedAt: at, reason: `signal ${status}`, limitation: 'Vendor signal, not GNSS.' });
function fingerprint(status: FingerprintAssessment['status'], vpn: ProviderSignal['status'] = 'NOT_DETECTED', tamper: ProviderSignal['status'] = 'NOT_DETECTED'): FingerprintAssessment {
  const verified = status === 'VERIFIED';
  const fill = (s: ProviderSignal['status']) => verified ? sig(s, s === 'SUSPICIOUS' ? 0.9 : null) : sig(status === 'TIMEOUT' || status === 'FAILED' || status === 'INVALID' ? 'VERIFICATION_FAILED' : 'UNAVAILABLE');
  return { provider: 'FINGERPRINT', status, verified, eventReference: verified ? 'ref-0123456789ab' : null, observedAt: verified ? at : null, signals: { bot: fill('NOT_DETECTED'), vpn: fill(vpn), proxy: fill('NOT_DETECTED'), browserTampering: fill(tamper), deviceConsistency: fill('NOT_DETECTED'), geoSpoofing: sig('UNSUPPORTED') }, limitation: 'Vendor signals are contextual.' };
}
const native = (status: NativeLocationAssessment['status'], confidence: number | null): NativeLocationAssessment => ({ status, source: 'ANDROID_NATIVE', confidence, reason: `native ${status}`, limitation: 'isMock() is a platform marker.', assessedAt: at });
const verdict = (status: PlayIntegrityVerdict['status']): PlayIntegrityVerdict => ({ status, appIntegrity: status === 'VERIFIED' ? 'PLAY_RECOGNIZED' : 'UNKNOWN', deviceIntegrity: status === 'VERIFIED' ? ['MEETS_DEVICE_INTEGRITY'] : [], requestBound: status === 'VERIFIED', packageMatches: status === 'VERIFIED', tokenIssuedAt: status === 'UNAVAILABLE' ? null : SCENARIO_NOW, reason: `play integrity ${status}` });
const sat = (svid: number, cn0: number, doppler: number): GnssSatelliteMeasurement => ({ svid, constellation: svid % 2 ? 'GPS' : 'GALILEO', cn0DbHz: cn0, carrierFrequencyHz: 1.57542e9, pseudorangeRateMps: doppler, agcDb: 2, usedInFix: true });
const spoofSet = { schemaVersion: 'gnss-measurements/1', platform: 'ANDROID_NATIVE', androidApiLevel: 33, rawMeasurementsSupported: true, epochs: [{ timeMs: SCENARIO_NOW, satellites: [1, 2, 3, 4, 5, 6, 7].map((i) => sat(i, 46, 120 + i * 0.2)) }] };
/** Open-sky measurements: spread C/N0 and independent Doppler, as a real receiver reports them. */
const openSkySet = { ...spoofSet, epochs: [0, 1].map((k) => ({ timeMs: SCENARIO_NOW - (1 - k) * 1000, satellites: [[1, 45], [2, 41], [3, 37], [4, 33], [5, 47], [6, 39], [7, 30], [8, 43]].map(([svid, cn0]) => ({ ...sat(svid, cn0 + k * 0.4, -400 + svid * 97), agcDb: 2 })) })) };
const gnssNormalVerified = () => analyzeGnss(parseGnssMeasurementSet(openSkySet, 'ANDROID_NATIVE_VERIFIED'));
const gnssAs = (provenance: 'ANDROID_NATIVE_VERIFIED' | 'ANDROID_NATIVE_UNVERIFIED' | 'SYNTHETIC_FIXTURE') => analyzeGnss(parseGnssMeasurementSet(spoofSet, provenance));
const PWA_GNSS = unavailableGnss('UNSUPPORTED', 'A browser PWA cannot read raw GNSS measurements.');

export interface FusionScenario {
  name: string;
  /** What the rules must produce; asserted by the test, shown by the script. */
  expect: { riskLevel?: FusionAssessment['riskLevel']; scoreMax?: number; scoreMin?: number; contributingGroups?: string[]; noContribution?: string[]; recommended?: FusionAssessment['recommendedReviewerAction']; status?: FusionAssessment['assessmentStatus'] };
  /** Synthetic ground-truth label, only for exercising the calibration harness. */
  label: 'MANIPULATED' | 'GENUINE';
  input: FusionInput;
}

function scenario(name: string, label: FusionScenario['label'], expect: FusionScenario['expect'], input: Partial<FusionInput> & { p1: FusionInput['p1'] }): FusionScenario {
  return { name, label, expect, input: { platform: 'PWA', fingerprint: fingerprint('NOT_CONFIGURED'), native: null, playIntegrity: null, gnss: PWA_GNSS, assessedAt: at, ...input } };
}

export function fusionScenarios(): FusionScenario[] {
  seq = 0;
  const jumpP1 = p1({ points: JUMP });
  return [
    scenario('normal PWA report', 'GENUINE', { riskLevel: 'LOW', scoreMax: 0 }, { p1: p1({}) }),
    scenario('one weak indicator (road 171 m, partial registry)', 'GENUINE', { riskLevel: 'LOW', scoreMin: 3, scoreMax: 3, contributingGroups: ['ROAD_REGISTRY'] }, { p1: p1({ road: 171 }) }),
    scenario('correlated browser-GPS indicators (jump + pin mismatch) count once', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED'] }, { p1: p1({ points: JUMP, reported: [-6.21, 106.81] }) }),
    scenario('independent sources: GPS jump + EXIF mismatch + verified VPN', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED', 'PHOTO_EXIF', 'PROVIDER_NETWORK'] }, { p1: p1({ points: JUMP, exifM: 3000 }), fingerprint: fingerprint('VERIFIED', 'SUSPICIOUS') }),
    scenario('missing evidence (no Fingerprint at all) adds nothing', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED'] }, { p1: jumpP1, fingerprint: null }),
    scenario('provider unavailable (Fingerprint TIMEOUT) adds nothing', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED'] }, { p1: jumpP1, fingerprint: fingerprint('TIMEOUT') }),
    scenario('poor GPS accuracy is quality, not risk', 'GENUINE', { scoreMax: 0, riskLevel: 'LOW' }, { p1: p1({ accuracy: 180 }) }),
    scenario('native claim unverified (no valid token) adds nothing', 'GENUINE', { scoreMax: 0, noContribution: ['NATIVE_MOCK'] }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'NATIVE_SIGNAL_UNVERIFIED', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('UNAVAILABLE'), gnss: analyzeGnss(null) } }), native: native('NATIVE_SIGNAL_UNVERIFIED', 0), playIntegrity: verdict('UNAVAILABLE'), gnss: analyzeGnss(null) }),
    scenario('verified native isMock=true', 'MANIPULATED', { contributingGroups: ['NATIVE_MOCK'], recommended: 'PRIORITY_REVIEW' }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'MOCK_INDICATED', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('VERIFIED'), gnss: analyzeGnss(null) } }), native: native('MOCK_INDICATED', 0.7), playIntegrity: verdict('VERIFIED'), gnss: analyzeGnss(null) }),
    scenario('replayed Play Integrity token', 'MANIPULATED', { contributingGroups: ['APP_INTEGRITY'], noContribution: ['NATIVE_MOCK'], status: 'SUSPICIOUS' }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'NATIVE_SIGNAL_UNVERIFIED', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('REPLAYED'), gnss: analyzeGnss(null) } }), native: native('NATIVE_SIGNAL_UNVERIFIED', 0), playIntegrity: verdict('REPLAYED'), gnss: analyzeGnss(null) }),
    scenario('GNSS synthetic fixture is excluded', 'GENUINE', { scoreMax: 0, noContribution: ['GNSS_SIGNAL'] }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('VERIFIED'), gnss: gnssAs('SYNTHETIC_FIXTURE') } }), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: gnssAs('SYNTHETIC_FIXTURE') }),
    scenario('GNSS device evidence (verified) with spoofing indicators', 'MANIPULATED', { contributingGroups: ['GNSS_SIGNAL'], status: 'SUSPICIOUS' }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('VERIFIED'), gnss: gnssAs('ANDROID_NATIVE_VERIFIED') } }), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: gnssAs('ANDROID_NATIVE_VERIFIED') }),
    scenario('GNSS tampered (digest not bound) is not trusted', 'GENUINE', { scoreMax: 0, noContribution: ['GNSS_SIGNAL'] }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('VERIFIED'), gnss: gnssAs('ANDROID_NATIVE_UNVERIFIED') } }), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: gnssAs('ANDROID_NATIVE_UNVERIFIED') }),
    // Layer combinations (P1 = browser location checks, P2 = Fingerprint, P3 = native + Play Integrity, P4 = GNSS).
    scenario('combo P1 only: clean location', 'GENUINE', { riskLevel: 'LOW', scoreMax: 0 }, { p1: p1({}) }),
    scenario('combo P1 + P2: clean location, verified provider with nothing detected', 'GENUINE', { riskLevel: 'LOW', scoreMax: 0 }, { p1: p1({}), fingerprint: fingerprint('VERIFIED') }),
    scenario('combo P1 + P3: clean location, verified native without mock flag', 'GENUINE', { riskLevel: 'LOW', scoreMax: 0, status: 'NORMAL' }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true }), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: analyzeGnss(null) }),
    scenario('combo P1 + P4: GPS jump, verified open-sky GNSS', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED'] }, { platform: 'ANDROID_NATIVE', p1: p1({ points: JUMP, native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('VERIFIED'), gnss: gnssNormalVerified() } }), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: gnssNormalVerified() }),
    scenario('combo P1 + P2 + P3: GPS jump, verified VPN, verified native mock flag', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED', 'PROVIDER_NETWORK', 'NATIVE_MOCK'], status: 'MOCK_DETECTED', recommended: 'PRIORITY_REVIEW' }, { platform: 'ANDROID_NATIVE', p1: p1({ points: JUMP, native: 'MOCK_INDICATED', nativeEnabled: true }), fingerprint: fingerprint('VERIFIED', 'SUSPICIOUS'), native: native('MOCK_INDICATED', 0.7), playIntegrity: verdict('VERIFIED'), gnss: analyzeGnss(null) }),
    scenario('combo P1 + P2 + P3 + P4: every layer clean and collected', 'GENUINE', { riskLevel: 'LOW', scoreMax: 0, status: 'NORMAL' }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true }), fingerprint: fingerprint('VERIFIED'), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: gnssNormalVerified() }),
    scenario('combo P1 + P2 + P3 + P4: GPS jump, VPN, verified GNSS spoofing pattern', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED', 'PROVIDER_NETWORK', 'GNSS_SIGNAL'], status: 'SUSPICIOUS' }, { platform: 'ANDROID_NATIVE', p1: p1({ points: JUMP, native: 'VERIFIED_NATIVE_SIGNAL', nativeEnabled: true, cross: { fingerprint: null, playIntegrity: verdict('VERIFIED'), gnss: gnssAs('ANDROID_NATIVE_VERIFIED') } }), fingerprint: fingerprint('VERIFIED', 'SUSPICIOUS'), native: native('VERIFIED_NATIVE_SIGNAL', 0.65), playIntegrity: verdict('VERIFIED'), gnss: gnssAs('ANDROID_NATIVE_VERIFIED') }),
    scenario('invalid evidence: native claim unverified, GNSS unbound, provider INVALID', 'GENUINE', { scoreMax: 0 }, { platform: 'ANDROID_NATIVE', p1: p1({ native: 'NATIVE_SIGNAL_UNVERIFIED', nativeEnabled: true }), fingerprint: fingerprint('INVALID'), native: native('NATIVE_SIGNAL_UNVERIFIED', 0), playIntegrity: verdict('UNAVAILABLE'), gnss: gnssAs('ANDROID_NATIVE_UNVERIFIED') }),
    // Field-pattern scenarios (synthetic labels, for the harness only).
    scenario('naive mock GPS: identical fixes, no measurement noise, 4-decimal coordinates', 'MANIPULATED', { contributingGroups: ['BROWSER_GPS_FEED'], status: 'SUSPICIOUS' }, { p1: p1({ points: [0, 1, 2, 3].map((i) => [-6.2005, 106.8574, (4 - i) * 1500] as [number, number, number]), accuracy: 5, exact: true }) }),
    scenario('repeated cached GPS: the exact fix of a report two days earlier', 'MANIPULATED', { contributingGroups: ['REPORTER_HISTORY'] }, { p1: p1({ points: [[-6.2000017, 106.8000013, 1500]], accuracy: 6, exact: true, history: [{ lat: -6.2000017, lon: 106.8000013, accuracyM: 6, receivedAt: new Date(SCENARIO_NOW - 2 * 86_400_000).toISOString() }] }) }),
    scenario('missing EXIF on a genuine report', 'GENUINE', { riskLevel: 'LOW', scoreMax: 0, status: 'NORMAL' }, { p1: p1({ exifM: null }) }),
    scenario('missing GPS trail (watch delivered nothing) on a genuine report', 'GENUINE', { scoreMax: 0, status: 'SIGNAL_UNAVAILABLE' }, { p1: p1({ points: [] }) }),
  ];
}

export function runFusionScenarios() {
  return fusionScenarios().map((s) => ({ scenario: s, result: fuseLocationEvidence(s.input) }));
}
