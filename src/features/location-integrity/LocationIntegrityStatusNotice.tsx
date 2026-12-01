import { AlertTriangle, Info, Loader2, ShieldCheck, ShieldAlert } from 'lucide-react';
import type { P1CitizenTopic, P1CitizenView, P1DetectionStatus } from '../../domain/v5/locationIntegrityP1';
import type { PreflightSnapshot, PreflightState } from './preflightModel';

/** Citizen wording per backend status. Never an accusation, never a promise of authenticity. */
export const CITIZEN_P1_COPY: Record<P1DetectionStatus, { title: string; body: string; tone: 'ok' | 'warn' | 'info' }> = {
  NORMAL: {
    title: 'Pemeriksaan lokasi selesai',
    body: 'Server tidak menemukan anomali pada sinyal lokasi yang tersedia. Hasil ini tidak menjamin lokasi 100% autentik.',
    tone: 'ok'
  },
  LOW_QUALITY: {
    title: 'Sinyal GPS kurang baik',
    body: 'Akurasi atau waktu GPS kurang baik, misalnya karena berada di dalam ruangan, di gang padat, atau jam perangkat tidak sesuai. Jika memungkinkan, perbarui lokasi di tempat terbuka. Ini bukan tanda laporan bermasalah; laporan tetap diterima.',
    tone: 'info'
  },
  SUSPICIOUS: {
    title: 'Lokasi perlu Anda periksa kembali',
    body: 'Server menemukan ketidaksesuaian pada sinyal lokasi yang perlu dikonfirmasi. Periksa pin pada peta; jika lokasi sudah benar, konfirmasi untuk melanjutkan. Laporan tetap diterima dan diperiksa petugas.',
    tone: 'warn'
  },
  MOCK_DETECTED: {
    title: 'Perangkat melaporkan indikasi mock-location',
    body: 'Aplikasi Android melaporkan indikator lokasi tiruan (mock location). Indikator ini bukan bukti mutlak; petugas akan memeriksa laporan ini.',
    tone: 'warn'
  },
  SIGNAL_UNAVAILABLE: {
    title: 'Pemeriksaan integritas lokasi terbatas',
    body: 'Data lokasi belum cukup untuk pemeriksaan lengkap, misalnya GPS belum mengirim beberapa titik. Ini tidak berarti perangkat aman dan tidak berarti lokasi dimanipulasi.',
    tone: 'info'
  }
};

export const CITIZEN_P1_TOPIC: Record<P1CitizenTopic, string> = {
  LOCATION_CONSISTENCY: 'Pergerakan atau pola titik GPS tidak konsisten.',
  LOCATION_QUALITY: 'Akurasi atau waktu sinyal GPS kurang baik.',
  PIN_POSITION: 'Titik laporan berjauhan dari jalan atau dari posisi GPS terakhir.',
  PHOTO_METADATA: 'Lokasi pada metadata foto berbeda dari titik laporan.',
  DEVICE_INTEGRITY: 'Pemeriksaan aplikasi, perangkat atau sinyal satelit memerlukan konfirmasi.'
};

const TONE = {
  ok: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-50',
  warn: 'border-amber-400/60 bg-amber-400/10 text-amber-50',
  info: 'border-slate-400/40 bg-white/[0.04] text-slate-100'
};

export function wib(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'waktu tidak tersedia';
  return `${new Date(value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Jakarta' })} WIB`;
}

/** The backend status for one assessment: icon, wording, coarse topics and its identity. */
export function LocationIntegrityStatusNotice({ assessment, testId }: { assessment: P1CitizenView; testId: string }) {
  const copy = CITIZEN_P1_COPY[assessment.status];
  const Icon = copy.tone === 'ok' ? ShieldCheck : copy.tone === 'warn' ? ShieldAlert : Info;
  return <div
    role={copy.tone === 'warn' ? 'alert' : 'status'}
    className={`space-y-2 rounded-xl border p-3 text-sm ${TONE[copy.tone]}`}
    data-testid={testId}
    data-status={assessment.status}
    data-assessment-id={assessment.assessmentId}
    data-assessment-version={assessment.assessmentVersion}
  >
    <p className="flex items-center gap-2 font-semibold"><Icon aria-hidden="true" className="h-4 w-4 shrink-0" />{copy.title}</p>
    <p className="leading-5">{copy.body}</p>
    {assessment.topics.length > 0 && <ul className="list-disc space-y-0.5 pl-5" data-testid={`${testId}-topics`}>
      {assessment.topics.map((topic) => <li key={topic}>{CITIZEN_P1_TOPIC[topic]}</li>)}
    </ul>}
    <p className="text-xs opacity-75">ID pemeriksaan {assessment.assessmentId} · versi {assessment.assessmentVersion} · {wib(assessment.assessedAt)}</p>
  </div>;
}

function snapshotLine(s: PreflightSnapshot): string {
  const parts = [
    s.locationSource === 'device_gps' ? `Akurasi GPS ±${Math.round(s.accuracyM)} m` : 'Lokasi bukan dari GPS perangkat',
    s.locationCapturedAt ? `diambil ${wib(s.locationCapturedAt)}` : 'waktu GPS tidak tersedia',
    `${s.gpsSamples?.length ?? 0} titik GPS`
  ];
  return parts.join(' · ');
}

/** Pre-submit check area of the confirmation dialog. */
export function LocationPreflightPanel({ state, onRetry }: { state: PreflightState; onRetry?: () => void }) {
  if (state.kind === 'IDLE') return null;
  return <div className="space-y-2" data-testid="location-preflight" data-state={state.kind}>
    <p className="text-xs text-slate-400" data-testid="location-preflight-snapshot">{snapshotLine(state.snapshot)}</p>
    {state.kind === 'CHECKING' && <p role="status" aria-busy="true" className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] p-3 text-sm text-slate-200" data-testid="location-preflight-checking">
      <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Memeriksa integritas lokasi di server…
    </p>}
    {state.kind === 'RESULT' && <LocationIntegrityStatusNotice assessment={state.assessment} testId="location-preflight-result" />}
    {state.kind === 'UNAVAILABLE' && <p role="status" className="flex gap-2 rounded-xl border border-slate-400/40 bg-white/[0.04] p-3 text-sm text-slate-100" data-testid="location-preflight-unavailable">
      <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      <span>Pemeriksaan lokasi tidak dapat dijalankan saat ini ({state.message}). Anda tetap dapat mengirim laporan; server memeriksa lokasi saat laporan diterima.</span>
    </p>}
    {state.kind === 'UNAVAILABLE' && onRetry && <button type="button" onClick={onRetry} className="min-h-10 rounded-xl border border-white/20 bg-white/[0.06] px-3 py-1.5 text-sm font-semibold text-white" data-testid="location-preflight-retry">Coba periksa lagi</button>}
  </div>;
}
