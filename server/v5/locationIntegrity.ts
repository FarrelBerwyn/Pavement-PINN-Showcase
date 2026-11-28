import type { V5LocationIntegrity, V5LocationSource } from '../../src/domain/v5/model';

/** Native POC has not passed Android build/runtime validation, so production intake stays off. */
export const ANDROID_LOCATION_INTEGRITY_ENABLED = false;

export interface PwaLocationIntegrityInput {
  source: V5LocationSource;
  capturedAt: string | null;
  accuracyM: number;
  receivedAt: string;
  confirmation: { confirmed: boolean; at: string };
  /** Signals from the existing backend risk engine; prevents divergent thresholds. */
  riskSignals: readonly string[];
}

/**
 * Normalize what the active browser workflow can actually establish. Browser location has no
 * mock-provider bit, so good PWA coordinates remain SIGNAL_UNAVAILABLE, never NORMAL_SIGNAL.
 * Quality warnings reuse existing server risk signals and do not assert Fake GPS.
 */
export function normalizePwaLocationIntegrity(input: PwaLocationIntegrityInput): V5LocationIntegrity {
  const receivedAtMs = Date.parse(input.receivedAt);
  const capturedAtMs = input.capturedAt ? Date.parse(input.capturedAt) : Number.NaN;
  const locationAgeMs = Number.isFinite(receivedAtMs) && Number.isFinite(capturedAtMs)
    ? Math.round(receivedAtMs - capturedAtMs)
    : null;
  const locationSignals = input.riskSignals.filter((signal) => signal.startsWith('GPS_') || signal.startsWith('LOCATION_'));
  const qualitySignals = locationSignals.filter((signal) =>
    signal === 'GPS_ACCURACY_LOW' || signal === 'LOCATION_TIME_SUSPICIOUS'
  );
  const reasonCodes = [...new Set([
    ...locationSignals,
    ...(input.source === 'device_gps' ? [] : ['DEVICE_GPS_SIGNAL_UNAVAILABLE']),
    'NATIVE_MOCK_SIGNAL_UNAVAILABLE'
  ])];
  const suspicious = qualitySignals.length > 0;
  const warningLevel = suspicious
    ? 'SUSPICIOUS'
    : input.source === 'device_gps' && Number.isFinite(capturedAtMs) && !input.riskSignals.includes('LOCATION_TIME_UNAVAILABLE')
      ? 'NORMAL'
      : 'UNKNOWN';
  const reasonProvenance = reasonCodes.map((code) => ({
    code,
    basis: code === 'NATIVE_MOCK_SIGNAL_UNAVAILABLE' || code === 'DEVICE_GPS_SIGNAL_UNAVAILABLE' || code === 'LOCATION_TIME_UNAVAILABLE'
      ? 'UNAVAILABLE' as const
      : code === 'LOCATION_TIME_SUSPICIOUS'
        ? 'CLIENT_CLAIM_HEURISTIC' as const
        : 'HEURISTIC' as const
  }));

  return {
    confirmation: input.confirmation,
    source: input.source,
    adapterSource: 'PWA_BROWSER',
    status: suspicious ? 'SUSPICIOUS' : 'SIGNAL_UNAVAILABLE',
    mockDetected: null,
    capturedAt: input.capturedAt,
    receivedAt: input.receivedAt,
    evaluatedAt: input.receivedAt,
    detectorVersion: 'pwa-fallback/1',
    signalMethod: 'BROWSER_GEOLOCATION_WITHOUT_MOCK_PROVIDER_FLAG',
    signalTrustLevel: 'UNVERIFIED_CLIENT_CLAIM',
    limitations: [
      'Browser tidak menyediakan indikator native Android mock-provider.',
      'Koordinat, akurasi, dan waktu sisi klien dapat dimanipulasi.',
      'Signal ini tidak membuktikan lokasi fisik atau keaslian GPS.'
    ],
    // Browsers report accuracy with decimals; the audit log takes integers only (whole metres).
    accuracyM: Math.round(input.accuracyM),
    locationAgeMs,
    platformMockSignal: 'UNAVAILABLE',
    warningLevel,
    signals: reasonCodes,
    reasonCodes,
    reasonProvenance
  };
}
