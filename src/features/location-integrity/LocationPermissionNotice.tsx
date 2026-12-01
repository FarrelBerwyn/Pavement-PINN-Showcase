import { MapPinOff, RotateCw } from 'lucide-react';

/** Citizen copy for a denied geolocation permission. Neutral: a denied permission is not a risk signal. */
export const LOCATION_PERMISSION_COPY = {
  title: 'Izin lokasi diperlukan',
  // A report is filed where the reporter stands: the form accepts only a fresh device GPS fix
  // (ReportRoadIssueCard), so the citizen must not be told a map pin is enough.
  body: 'Browser menolak akses lokasi, sehingga GPS perangkat tidak dapat dipakai. Laporan memerlukan GPS perangkat di lokasi kerusakan, jadi izinkan akses lokasi untuk melanjutkan.',
  steps: [
    'Ketuk ikon gembok atau ikon pengaturan situs di samping alamat website.',
    'Pilih Lokasi, lalu ubah menjadi Izinkan.',
    'Kembali ke halaman ini dan ketuk Coba lagi.'
  ],
  deviceHint: 'Di ponsel, pastikan layanan lokasi (GPS) perangkat juga aktif.',
  retry: 'Coba lagi'
} as const;

/**
 * Stays visible until a device fix arrives or the browser reports the permission as granted
 * (unlike transient GPS errors, which clear themselves).
 */
export function LocationPermissionNotice({ onRetry, retrying = false }: { onRetry: () => void; retrying?: boolean }) {
  const copy = LOCATION_PERMISSION_COPY;
  return <div role="alert" className="space-y-2 rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-50" data-testid="location-permission-denied">
    <p className="flex items-center gap-2 font-semibold"><MapPinOff aria-hidden="true" className="h-4 w-4 shrink-0 text-amber-300" />{copy.title}</p>
    <p className="leading-5">{copy.body}</p>
    <ol className="list-decimal space-y-0.5 pl-5 text-xs leading-5">
      {copy.steps.map((step) => <li key={step}>{step}</li>)}
    </ol>
    <p className="text-xs opacity-80">{copy.deviceHint}</p>
    <button
      type="button"
      onClick={onRetry}
      disabled={retrying}
      className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-amber-400/40 bg-amber-400/15 px-3 py-1.5 text-sm font-semibold text-amber-200 hover:bg-amber-400/25 disabled:cursor-wait disabled:opacity-60"
      data-testid="location-permission-retry"
    >
      <RotateCw aria-hidden="true" className={`h-4 w-4 ${retrying ? 'animate-spin' : ''}`} />{copy.retry}
    </button>
  </div>;
}
