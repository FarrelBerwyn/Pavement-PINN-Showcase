/**
 * Multi-layer location risk fusion (P5). Reviewer intelligence only: shadow mode, never a
 * rejection, never a severity, CV or case-state change. The citizen-facing status stays the P1
 * `detectionStatus`; fusion adds risk level, score, confidence and evidence coverage for review.
 *
 * Rules:
 *  - every evidence item carries source, source class, time, availability, reliability,
 *    confidence, reason code, provenance and limitation;
 *  - items from one source share a correlation group and only the strongest counts, so one
 *    browser GPS feed cannot be counted as several independent proofs;
 *  - groups combine with a noisy-OR; unavailable, unsupported or failed evidence adds nothing;
 *  - quality limitations (poor accuracy, poor reception) lower confidence, they do not add risk;
 *  - weights and thresholds are PROVISIONAL and UNCALIBRATED (no labelled dataset yet).
 */
import { createHash } from 'node:crypto';
import type { P1Assessment } from '../../src/domain/v5/locationIntegrityP1';
import type { FingerprintAssessment } from './fingerprintVerification';
import type { NativeLocationAssessment } from './nativeIntegrity';
import type { PlayIntegrityVerdict } from './playIntegrity';
import type { GnssAssessment } from './gnssIntelligence';
import type { SubmissionProtocolAssessment } from './locationProtocol';
import type { FusionAssessment, FusionEvidence, FusionLayer, FusionSourceClass } from '../../src/domain/v5/locationFusion';

export type { FusionAssessment, FusionEvidence } from '../../src/domain/v5/locationFusion';

/** Submission-path indicators that describe missing data only: reviewer context, never risk. */
export const PROTOCOL_ABSENCE_CODES: ReadonlySet<string> = new Set(['PRE_SUBMIT_CHECK_SKIPPED', 'GPS_TRAIL_MISSING_FOR_DEVICE_GPS', 'GPS_TRAIL_REJECTED_BY_SCHEMA']);

export const FUSION_MODEL = Object.freeze({
  version: 'location-fusion/1-provisional',
  status: 'PROVISIONAL_UNCALIBRATED' as const,
  mediumAt: 15,
  highAt: 35,
  /** Reliability by origin and verification level (bps). Provisional. */
  reliability: {
    BROWSER_CLIENT_CLAIM: 3000,
    PHOTO_METADATA: 4000,
    SERVER_DERIVED: 5500,
    PROVIDER_VERIFIED: 7000,
    NATIVE_MEASUREMENT: 5000,
    NATIVE_VERIFIED: 8000
  } satisfies Record<FusionSourceClass, number>
});

const P1_GROUP: Record<string, { group: string; sourceClass: FusionSourceClass; source: string }> = {
  SAMPLE_MOVEMENT_IMPLAUSIBLE: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  SAMPLE_JITTER_ABSENT: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  ACCURACY_IMPLAUSIBLY_PRECISE: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  COORDINATE_PRECISION_LOW: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  SPEED_FIELD_INCONSISTENT: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  FINAL_SAMPLE_LOCATION_MISMATCH: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  GPS_QUALITY_LIMITED: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  GPS_SAMPLE_STALE: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API samples' },
  GPS_ACCURACY_LOW: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API point' },
  LOCATION_TIME_SUSPICIOUS: { group: 'BROWSER_GPS_FEED', sourceClass: 'BROWSER_CLIENT_CLAIM', source: 'Browser Geolocation API point' },
  HISTORY_TRAVEL_IMPLAUSIBLE: { group: 'REPORTER_HISTORY', sourceClass: 'SERVER_DERIVED', source: 'Server receipt times of the pseudonymous reporter' },
  HISTORY_COORDINATE_REUSE: { group: 'REPORTER_HISTORY', sourceClass: 'SERVER_DERIVED', source: 'Server records of the pseudonymous reporter' },
  ROAD_PROXIMITY_LOW: { group: 'ROAD_REGISTRY', sourceClass: 'SERVER_DERIVED', source: 'Local road registry snapshot' },
  PHOTO_EXIF_LOCATION_MISMATCH: { group: 'PHOTO_EXIF', sourceClass: 'PHOTO_METADATA', source: 'Uploaded photo EXIF GPS' }
};

