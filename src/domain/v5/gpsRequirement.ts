/**
 * Policy A (product owner, 2026-12-01): a citizen report is sent only with a valid, fresh device
 * GPS fix. Shared by the report form (submission guard) and the server (independent enforcement).
 *
 * This is an eligibility rule for the location *claim*, not a fraud verdict: a missing or stale fix
 * blocks the submission with an explanation; it never creates a risk point, a MOCK_DETECTED status
 * or an accusation. Browser GPS stays an unverified client claim after it passes this rule.
 */

/** Same freshness window the server already uses to call a capture time STALE (routes.ts). */
export const GPS_FIX_MAX_AGE_MS = 120_000;
/** Same tolerance for a device clock ahead of the server. */
export const GPS_FIX_MAX_FUTURE_MS = 60_000;

export type GpsRequirementRule =
  | 'GPS_SOURCE_REQUIRED'
  | 'GPS_COORDINATES_INVALID'
  | 'GPS_ACCURACY_MISSING'
  | 'GPS_TIMESTAMP_MISSING'
  | 'GPS_FIX_STALE'
  | 'GPS_FIX_IN_FUTURE';

export interface GpsClaim {
  locationSource: unknown;
  lat: unknown;
  lon: unknown;
  accuracyM: unknown;
  capturedAt: unknown;
}

/** `rule` is null exactly when `ok` is true (flat shape: the project compiles without strict narrowing). */
export interface GpsRequirementResult { ok: boolean; rule: GpsRequirementRule | null; ageMs: number | null }

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function checkGpsRequirement(claim: GpsClaim, nowMs: number): GpsRequirementResult {
  // A map pin or a typed address never satisfies the requirement, whatever else is sent.
  if (claim.locationSource !== 'device_gps') return { ok: false, rule: 'GPS_SOURCE_REQUIRED', ageMs: null };
  if (!finite(claim.lat) || !finite(claim.lon) || claim.lat < -90 || claim.lat > 90 || claim.lon < -180 || claim.lon > 180) return { ok: false, rule: 'GPS_COORDINATES_INVALID', ageMs: null };
  if (!finite(claim.accuracyM) || claim.accuracyM < 0) return { ok: false, rule: 'GPS_ACCURACY_MISSING', ageMs: null };
  const at = typeof claim.capturedAt === 'string' ? Date.parse(claim.capturedAt) : Number.NaN;
  if (!Number.isFinite(at)) return { ok: false, rule: 'GPS_TIMESTAMP_MISSING', ageMs: null };
  const ageMs = nowMs - at;
  if (ageMs < -GPS_FIX_MAX_FUTURE_MS) return { ok: false, rule: 'GPS_FIX_IN_FUTURE', ageMs: null };
  if (ageMs > GPS_FIX_MAX_AGE_MS) return { ok: false, rule: 'GPS_FIX_STALE', ageMs: null };
  return { ok: true, rule: null, ageMs };
}

/** Citizen wording per rule (UI text is Indonesian). Neutral: no rule implies manipulation. */
export const GPS_REQUIREMENT_COPY: Record<GpsRequirementRule, string> = {
  GPS_SOURCE_REQUIRED: 'Laporan memerlukan lokasi dari GPS perangkat. Pin peta atau alamat yang diketik tidak dapat menggantikannya. Ketuk Perbarui GPS di lokasi kerusakan.',
  GPS_COORDINATES_INVALID: 'Koordinat GPS tidak valid. Ketuk Perbarui GPS, lalu kirim lagi.',
  GPS_ACCURACY_MISSING: 'Akurasi GPS belum tersedia. Ketuk Perbarui GPS, lalu kirim lagi.',
  GPS_TIMESTAMP_MISSING: 'Waktu pengambilan GPS belum tersedia. Ketuk Perbarui GPS, lalu kirim lagi.',
  GPS_FIX_STALE: 'Lokasi GPS sudah lebih dari 2 menit. Lokasi baru sedang diambil; kirim lagi setelah lokasi diperbarui.',
  GPS_FIX_IN_FUTURE: 'Waktu GPS tidak sesuai dengan jam server. Periksa jam perangkat, ketuk Perbarui GPS, lalu kirim lagi.'
};

/** English API message (API errors are English; the form shows GPS_REQUIREMENT_COPY by rule). */
export const GPS_REQUIREMENT_API_MESSAGE: Record<GpsRequirementRule, string> = {
  GPS_SOURCE_REQUIRED: 'A citizen report needs a device GPS fix; a map pin or typed address is not accepted.',
  GPS_COORDINATES_INVALID: 'GPS coordinates are invalid.',
  GPS_ACCURACY_MISSING: 'GPS accuracy is missing or invalid.',
  GPS_TIMESTAMP_MISSING: 'GPS capture time is missing or invalid.',
  GPS_FIX_STALE: 'The GPS fix is older than 2 minutes. Take a new fix and send again.',
  GPS_FIX_IN_FUTURE: 'The GPS capture time is ahead of the server clock.'
};
