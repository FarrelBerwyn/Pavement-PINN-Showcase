/** Native client contract only. Client JSON is never a verified native verdict. */
export type NativeLocationStatus = 'VERIFIED_NATIVE_SIGNAL' | 'MOCK_INDICATED' | 'NATIVE_SIGNAL_UNAVAILABLE' | 'NATIVE_SIGNAL_UNVERIFIED';

export interface NativeLocationClaim {
  version: 1;
  platform: 'ANDROID_NATIVE';
  captureSessionId: string;
  sequence: number;
  capturedAt: string;
  latitude: number;
  longitude: number;
  accuracyM: number;
  speedMps: number | null;
  altitudeM: number | null;
  headingDeg: number | null;
  mockFlag: boolean | null;
  integrityToken: string | null;
}

export interface NativeLocationAssessment {
  status: NativeLocationStatus;
  source: 'ANDROID_NATIVE';
  confidence: number | null;
  reason: string;
  limitation: string;
  assessedAt: string;
}

export interface NativeIntegrityVerifier {
  verify(claim: NativeLocationClaim, expectedCaptureSessionId: string): Promise<{ appIntegrity: boolean; deviceIntegrity: boolean; requestBound: boolean; tokenIssuedAt: number } | null>;
}

/** Classify native assertions conservatively; verified status requires a server token verifier. */
export async function assessNativeLocationClaim(
  value: unknown,
  expectedCaptureSessionId: string,
  verifier: NativeIntegrityVerifier | null,
  nowMs = Date.now()
): Promise<NativeLocationAssessment> {
  const assessedAt = new Date(nowMs).toISOString();
  const limitation = 'Android isMock() reports a platform mock marker, not physical GNSS truth. A client-supplied JSON claim alone is unverified; Google Play Integrity checks app/device integrity and does not directly prove GPS authenticity.';
  const unavailable = (reason: string): NativeLocationAssessment => ({ status: 'NATIVE_SIGNAL_UNAVAILABLE', source: 'ANDROID_NATIVE', confidence: null, reason, limitation, assessedAt });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable('No native capture claim was provided.');
  const claim = value as Partial<NativeLocationClaim>;
  const capturedAtMs = Date.parse(claim.capturedAt ?? '');
  const optionalMetricValid = (value: unknown) => value === null || (typeof value === 'number' && Number.isFinite(value));
  if (claim.platform !== 'ANDROID_NATIVE' || claim.version !== 1 || claim.captureSessionId !== expectedCaptureSessionId || !Number.isInteger(claim.sequence) || Number(claim.sequence) < 1 || !Number.isFinite(capturedAtMs) || capturedAtMs > nowMs + 30_000 || capturedAtMs < nowMs - 30 * 60_000 || !Number.isFinite(claim.latitude) || claim.latitude! < -90 || claim.latitude! > 90 || !Number.isFinite(claim.longitude) || claim.longitude! < -180 || claim.longitude! > 180 || !Number.isFinite(claim.accuracyM) || claim.accuracyM! < 0 || !optionalMetricValid(claim.speedMps) || (claim.speedMps !== null && claim.speedMps! < 0) || !optionalMetricValid(claim.altitudeM) || !optionalMetricValid(claim.headingDeg) || (claim.headingDeg !== null && (claim.headingDeg! < 0 || claim.headingDeg! >= 360)) || (claim.mockFlag !== null && typeof claim.mockFlag !== 'boolean')) {
    return { status: 'NATIVE_SIGNAL_UNVERIFIED', source: 'ANDROID_NATIVE', confidence: 0, reason: 'Native claim fields or session binding are malformed.', limitation, assessedAt };
  }
  const typed = claim as NativeLocationClaim;
  if (!verifier || !typed.integrityToken) return { status: 'NATIVE_SIGNAL_UNVERIFIED', source: 'ANDROID_NATIVE', confidence: 0, reason: 'Native JSON claim has not been verified with an authenticated server-side token verifier.', limitation, assessedAt };
  try {
    const result = await verifier.verify(typed, expectedCaptureSessionId);
    const tokenFresh = result && Number.isFinite(result.tokenIssuedAt) && result.tokenIssuedAt <= nowMs + 30_000 && result.tokenIssuedAt >= nowMs - 5 * 60_000;
    if (!result || !result.appIntegrity || !result.deviceIntegrity || !result.requestBound || !tokenFresh) return { status: 'NATIVE_SIGNAL_UNVERIFIED', source: 'ANDROID_NATIVE', confidence: 0, reason: 'Server token verification did not establish fresh app/device integrity and request binding.', limitation, assessedAt };
    if (typed.mockFlag === true) return { status: 'MOCK_INDICATED', source: 'ANDROID_NATIVE', confidence: 0.7, reason: 'A session-bound native claim reports Location.isMock() true; retain for reviewer assessment.', limitation, assessedAt };
    if (typed.mockFlag === null) return unavailable('The authenticated native claim does not contain an isMock() value.');
    return { status: 'VERIFIED_NATIVE_SIGNAL', source: 'ANDROID_NATIVE', confidence: 0.65, reason: 'A fresh request-bound token and native claim were verified; this does not establish physical location authenticity.', limitation, assessedAt };
  } catch {
    return { status: 'NATIVE_SIGNAL_UNVERIFIED', source: 'ANDROID_NATIVE', confidence: 0, reason: 'Native token verification failed; the claim remains unverified.', limitation, assessedAt };
  }
}