const FP_RELEVANCE: Record<string, { bps: number; group: string }> = {
  geoSpoofing: { bps: 10_000, group: 'PROVIDER_LOCATION_SPOOFING' },
  browserTampering: { bps: 5000, group: 'PROVIDER_BROWSER_INTEGRITY' },
  bot: { bps: 5000, group: 'PROVIDER_BROWSER_INTEGRITY' },
  vpn: { bps: 2500, group: 'PROVIDER_NETWORK' },
  proxy: { bps: 2500, group: 'PROVIDER_NETWORK' },
  deviceConsistency: { bps: 0, group: 'PROVIDER_DEVICE_CONTEXT' }
};

/**
 * Verified non-browser indicators that must be reflected in the single P1 status. Same sources and
 * conditions as the fusion items for these layers, so status and fusion cannot disagree.
 */
export function crossLayerIndicators(input: { fingerprint: FingerprintAssessment | null; playIntegrity: PlayIntegrityVerdict | null; gnss: GnssAssessment }): { code: string; basis: string; limitation: string; confidenceBps: number }[] {
  const out: { code: string; basis: string; limitation: string; confidenceBps: number }[] = [];
  if (input.playIntegrity?.status === 'REPLAYED') out.push({ code: 'PLAY_INTEGRITY_REPLAYED', basis: 'The integrity token of this native claim was already presented before.', limitation: 'A client retry bug can resend a token; this is a prompt for review, not a finding.', confidenceBps: 6000 });
  else if (input.playIntegrity?.status === 'FAILED') out.push({ code: 'PLAY_INTEGRITY_FAILED', basis: input.playIntegrity.reason, limitation: 'Custom ROMs and unlocked bootloaders fail device integrity without any location manipulation.', confidenceBps: 3000 });
  if (!input.gnss.synthetic && input.gnss.provenance === 'ANDROID_NATIVE_VERIFIED') {
    const spoof = input.gnss.indicators.filter((i) => i.hypothesis === 'SPOOFING_INDICATED');
    if (spoof.length) out.push({ code: 'GNSS_SPOOFING_INDICATED', basis: spoof.map((i) => i.basis).join(' '), limitation: spoof[0].limitation, confidenceBps: Math.max(...spoof.map((i) => i.confidenceBps)) });
  }
  const geo = input.fingerprint?.verified ? input.fingerprint.signals.geoSpoofing : null;
  if (geo?.status === 'SUSPICIOUS') out.push({ code: 'PROVIDER_LOCATION_SPOOFING', basis: geo.reason, limitation: geo.limitation, confidenceBps: geo.confidence === null ? 5000 : Math.round(geo.confidence * 10_000) });
  return out;
}

export interface FusionInput {
  platform: 'PWA' | 'ANDROID_NATIVE';
  p1: P1Assessment;
  fingerprint: FingerprintAssessment | null;
  native: NativeLocationAssessment | null;
  playIntegrity: PlayIntegrityVerdict | null;
  gnss: GnssAssessment;
  /** Submission-path deviations (locationProtocol.ts); absent in callers that only fuse location layers. */
  protocol?: SubmissionProtocolAssessment | null;
  assessedAt: string;
}

const ev = (e: Omit<FusionEvidence, 'reliabilityBps' | 'effectiveBps'> & { reliabilityBps?: number; relevanceBps?: number }): FusionEvidence => {
  const reliabilityBps = e.reliabilityBps ?? FUSION_MODEL.reliability[e.sourceClass];
  const relevance = e.relevanceBps ?? 10_000;
  const counts = e.availability === 'AVAILABLE' && e.direction === 'RISK';
  const effectiveBps = counts ? Math.round((e.strengthBps / 10_000) * (e.confidenceBps / 10_000) * (reliabilityBps / 10_000) * (relevance / 10_000) * 10_000) : 0;
  const { relevanceBps: _r, ...rest } = e;
  return { ...rest, reliabilityBps, effectiveBps };
};

