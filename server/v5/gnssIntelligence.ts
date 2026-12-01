/**
 * GNSS signal intelligence (P4). Android exposes per-satellite measurements (GnssMeasurement:
 * C/N0, pseudorange rate / Doppler, AGC on API 26+, carrier frequency) only to native apps; a
 * browser PWA exposes none of it, so the PWA path is UNSUPPORTED, never "clean".
 *
 * Provenance is part of the data: measurements are evidence only when they arrive inside a
 * server-verified native claim (`ANDROID_NATIVE_VERIFIED`). `SYNTHETIC_FIXTURE` sets exist for
 * tests and research and are always reported as synthetic, never as device evidence.
 *
 * The indicators are literature-based heuristics (uniform C/N0 under a single transmitter, AGC vs
 * C/N0 under jamming, Doppler uniformity, frozen epochs). Thresholds are PROVISIONAL and
 * UNCALIBRATED: no labelled real-device dataset exists yet. Every hypothesis is low confidence.
 */
export type GnssProvenance = 'ANDROID_NATIVE_VERIFIED' | 'ANDROID_NATIVE_UNVERIFIED' | 'SYNTHETIC_FIXTURE';
export type GnssAvailability = 'AVAILABLE' | 'PARTIAL' | 'UNSUPPORTED' | 'UNAVAILABLE';
export type GnssConstellation = 'GPS' | 'GLONASS' | 'GALILEO' | 'BEIDOU' | 'QZSS' | 'SBAS' | 'IRNSS' | 'UNKNOWN';
export type GnssHypothesis = 'NO_ANOMALY' | 'SPOOFING_INDICATED' | 'JAMMING_INDICATED' | 'MULTIPATH_OR_URBAN_CANYON' | 'POOR_RECEPTION' | 'INSUFFICIENT_DATA';

export interface GnssSatelliteMeasurement {
  svid: number;
  constellation: GnssConstellation;
  cn0DbHz: number | null;
  carrierFrequencyHz: number | null;
  /** Pseudorange rate (Doppler-derived), m/s. */
  pseudorangeRateMps: number | null;
  /** Automatic gain control level, dB (Android API 26+, device dependent). */
  agcDb: number | null;
  usedInFix: boolean | null;
}

export interface GnssEpoch {
  /** Receiver time of this epoch, ms since epoch (from the native clock). */
  timeMs: number;
  satellites: GnssSatelliteMeasurement[];
}

export interface GnssMeasurementSet {
  schemaVersion: 'gnss-measurements/1';
  provenance: GnssProvenance;
  platform: 'ANDROID_NATIVE';
  androidApiLevel: number | null;
  rawMeasurementsSupported: boolean;
  epochs: GnssEpoch[];
}

export interface GnssIndicator {
  code: string;
  hypothesis: Exclude<GnssHypothesis, 'NO_ANOMALY' | 'INSUFFICIENT_DATA'>;
  confidenceBps: number;
  basis: string;
  limitation: string;
}

export interface GnssAssessment {
  schemaVersion: 'gnss-assessment/1';
  availability: GnssAvailability;
  provenance: GnssProvenance | 'NONE';
  /** True only for synthetic fixtures; such an assessment is never device evidence. */
  synthetic: boolean;
  hypothesis: GnssHypothesis;
  indicators: GnssIndicator[];
  /** C/N0 values in tenths of dB-Hz: the assessment goes to the audit chain, which takes integers only. */
  summary: { epochs: number; satellites: number; constellations: number; meanCn0DeciDbHz: number | null; cn0SpreadDeciDbHz: number | null; agcAvailable: boolean; dopplerAvailable: boolean };
  limitations: string[];
  analyzerVersion: 'gnss-heuristics/1-provisional';
}

const LIMITATIONS = [
  'Heuristic thresholds are provisional and uncalibrated; no labelled real-device GNSS dataset has calibrated them.',
  'Measurements are reported by the device and can be altered on rooted devices; they are evidence only inside a server-verified native claim.',
  'Dense urban areas, indoor use and vehicle bodies change C/N0 and satellite counts without any interference.',
  'GNSS indicators never reject a report and never change damage severity.'
];

const CONSTELLATIONS: readonly GnssConstellation[] = ['GPS', 'GLONASS', 'GALILEO', 'BEIDOU', 'QZSS', 'SBAS', 'IRNSS', 'UNKNOWN'];
const finite = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const nullable = (v: unknown, min: number, max: number) => v === null || finite(v, min, max);

