/**
 * Citizen and staff wording for photo-storage refusals (UI text is Indonesian; the API stays English).
 *
 * The server refuses to store a photo while the face-blurring service is down (server/v5/capture.ts):
 * a photo is never kept without faces blurred. That is a temporary service condition, not a problem
 * with the photo or the person, and nothing the user typed is lost.
 */
export const CAPTURE_ERROR_COPY: Record<string, string> = {
  PRIVACY_UNAVAILABLE: 'Foto belum bisa disimpan karena layanan penyamaran wajah sedang tidak aktif. Foto tidak disimpan tanpa wajah disamarkan. Data yang sudah Anda isi tidak hilang; coba kirim lagi beberapa saat lagi.',
  PRIVACY_INVALID_RESPONSE: 'Foto belum bisa disimpan karena layanan penyamaran wajah memberi hasil yang tidak lengkap. Data yang sudah Anda isi tidak hilang; coba kirim lagi beberapa saat lagi.'
};

/** Older servers send no code, only the English message: recognise it too. */
const MESSAGE_FALLBACK: Array<[RegExp, keyof typeof CAPTURE_ERROR_COPY]> = [
  [/privacy service is down/i, 'PRIVACY_UNAVAILABLE'],
  [/privacy service returned an incomplete result/i, 'PRIVACY_INVALID_RESPONSE']
];

/** Indonesian text for a photo-storage refusal, or null when the error is something else. */
export function captureErrorCopy(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && Object.hasOwn(CAPTURE_ERROR_COPY, code)) return CAPTURE_ERROR_COPY[code];
  if (typeof message === 'string') {
    const hit = MESSAGE_FALLBACK.find(([re]) => re.test(message));
    if (hit) return CAPTURE_ERROR_COPY[hit[1]];
  }
  return null;
}

/** CV failure codes that mean the image service itself is unreachable (it also blurs faces). */
export const IMAGE_SERVICE_DOWN_CODES = new Set(['INFERENCE_UNAVAILABLE', 'NETWORK']);