export function fuseLocationEvidence(input: FusionInput): FusionAssessment {
  const evidence: FusionEvidence[] = [];
  const at = input.p1.assessedAt;

  // P1: one item per raised reason; UNAVAILABLE reasons become explicit gaps, never risk.
  for (const r of input.p1.reasons) {
    // Cross-layer reasons mirror Play Integrity / GNSS / provider items that appear below in their own
    // layer; counting them here too would double count one source.
    if (r.source === 'CROSS_LAYER') continue;
    const map = P1_GROUP[r.code];
    if (r.category === 'UNAVAILABLE') {
      evidence.push(ev({ id: `P1:${r.code}`, layer: 'P1_LOCATION', type: r.code, reasonCode: r.code, group: 'P1_GAPS', source: 'P1 location engine', sourceClass: 'SERVER_DERIVED', provenance: `${input.p1.engineVersion} ${input.p1.assessmentId}`, observedAt: at, availability: 'UNAVAILABLE', direction: 'NEUTRAL', strengthBps: 0, confidenceBps: 0, basis: r.basis, limitation: r.limitation }));
      continue;
    }
    evidence.push(ev({
      id: `P1:${r.code}`, layer: 'P1_LOCATION', type: r.code, reasonCode: r.code, group: map?.group ?? 'BROWSER_GPS_FEED',
      source: map?.source ?? 'P1 location engine', sourceClass: map?.sourceClass ?? 'BROWSER_CLIENT_CLAIM', provenance: `${input.p1.engineVersion} ${input.p1.assessmentId}`, observedAt: at,
      availability: 'AVAILABLE', direction: r.category === 'QUALITY' ? 'QUALITY_LIMITATION' : 'RISK',
      strengthBps: r.signalBps, confidenceBps: r.confidenceBps, basis: r.basis, limitation: r.limitation
    }));
  }
  if (input.p1.evidence.gpsSamples.count > 0 && !input.p1.reasons.some((r) => r.category !== 'UNAVAILABLE')) {
    evidence.push(ev({ id: 'P1:NO_INDICATOR', layer: 'P1_LOCATION', type: 'LOCATION_CHECKS_NO_INDICATOR', reasonCode: 'LOCATION_CHECKS_NO_INDICATOR', group: 'BROWSER_GPS_FEED', source: 'Browser Geolocation API samples', sourceClass: 'BROWSER_CLIENT_CLAIM', provenance: `${input.p1.engineVersion} ${input.p1.assessmentId}`, observedAt: at, availability: 'AVAILABLE', direction: 'NEUTRAL', strengthBps: 0, confidenceBps: 0, basis: `${input.p1.evidence.gpsSamples.count} GPS sample(s) passed every P1 check.`, limitation: 'Browser coordinates are client claims; passing checks does not prove location.' }));
  }

  // P2: Fingerprint, verified server-side only. Client-sent signal values never enter here.
  const fp = input.fingerprint;
  for (const [name, rel] of Object.entries(FP_RELEVANCE)) {
    const s = fp?.signals[name as keyof FingerprintAssessment['signals']];
    const availability = !fp || !s ? 'NOT_COLLECTED' : s.status === 'SUSPICIOUS' || s.status === 'NOT_DETECTED' ? 'AVAILABLE' : s.status === 'UNSUPPORTED' ? 'UNSUPPORTED' : s.status === 'VERIFICATION_FAILED' ? 'VERIFICATION_FAILED' : 'UNAVAILABLE';
    evidence.push(ev({
      id: `FP:${name}`, layer: 'FINGERPRINT', type: name, reasonCode: `FINGERPRINT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}_${s?.status ?? 'NOT_COLLECTED'}`, group: rel.group,
      source: s?.evidenceSource ?? 'Fingerprint Server API v4', sourceClass: 'PROVIDER_VERIFIED', // Fusion goes to the append-only audit log: no provider event reference (not even a prefix),
      // so deleting a case's provider references (caseDeletion) leaves nothing linkable behind.
      provenance: `provider status ${fp?.status ?? 'NOT_COLLECTED'}${fp?.verified ? ', event verified server-side' : ''}`,
      observedAt: s?.observedAt ?? null, availability, direction: s?.status === 'SUSPICIOUS' && rel.bps > 0 ? 'RISK' : 'NEUTRAL',
      strengthBps: s?.status === 'SUSPICIOUS' ? 10_000 : 0, confidenceBps: s?.confidence === null || s?.confidence === undefined ? 0 : Math.round(s.confidence * 10_000), relevanceBps: rel.bps,
      basis: s?.reason ?? 'Fingerprint was not part of this submission.', limitation: s?.limitation ?? 'Vendor signals describe the browser and network, not GNSS.'
    }));
  }

  // P3: native mock indicator and Play Integrity. A PWA cannot provide them: UNSUPPORTED, not "clean".
  const pwa = input.platform === 'PWA';
  const n = input.native;
  evidence.push(ev({
    id: 'NATIVE:isMock', layer: 'ANDROID_NATIVE', type: 'ANDROID_IS_MOCK', reasonCode: n ? `ANDROID_${n.status}` : pwa ? 'ANDROID_NATIVE_UNSUPPORTED_ON_PWA' : 'ANDROID_NATIVE_NOT_COLLECTED', group: 'NATIVE_MOCK',
    source: 'Android Location.isMock() via native app', sourceClass: 'NATIVE_VERIFIED', provenance: n ? `native claim assessed ${n.assessedAt}` : 'none',
    observedAt: n?.assessedAt ?? null, availability: !n ? (pwa ? 'UNSUPPORTED' : 'NOT_COLLECTED') : n.status === 'MOCK_INDICATED' || n.status === 'VERIFIED_NATIVE_SIGNAL' ? 'AVAILABLE' : n.status === 'NATIVE_SIGNAL_UNVERIFIED' ? 'VERIFICATION_FAILED' : 'UNAVAILABLE',
    direction: n?.status === 'MOCK_INDICATED' ? 'RISK' : 'NEUTRAL', strengthBps: n?.status === 'MOCK_INDICATED' ? 10_000 : 0, confidenceBps: n?.confidence === null || !n ? 0 : Math.round(n.confidence * 10_000),
    basis: n?.reason ?? (pwa ? 'The report came from the browser PWA, which has no access to Location.isMock().' : 'No native claim was received.'), limitation: n?.limitation ?? 'isMock() is a platform marker, not proof of physical location.'
  }));
  const pi = input.playIntegrity;
  evidence.push(ev({
    id: 'PLAY_INTEGRITY', layer: 'PLAY_INTEGRITY', type: 'PLAY_INTEGRITY_VERDICT', reasonCode: pi ? `PLAY_INTEGRITY_${pi.status}` : pwa ? 'PLAY_INTEGRITY_UNSUPPORTED_ON_PWA' : 'PLAY_INTEGRITY_NOT_COLLECTED', group: 'APP_INTEGRITY',
    source: 'Google Play Integrity decodeIntegrityToken (server-side)', sourceClass: 'NATIVE_VERIFIED', provenance: pi ? `app ${pi.appIntegrity}; device ${pi.deviceIntegrity.join('+') || 'none'}; request ${pi.requestBound ? 'bound' : 'unbound'}` : 'none',
    observedAt: pi?.tokenIssuedAt ? new Date(pi.tokenIssuedAt).toISOString() : null,
    availability: !pi ? (pwa ? 'UNSUPPORTED' : 'NOT_COLLECTED') : pi.status === 'VERIFIED' || pi.status === 'FAILED' || pi.status === 'REPLAYED' ? 'AVAILABLE' : pi.status === 'STALE' ? 'VERIFICATION_FAILED' : 'UNAVAILABLE',
    direction: pi && (pi.status === 'REPLAYED' || pi.status === 'FAILED') ? 'RISK' : 'NEUTRAL',
    strengthBps: pi?.status === 'REPLAYED' ? 10_000 : pi?.status === 'FAILED' ? 6000 : 0, confidenceBps: pi?.status === 'REPLAYED' ? 6000 : pi?.status === 'FAILED' ? 3000 : 0,
    basis: pi?.reason ?? 'No integrity token was verified.', limitation: 'Play Integrity attests app, device and request; it never proves GPS coordinates. A failed device verdict also occurs on legitimate custom ROMs.'
  }));

  // P4: GNSS. Synthetic fixtures are excluded from evidence entirely.
  const g = input.gnss;
  if (g.synthetic) {
    evidence.push(ev({ id: 'GNSS', layer: 'GNSS', type: 'GNSS_MEASUREMENTS', reasonCode: 'GNSS_SYNTHETIC_EXCLUDED', group: 'GNSS_SIGNAL', source: 'Synthetic fixture', sourceClass: 'NATIVE_MEASUREMENT', provenance: 'SYNTHETIC_FIXTURE', observedAt: null, availability: 'UNAVAILABLE', direction: 'NEUTRAL', strengthBps: 0, confidenceBps: 0, basis: 'Synthetic GNSS data is never device evidence.', limitation: 'Excluded from fusion.' }));
  } else if (g.indicators.length === 0) {
    evidence.push(ev({ id: 'GNSS', layer: 'GNSS', type: 'GNSS_MEASUREMENTS', reasonCode: `GNSS_${g.hypothesis}`, group: 'GNSS_SIGNAL', source: 'Android GnssMeasurement API', sourceClass: 'NATIVE_MEASUREMENT', provenance: g.provenance, observedAt: null, availability: g.availability === 'AVAILABLE' || g.availability === 'PARTIAL' ? (g.hypothesis === 'INSUFFICIENT_DATA' ? 'UNAVAILABLE' : 'AVAILABLE') : g.availability, direction: 'NEUTRAL', strengthBps: 0, confidenceBps: 0, basis: g.availability === 'UNSUPPORTED' ? 'Raw GNSS measurements are not available on this platform.' : `GNSS hypothesis ${g.hypothesis}.`, limitation: g.limitations[0] }));
  }
  for (const i of g.synthetic ? [] : g.indicators) {
    evidence.push(ev({
      id: `GNSS:${i.code}`, layer: 'GNSS', type: i.code, reasonCode: i.code, group: 'GNSS_SIGNAL', source: 'Android GnssMeasurement API', sourceClass: 'NATIVE_MEASUREMENT', provenance: g.provenance, observedAt: null,
      availability: g.provenance === 'ANDROID_NATIVE_VERIFIED' ? 'AVAILABLE' : 'VERIFICATION_FAILED',
      // Jamming, multipath and poor reception are conditions of the environment, not manipulation by the reporter.
      direction: i.hypothesis === 'SPOOFING_INDICATED' ? 'RISK' : 'QUALITY_LIMITATION', strengthBps: 10_000, confidenceBps: i.confidenceBps, basis: i.basis, limitation: i.limitation
    }));
  }

  // Submission path: every deviation comes from the same client, so they share one group.
  // Indicators that only describe ABSENT data (no check reached the server, no GPS trail, a trail
  // outside the time window) are shown to the reviewer as context but add no risk: a network failure
  // during the check or a browser whose location watch delivers nothing produces the same pattern.
  for (const i of input.protocol?.indicators ?? []) {
    evidence.push(ev({
      id: `PROTOCOL:${i.code}`, layer: 'SUBMISSION_PROTOCOL', type: i.code, reasonCode: i.code, group: 'SUBMISSION_PROTOCOL',
      source: 'Server records of the submission path (pre-submit checks, confirmation binding, GPS trail)', sourceClass: 'SERVER_DERIVED',
      provenance: input.protocol!.schemaVersion, observedAt: input.assessedAt, availability: 'AVAILABLE',
      direction: PROTOCOL_ABSENCE_CODES.has(i.code) ? 'NEUTRAL' : 'RISK',
      strengthBps: 10_000, confidenceBps: i.confidenceBps, basis: i.basis, limitation: i.limitation
    }));
  }

  // Strongest item per correlation group, then noisy-OR across independent groups.
  const groups = new Map<string, FusionEvidence>();
  for (const e of evidence) if (e.effectiveBps > 0 && (!groups.has(e.group) || groups.get(e.group)!.effectiveBps < e.effectiveBps)) groups.set(e.group, e);
  const contributing = [...groups.values()].sort((a, b) => b.effectiveBps - a.effectiveBps);
  const riskProbability = 1 - contributing.reduce((acc, e) => acc * (1 - e.effectiveBps / 10_000), 1);
  const score = Math.round(riskProbability * 100);

  const applicable: FusionLayer[] = pwa ? ['P1_LOCATION', 'FINGERPRINT'] : ['P1_LOCATION', 'FINGERPRINT', 'ANDROID_NATIVE', 'PLAY_INTEGRITY', 'GNSS'];
  const collected = applicable.filter((layer) => evidence.some((e) => e.layer === layer && e.availability === 'AVAILABLE'));
  const coverageBps = Math.round((collected.length / applicable.length) * 10_000);
  const availableItems = evidence.filter((e) => e.availability === 'AVAILABLE');
  const meanReliability = availableItems.length ? availableItems.reduce((s, e) => s + e.reliabilityBps, 0) / availableItems.length : 0;
  const qualityLimited = evidence.some((e) => e.availability === 'AVAILABLE' && e.direction === 'QUALITY_LIMITATION');
  const confidenceBps = Math.round((coverageBps / 10_000) * meanReliability * (qualityLimited ? 0.7 : 1));
  // Submission-path items are not location evidence (no coverage), but they can still make the risk known.
  const riskLevel = collected.length === 0 && contributing.length === 0 ? 'UNKNOWN' : score >= FUSION_MODEL.highAt ? 'HIGH' : score >= FUSION_MODEL.mediumAt ? 'MEDIUM' : 'LOW';
  const missing = evidence.filter((e) => e.availability !== 'AVAILABLE' && e.group !== 'P1_GAPS').map((e) => `${e.layer}:${e.type}:${e.availability}`);

  const canonical = JSON.stringify([input.p1.assessmentId, input.p1.assessmentVersion, input.platform, evidence.map((e) => [e.id, e.availability, e.direction, e.effectiveBps])]);
  return {
    schemaVersion: 'location-fusion/1',
    fusionId: `LIF-${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`,
    modelVersion: FUSION_MODEL.version,
    modelStatus: FUSION_MODEL.status,
    platform: input.platform,
    basedOnAssessmentId: input.p1.assessmentId,
    assessmentStatus: input.p1.detectionStatus,
    riskLevel, score, confidenceBps, coverageBps,
    layers: { applicable, collected },
    contributing: contributing.map((e) => ({ group: e.group, evidenceId: e.id, effectiveBps: e.effectiveBps })),
    recommendedReviewerAction: riskLevel === 'HIGH' || input.p1.detectionStatus === 'MOCK_DETECTED' ? 'PRIORITY_REVIEW' : riskLevel === 'MEDIUM' ? 'REVIEW' : 'ROUTINE',
    qualityLimited,
    evidence,
    missingSignals: missing,
    assessedAt: input.assessedAt,
    limitations: [
      'Weights, reliabilities and thresholds are provisional and uncalibrated; precision and recall are unknown until a labelled pilot dataset exists.',
      'Correlated signals from one source count once (strongest item per group).',
      'Unavailable, unsupported or failed evidence never raises risk; it lowers coverage and confidence.',
      'Shadow-only reviewer intelligence: it never rejects a report or changes severity, CV output or case state.'
    ]
  };
}