/** Strict schema check. Nulls are allowed for every optional field; invalid shapes are rejected. */
export function parseGnssMeasurementSet(value: unknown, provenance: GnssProvenance): GnssMeasurementSet | null {
  const v = value as Partial<GnssMeasurementSet> | null;
  if (!v || typeof v !== 'object' || v.schemaVersion !== 'gnss-measurements/1' || v.platform !== 'ANDROID_NATIVE' || !Array.isArray(v.epochs) || v.epochs.length > 30) return null;
  if (!nullable(v.androidApiLevel, 1, 100) || typeof v.rawMeasurementsSupported !== 'boolean') return null;
  let previous = -Infinity;
  for (const epoch of v.epochs as GnssEpoch[]) {
    if (!epoch || !finite(epoch.timeMs, 0, 1e13) || epoch.timeMs < previous || !Array.isArray(epoch.satellites) || epoch.satellites.length > 128) return null;
    previous = epoch.timeMs;
    for (const s of epoch.satellites) {
      if (!s || !finite(s.svid, 1, 400) || !CONSTELLATIONS.includes(s.constellation) || !nullable(s.cn0DbHz, 0, 70) || !nullable(s.carrierFrequencyHz, 1e8, 3e9)
        || !nullable(s.pseudorangeRateMps, -2e4, 2e4) || !nullable(s.agcDb, -100, 100) || !(s.usedInFix === null || typeof s.usedInFix === 'boolean')) return null;
    }
  }
  // Provenance is decided by the server path that received the data, never by a client field.
  return { ...(v as GnssMeasurementSet), provenance };
}

/** GNSS epochs must belong to the claimed fix: older or future measurements are not evidence for it. */
export const GNSS_CLAIM_TIME_TOLERANCE_MS = 120_000;

/** Offset (ms) of the latest epoch from the claim capture time; null when either time is unusable. */
export function gnssClaimTimeOffsetMs(set: GnssMeasurementSet, claimCapturedAt: unknown): number | null {
  const claimMs = typeof claimCapturedAt === 'string' ? Date.parse(claimCapturedAt) : Number.NaN;
  const latest = set.epochs.at(-1)?.timeMs;
  return Number.isFinite(claimMs) && typeof latest === 'number' && Number.isFinite(latest) ? Math.round(latest - claimMs) : null;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const std = (xs: number[]) => { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))); };
const round1 = (x: number) => Math.round(x * 10) / 10;

export function unavailableGnss(availability: 'UNSUPPORTED' | 'UNAVAILABLE', reason: string): GnssAssessment {
  return {
    schemaVersion: 'gnss-assessment/1', availability, provenance: 'NONE', synthetic: false, hypothesis: 'INSUFFICIENT_DATA', indicators: [],
    summary: { epochs: 0, satellites: 0, constellations: 0, meanCn0DeciDbHz: null, cn0SpreadDeciDbHz: null, agcAvailable: false, dopplerAvailable: false },
    limitations: [reason, ...LIMITATIONS], analyzerVersion: 'gnss-heuristics/1-provisional'
  };
}

