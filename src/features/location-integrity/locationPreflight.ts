/**
 * Citizen pre-submit location check. The browser only sends the evidence; the status comes from
 * the backend P1 engine (POST /api/v5/location-integrity/preflight). Nothing here computes a
 * status, and an invalid or failed response is shown as "check unavailable", never as NORMAL.
 */
import { ensureDeviceSession, v5 } from '../roles/api';
import type { P1CitizenView } from '../../domain/v5/locationIntegrityP1';
import { parsePreflightAssessment, type PreflightSnapshot } from './preflightModel';

export { confirmationFor, parsePreflightAssessment, type PreflightSnapshot, type PreflightState } from './preflightModel';

export async function runLocationPreflight(snapshot: PreflightSnapshot): Promise<P1CitizenView> {
  await ensureDeviceSession();
  const result = await v5<{ assessment: unknown }>('/location-integrity/preflight', {
    lat: snapshot.lat,
    lon: snapshot.lon,
    accuracyM: snapshot.accuracyM,
    locationSource: snapshot.locationSource,
    locationCapturedAt: snapshot.locationCapturedAt,
    ...(snapshot.captureSessionId ? { captureSessionId: snapshot.captureSessionId } : {}),
    ...(snapshot.gpsSamples?.length ? { gpsSamples: snapshot.gpsSamples } : {})
  });
  return parsePreflightAssessment(result.assessment);
}
