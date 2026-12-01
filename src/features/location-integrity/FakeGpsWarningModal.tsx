import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type { CitizenLocationIntegritySummary } from '../roles/submitReport';
import { wib } from './LocationIntegrityStatusNotice';

const NOTICE_STORAGE_KEY = 'pavement-pinn:location-integrity-notices:v1';
const NOTICE_EVENT = 'pavement-pinn:location-integrity-notice';

/** `assessedAt` is the server's assessment time; absent in notices queued before it existed. */
interface PendingNotice { id: string; kind: 'MOCK_DETECTED' | 'SIGNAL_UNAVAILABLE'; assessmentVersion: number; reasonCodes: string[]; assessedAt?: string | null }

/** Only a parseable server timestamp is kept; anything else shows as "waktu tidak tersedia". */
function serverTime(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}
interface NoticeQueueState { pending: PendingNotice[]; dismissedIds: string[] }

const REASON_LABELS: Record<string, string> = {
  LOCATION_MOCK_REPORTED: 'Assessment server mencatat indikator mock-location.',
  PLATFORM_MOCK_FLAG_REPORTED: 'Flag mock-location dilaporkan oleh platform.',
  NATIVE_MOCK_FLAG_DETECTED: 'Flag mock-location Android dilaporkan terdeteksi.'
};

/** A server-issued assessment identity is required. Client-side heuristics cannot open this warning. */
export function shouldShowFakeGpsWarning(assessment: CitizenLocationIntegritySummary | null | undefined): boolean {
  return assessment?.status === 'MOCK_DETECTED'
    && typeof assessment.assessmentId === 'string'
    && assessment.assessmentId.trim().length > 0
    && Number.isInteger(assessment.assessmentVersion)
    && Number(assessment.assessmentVersion) > 0
    && Array.isArray(assessment.reasonCodes)
    && assessment.reasonCodes.some((code) => Object.hasOwn(REASON_LABELS, code));
}

function readQueueState(): NoticeQueueState {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(NOTICE_STORAGE_KEY) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { pending: [], dismissedIds: [] };
    const state = value as Partial<NoticeQueueState>;
    const pending = Array.isArray(state.pending) ? state.pending.filter((item): item is PendingNotice => !!item
      && typeof item === 'object'
      && typeof item.id === 'string'
      && (item.kind === 'MOCK_DETECTED' || item.kind === 'SIGNAL_UNAVAILABLE')
      && Number.isInteger(item.assessmentVersion)
      && Array.isArray(item.reasonCodes)
      && item.reasonCodes.every((code) => typeof code === 'string')).map((item) => ({ ...item, assessedAt: serverTime(item.assessedAt) })) : [];
    const dismissedIds = Array.isArray(state.dismissedIds) ? state.dismissedIds.filter((id): id is string => typeof id === 'string') : [];
    return { pending, dismissedIds };
  } catch { return { pending: [], dismissedIds: [] }; }
}

function writeQueueState(state: NoticeQueueState): void {
  try { sessionStorage.setItem(NOTICE_STORAGE_KEY, JSON.stringify(state)); } catch { /* The mounted app host still handles the in-memory event. */ }
}

/** Queue once per server assessment. The AppShell host survives client-side navigation. */
export function enqueueFakeGpsWarning(assessment: CitizenLocationIntegritySummary | null | undefined): void {
  if (!shouldShowFakeGpsWarning(assessment) || typeof window === 'undefined') return;
  const notice: PendingNotice = {
    id: assessment.assessmentId!,
    kind: 'MOCK_DETECTED',
    assessmentVersion: assessment.assessmentVersion!,
    reasonCodes: assessment.reasonCodes.filter((code) => typeof code === 'string'),
    assessedAt: serverTime(assessment.assessedAt)
  };
  const state = readQueueState();
  if (state.pending.some((item) => item.id === notice.id) || state.dismissedIds.includes(notice.id)) return;
  writeQueueState({ ...state, pending: [...state.pending, notice] });
  window.dispatchEvent(new CustomEvent(NOTICE_EVENT));
}