export function analyzeGnss(set: GnssMeasurementSet | null): GnssAssessment {
  if (!set) return unavailableGnss('UNAVAILABLE', 'No GNSS measurement set was received.');
  if (!set.rawMeasurementsSupported) return { ...unavailableGnss('UNSUPPORTED', 'The device reports that raw GNSS measurements are not supported.'), provenance: set.provenance, synthetic: set.provenance === 'SYNTHETIC_FIXTURE' };
  const latest = set.epochs.at(-1);
  const sats = latest?.satellites ?? [];
  const cn0 = sats.map((s) => s.cn0DbHz).filter((x): x is number => x !== null);
  const agc = sats.map((s) => s.agcDb).filter((x): x is number => x !== null);
  const doppler = sats.map((s) => s.pseudorangeRateMps).filter((x): x is number => x !== null);
  const constellations = new Set(sats.map((s) => s.constellation)).size;
  const summary = {
    epochs: set.epochs.length, satellites: sats.length, constellations,
    meanCn0DeciDbHz: cn0.length ? Math.round(mean(cn0) * 10) : null, cn0SpreadDeciDbHz: cn0.length > 1 ? Math.round(std(cn0) * 10) : null,
    agcAvailable: agc.length > 0, dopplerAvailable: doppler.length > 0
  };
  const base = { schemaVersion: 'gnss-assessment/1' as const, provenance: set.provenance, synthetic: set.provenance === 'SYNTHETIC_FIXTURE', summary, analyzerVersion: 'gnss-heuristics/1-provisional' as const };
  if (sats.length < 4 || cn0.length < 4) {
    return { ...base, availability: sats.length ? 'PARTIAL' : 'UNAVAILABLE', hypothesis: 'INSUFFICIENT_DATA', indicators: [], limitations: ['Fewer than four satellites with C/N0: no assessment is possible.', ...LIMITATIONS] };
  }
  const availability: GnssAvailability = summary.agcAvailable && summary.dopplerAvailable && set.epochs.length > 1 ? 'AVAILABLE' : 'PARTIAL';
  const indicators: GnssIndicator[] = [];
  const m = mean(cn0), sd = std(cn0);
  const meanAgc = agc.length ? mean(agc) : null;

  // One transmitter feeds every channel: C/N0 becomes unusually uniform and often high.
  if (cn0.length >= 6 && sd < 1.5 && m >= 38) indicators.push({ code: 'CN0_UNIFORM_ACROSS_SATELLITES', hypothesis: 'SPOOFING_INDICATED', confidenceBps: 3500, basis: `${cn0.length} satellites report C/N0 within ±${round1(sd)} dB-Hz around ${round1(m)} dB-Hz; open-sky signals normally spread several dB with elevation.`, limitation: 'Some receivers clamp or smooth C/N0; a single-satellite simulator in a lab produces the same pattern.' });
  // Doppler from one moving source: all satellites share nearly the same pseudorange rate.
  if (doppler.length >= 6 && std(doppler) < 5) indicators.push({ code: 'DOPPLER_UNIFORM_ACROSS_SATELLITES', hypothesis: 'SPOOFING_INDICATED', confidenceBps: 4000, basis: `${doppler.length} satellites report pseudorange rates within ${round1(std(doppler))} m/s of each other; real satellites move independently.`, limitation: 'Pseudorange rate quality varies by chipset; this needs several epochs to be meaningful.' });
  // Strong broadband energy: AGC pulled down while C/N0 collapses → jamming; AGC down while C/N0 stays high → spoofing.
  if (meanAgc !== null && meanAgc < -5 && m < 25) indicators.push({ code: 'AGC_DROP_WITH_LOW_CN0', hypothesis: 'JAMMING_INDICATED', confidenceBps: 3500, basis: `Mean AGC ${round1(meanAgc)} dB with mean C/N0 ${round1(m)} dB-Hz: in-band noise power is raised while signals weaken.`, limitation: 'AGC scale is chipset specific; nearby electronics and the device case can shift it.' });
  if (meanAgc !== null && meanAgc < -5 && m >= 38) indicators.push({ code: 'AGC_DROP_WITH_HIGH_CN0', hypothesis: 'SPOOFING_INDICATED', confidenceBps: 3000, basis: `Mean AGC ${round1(meanAgc)} dB while mean C/N0 stays ${round1(m)} dB-Hz: extra in-band power that still looks like strong satellites.`, limitation: 'AGC baselines differ per device model; needs a per-model baseline before it can be relied on.' });
  // Frozen measurements across epochs suggest a replayed or simulated feed.
  if (set.epochs.length >= 3) {
    const sig = (e: GnssEpoch) => JSON.stringify(e.satellites.map((s) => [s.svid, s.cn0DbHz, s.pseudorangeRateMps]).sort());
    if (set.epochs.every((e) => sig(e) === sig(set.epochs[0]))) indicators.push({ code: 'MEASUREMENTS_FROZEN_ACROSS_EPOCHS', hypothesis: 'SPOOFING_INDICATED', confidenceBps: 3000, basis: `${set.epochs.length} epochs repeat identical C/N0 and Doppler for every satellite.`, limitation: 'A stalled measurement callback can repeat a cached epoch.' });
  }
  // Large spread with weak, few-constellation reception points to reflections, not interference.
  if (sd >= 8 && cn0.filter((x) => x < 25).length >= cn0.length / 3) indicators.push({ code: 'CN0_SPREAD_WITH_WEAK_SUBSET', hypothesis: 'MULTIPATH_OR_URBAN_CANYON', confidenceBps: 3000, basis: `C/N0 spreads ${round1(sd)} dB-Hz with a weak subset; blocked and reflected paths look like this.`, limitation: 'Normal near buildings and under trees; this is a reception condition, not manipulation.' });
  if (m < 25 && (meanAgc === null || meanAgc >= -5)) indicators.push({ code: 'CN0_LOW_OVERALL', hypothesis: 'POOR_RECEPTION', confidenceBps: 3000, basis: `Mean C/N0 ${round1(m)} dB-Hz without an AGC anomaly.`, limitation: 'Indoor or covered use; not an indication of interference.' });

  const order: GnssHypothesis[] = ['SPOOFING_INDICATED', 'JAMMING_INDICATED', 'MULTIPATH_OR_URBAN_CANYON', 'POOR_RECEPTION'];
  const hypothesis = order.find((h) => indicators.some((i) => i.hypothesis === h)) ?? 'NO_ANOMALY';
  return { ...base, availability, hypothesis, indicators, limitations: availability === 'PARTIAL' ? ['AGC, Doppler or multiple epochs are missing; some checks could not run.', ...LIMITATIONS] : LIMITATIONS };
}
