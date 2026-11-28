/**
 * P1 location checks are explainable, low-confidence indicators only. Browser GPS is
 * client supplied and can never prove physical presence; this assessment is shadow-only.
 */
export interface LocationSample {
  lat: number; lon: number; accuracyM: number; capturedAt: string;
  speedMps: number | null; altitudeM: number | null; headingDeg: number | null; sequence: number;
}

export interface LocationHistoryPoint {
  lat: number; lon: number; accuracyM: number; receivedAt: string;
}

export interface LocationRiskReason {
  code: string;
  signal: number;
  confidence: number;
  points: number;
  basis: string;
  limitation: string;
}

export interface LocationRiskAssessment {
  mode: 'SHADOW';
  score: number;
  assessedAt: string;
  reasons: LocationRiskReason[];
  limitation: string;
}

export interface LocationRiskInput {
  samples: readonly LocationSample[];
  receivedAt: string;
  reportedPoint?: readonly [number, number];
  history?: readonly LocationHistoryPoint[];
  roadDistanceM?: number | null;
  exifDistanceM?: number | null;
}

const EARTH_M = 6_371_000;
export function distanceMeters(a: readonly [number, number], b: readonly [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad;
  const dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function reason(code: string, signal: number, confidence: number, maxPoints: number, basis: string, limitation: string): LocationRiskReason {
  return { code, signal, confidence, points: Math.round(maxPoints * signal * confidence), basis, limitation };
}

/** Validate strict sample shape and temporal/sequence order before persistence. */
export function validateLocationSamples(value: unknown, nowMs = Date.now()): value is LocationSample[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return false;
  let previousSequence = 0;
  let previousTime = -Infinity;
  for (const item of value as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const { lat, lon, accuracyM, capturedAt, speedMps, altitudeM, headingDeg, sequence } = item;
    const time = typeof capturedAt === 'string' ? Date.parse(capturedAt) : Number.NaN;
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
        typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        typeof accuracyM !== 'number' || !Number.isFinite(accuracyM) || accuracyM < 0 ||
        !Number.isFinite(time) || time > nowMs + 60_000 || time < nowMs - 30 * 60_000 || time < previousTime ||
        !Number.isInteger(sequence) || Number(sequence) <= previousSequence ||
        ![speedMps, altitudeM, headingDeg].every((v) => v === null || (typeof v === 'number' && Number.isFinite(v))) ||
        (speedMps !== null && Number(speedMps) < 0) ||
        (headingDeg !== null && (Number(headingDeg) < 0 || Number(headingDeg) >= 360))) return false;
    previousSequence = Number(sequence);
    previousTime = time;
  }
  return true;
}

export function assessLocationRisk(input: LocationRiskInput): LocationRiskAssessment {
  const reasons: LocationRiskReason[] = [];
  const received = Date.parse(input.receivedAt);
  const samples = input.samples;
  if (!samples.length) {
    reasons.push(reason('GPS_SAMPLES_UNAVAILABLE', 1, 0.2, 5, 'No multi-sample browser location history was provided.', 'Missing samples can result from permission, device, or network conditions and are not evidence of fraud.'));
  } else {
    const poorAccuracy = samples.filter((s) => s.accuracyM > 100).length / samples.length;
    if (poorAccuracy > 0) reasons.push(reason('GPS_QUALITY_LIMITED', poorAccuracy, 0.25, 10, `${Math.round(poorAccuracy * 100)}% of samples report accuracy above 100 m.`, 'Accuracy values are client claims and poor reception is common indoors or in dense areas.'));
    const staleCount = samples.filter((s) => !Number.isFinite(received) || received - Date.parse(s.capturedAt) > 5 * 60_000).length;
    if (staleCount) reasons.push(reason('GPS_SAMPLE_STALE', staleCount / samples.length, 0.35, 10, `${staleCount} sample(s) are older than five minutes at server receipt.`, 'Delayed upload, clock skew, or offline network can make valid samples stale.'));
    let impossiblePairs = 0;
    let pairs = 0;
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1], b = samples[i];
      const seconds = (Date.parse(b.capturedAt) - Date.parse(a.capturedAt)) / 1000;
      if (seconds <= 0 || seconds > 15 * 60) continue; // long network/capture gaps are inconclusive
      pairs++;
      const uncertaintyAdjusted = Math.max(0, distanceMeters([a.lat, a.lon], [b.lat, b.lon]) - a.accuracyM - b.accuracyM);
      if (uncertaintyAdjusted / seconds > 70) impossiblePairs++;
    }
    if (impossiblePairs) reasons.push(reason('SAMPLE_MOVEMENT_IMPLAUSIBLE', impossiblePairs / Math.max(1, pairs), 0.55, 20, `${impossiblePairs} adjacent sample pair(s) exceed 70 m/s after subtracting reported accuracy radii.`, 'Reported coordinates and accuracy are untrusted; unusual transport, poor accuracy, or timestamps can distort speed.'));
  }

  const last = samples.at(-1);
  if (last && input.reportedPoint) {
    const offset = Math.max(0, distanceMeters([last.lat, last.lon], input.reportedPoint) - last.accuracyM);
    if (offset > 100) reasons.push(reason('FINAL_SAMPLE_LOCATION_MISMATCH', Math.min(1, (offset - 100) / 500), 0.35, 15, `Final GPS sample is at least ${Math.round(offset)} m from the submitted case coordinate after reported accuracy.`, 'The reported sample accuracy and coordinate are client-controlled; map pin adjustment or network/location drift can explain a difference.'));
  }
  const prior = input.history?.at(-1);
  if (last && prior) {
    const seconds = (Date.parse(input.receivedAt) - Date.parse(prior.receivedAt)) / 1000;
    if (seconds > 0 && seconds <= 7 * 24 * 3600) {
      const adjusted = Math.max(0, distanceMeters([prior.lat, prior.lon], [last.lat, last.lon]) - prior.accuracyM - last.accuracyM);
      const speed = adjusted / seconds;
      if (speed > 83.33) reasons.push(reason('HISTORY_TRAVEL_IMPLAUSIBLE', Math.min(1, speed / 83.33 - 1), 0.45, 20, `Pseudonymous prior report implies at least ${Math.round(speed * 3.6)} km/h using server receipt times and reported accuracy.`, 'The pseudonymous identity may be shared or rotated, reports may be delayed, and browser coordinates are not authenticated.'));
    }
  }
  if (input.roadDistanceM !== null && input.roadDistanceM !== undefined && input.roadDistanceM > 100) {
    reasons.push(reason('ROAD_PROXIMITY_LOW', Math.min(1, (input.roadDistanceM - 100) / 400), 0.3, 15, `Nearest road in the local registry is ${Math.round(input.roadDistanceM)} m away.`, 'The road snapshot may be incomplete or outdated; pedestrian paths and unregistered roads may be absent.'));
  } else if (input.roadDistanceM === null) {
    reasons.push(reason('ROAD_DATA_UNAVAILABLE', 1, 0, 15, 'No road segment was found within the local road registry search radius.', 'A missing or incomplete map is not evidence that the report location is false.'));
  }
  if (input.exifDistanceM !== null && input.exifDistanceM !== undefined && input.exifDistanceM > 500) {
    reasons.push(reason('PHOTO_EXIF_LOCATION_MISMATCH', Math.min(1, (input.exifDistanceM - 500) / 2_000), 0.4, 15, `Available camera EXIF GPS differs from the report location by ${Math.round(input.exifDistanceM)} m.`, 'EXIF can be absent, stale, edited, or copied; it is not proof of where a photo was taken.'));
  }
  // Cap correlated location indicators so a single bad GPS feed cannot dominate the assessment.
  const score = Math.min(35, reasons.reduce((sum, r) => sum + r.points, 0));
  return { mode: 'SHADOW', score, assessedAt: input.receivedAt, reasons, limitation: 'Browser location and photo metadata are client-controlled signals. This shadow assessment never rejects, delays, or changes road-damage severity.' };
}