export function FakeGpsWarningModal({
  notice,
  onDismiss,
  allowUnavailableNotice = false
}: {
  notice: PendingNotice | null;
  onDismiss: (id: string) => void;
  /** Type B is shown only when an explicit product policy opts in. */
  allowUnavailableNotice?: boolean;
}) {
  const dismissRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!notice) return;
    dismissRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss(notice.id);
      if (event.key === 'Tab') {
        event.preventDefault();
        dismissRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [notice, onDismiss]);

  if (!notice || (notice.kind === 'SIGNAL_UNAVAILABLE' && !allowUnavailableNotice)) return null;
  const isMock = notice.kind === 'MOCK_DETECTED';
  const detectedAt = serverTime(notice.assessedAt);
  const evidence = isMock ? notice.reasonCodes.map((code) => REASON_LABELS[code] ?? `Kode evidence server: ${code}`) : [];

  const modal = <div className="fixed inset-0 z-[5000] flex items-center justify-center overflow-y-auto bg-black/[0.78] p-4 backdrop-blur-sm sm:p-6" data-testid="fake-gps-warning-overlay">
    <section
      aria-labelledby="fake-gps-warning-title"
      aria-describedby="fake-gps-warning-message"
      aria-modal="true"
      className={`my-auto w-full max-w-xl rounded-3xl border bg-[#202124] p-5 text-white shadow-2xl sm:p-8 ${isMock ? 'border-amber-400/80' : 'border-slate-500/70'}`}
      data-testid="fake-gps-warning-dialog"
      role="alertdialog"
    >
      <div className={`mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full sm:mb-4 sm:h-16 sm:w-16 ${isMock ? 'bg-amber-400/15 text-amber-300' : 'bg-slate-400/10 text-slate-300'}`}>
        {isMock ? <ShieldAlert aria-hidden="true" className="h-7 w-7 text-amber-300 sm:h-8 sm:w-8" /> : <ShieldCheck aria-hidden="true" className="h-7 w-7 text-slate-300 sm:h-8 sm:w-8" />}
      </div>
      <h2 id="fake-gps-warning-title" className={`text-center text-xl font-bold sm:text-2xl ${isMock ? 'text-amber-300' : 'text-white'}`}>
        {isMock ? 'Peringatan Integritas Lokasi' : 'Verifikasi Lokasi'}
      </h2>
      <p id="fake-gps-warning-message" className="mx-auto mt-3 max-w-xl text-center text-sm leading-6 text-slate-100 sm:text-base">
        {isMock
          ? 'Sistem mendeteksi indikasi manipulasi lokasi GPS pada perangkat Anda. Laporan memerlukan pemeriksaan lebih lanjut.'
          : 'Perangkat belum memberikan sinyal yang cukup untuk menyelesaikan pemeriksaan integritas lokasi. Kondisi ini tidak berarti GPS dimanipulasi.'}
      </p>
      <div className="mt-5 rounded-2xl bg-white/[0.06] p-4 sm:mt-6 sm:p-5">
        <h3 className={`font-semibold ${isMock ? 'text-amber-300' : 'text-slate-200'}`}>{isMock ? 'Tindak lanjut' : 'Informasi pemeriksaan'}</h3>
        {isMock ? <>
          {evidence.length > 0
            ? <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-6 text-slate-100">{evidence.map((item, index) => <li key={`${notice.id}-${index}`}>{item}</li>)}</ul>
            : <p className="mt-2 text-sm leading-6 text-slate-100">Sistem mencatat indikator lokasi yang perlu diperiksa lebih lanjut.</p>}
          <p className="mt-3 text-xs leading-5 text-slate-400">Sinyal ini bukan keputusan bahwa laporan tidak valid dan bukan bukti bahwa lokasi fisik telah diverifikasi. Laporan tidak otomatis ditolak dan tingkat bahaya jalan tidak berubah.</p>
        </> : <p className="mt-2 text-sm leading-6 text-slate-100">Anda tetap dapat melanjutkan pelaporan sesuai prosedur. Sinyal yang tidak tersedia bukan bukti manipulasi lokasi.</p>}
        <p className="mt-3 border-t border-white/10 pt-3 text-xs leading-5 text-slate-300" data-testid="fake-gps-warning-time">
          Waktu deteksi: <time {...(detectedAt ? { dateTime: detectedAt } : {})}>{wib(detectedAt)}</time>
        </p>
      </div>
      <button
        ref={dismissRef}
        autoFocus
        className={`mt-5 min-h-12 w-full rounded-xl px-5 py-3 font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 sm:mt-6 ${isMock ? 'bg-amber-400 text-slate-950 hover:bg-amber-300 focus-visible:outline-amber-200' : 'bg-slate-600 text-white hover:bg-slate-500 focus-visible:outline-slate-300'}`}
        data-testid="fake-gps-warning-dismiss"
        onClick={() => onDismiss(notice.id)}
        type="button"
      >Saya Mengerti</button>
    </section>
  </div>;
  return typeof document === 'undefined' ? modal : createPortal(modal, document.body);
}

/** One app-level host keeps an important notice alive across route changes and avoids per-render repeats. */
export function LocationIntegrityNoticeHost() {
  const [queue, setQueue] = useState<PendingNotice[]>(() => readQueueState().pending);
  useEffect(() => {
    const sync = () => setQueue(readQueueState().pending);
    window.addEventListener(NOTICE_EVENT, sync);
    window.addEventListener('storage', sync);
    sync();
    return () => {
      window.removeEventListener(NOTICE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  const active = queue[0] ?? null;
  const dismiss = (id: string) => {
    const state = readQueueState();
    const next = state.pending.filter((item) => item.id !== id);
    writeQueueState({ pending: next, dismissedIds: [...new Set([...state.dismissedIds, id])] });
    setQueue(next);
  };
  return <FakeGpsWarningModal notice={active} onDismiss={dismiss} />;
}
