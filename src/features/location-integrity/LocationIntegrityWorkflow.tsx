import { useEffect, useRef, useState } from 'react';

/** Wire statuses accepted from the server's non-production location-integrity contract. */
export type LocationIntegrityStatus =
  | 'NORMAL_SIGNAL'
  | 'MOCK_DETECTED'
  | 'SUSPICIOUS'
  | 'SIGNAL_UNAVAILABLE';

export type LocationIntegritySource = 'PWA_BROWSER' | 'ANDROID_NATIVE' | 'UNAVAILABLE';

/** This UI model deliberately contains no coordinates, device IDs, risk score, or decision. */
export interface LocationIntegrityAssessment {
  schemaVersion: 'location-integrity/v2';
  assessmentId: string;
  assessmentVersion: number;
  previousAssessmentId: string | null;
  status: LocationIntegrityStatus;
  source: LocationIntegritySource;
  capturedAt: string | null;
  assessedAt: string;
  reasonCodes: string[];
  limitations: string[];
  quality?: 'GOOD' | 'POOR' | 'UNAVAILABLE';
  freshness?: 'FRESH' | 'STALE' | 'UNAVAILABLE';
}

export interface LocationIntegrityAssessmentRequest {
  workflowId: string;
  purpose: 'INITIAL' | 'RECHECK';
  previousAssessmentId?: string;
}

export interface UserExplanationRequest {
  workflowId: string;
  assessmentId: string;
  explanation: string;
}

export interface VerificationActionResponse {
  recorded: true;
  responseId: string;
  assessmentId: string;
  action: 'PROVIDE_EXPLANATION' | 'REQUEST_ALTERNATIVE_VERIFICATION' | 'CONTINUE_WITH_REVIEW';
  /** Contractually false: user context must not modify technical evidence or risk. */
  technicalEvidenceChanged: false;
  riskChanged: false;
  nextStep: 'HUMAN_REVIEW' | 'ALTERNATIVE_VERIFICATION' | 'CONTINUE';
  message: string;
}

/** The parent application supplies a server-backed adapter; this component never fetches or stores GPS. */
export interface LocationIntegrityApiAdapter {
  assess(input: LocationIntegrityAssessmentRequest): Promise<LocationIntegrityAssessment>;
  submitExplanation(input: UserExplanationRequest): Promise<VerificationActionResponse>;
  requestAlternativeVerification(input: {
    workflowId: string;
    assessmentId: string;
  }): Promise<VerificationActionResponse>;
  continueWithReview?(workflowId: string, assessment: LocationIntegrityAssessment): Promise<VerificationActionResponse>;
}

export type LocationIntegrityApiErrorCode = 'SESSION_EXPIRED' | 'UNAVAILABLE' | 'INVALID_RESPONSE' | 'FORBIDDEN' | 'UNKNOWN';

export class LocationIntegrityApiError extends Error {
  constructor(readonly code: LocationIntegrityApiErrorCode, message: string) {
    super(message);
    this.name = 'LocationIntegrityApiError';
  }
}

export class LocationIntegrityContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocationIntegrityContractError';
  }
}

const STATUSES = new Set<LocationIntegrityStatus>([
  'NORMAL_SIGNAL', 'MOCK_DETECTED', 'SUSPICIOUS', 'SIGNAL_UNAVAILABLE'
]);

/** Validate untrusted transport data before showing it. Unknown/malformed results remain inconclusive. */
export function parseLocationIntegrityAssessment(value: unknown): LocationIntegrityAssessment {
  if (!value || typeof value !== 'object') throw new LocationIntegrityContractError('Respons pemeriksaan tidak lengkap.');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== 'location-integrity/v2') throw new LocationIntegrityContractError('Versi kontrak pemeriksaan tidak didukung.');
  if (typeof row.assessmentId !== 'string' || !row.assessmentId.trim()) throw new LocationIntegrityContractError('ID pemeriksaan dari server tidak tersedia.');
  if (!Number.isInteger(row.assessmentVersion) || Number(row.assessmentVersion) < 1) throw new LocationIntegrityContractError('Versi pemeriksaan dari server tidak valid.');
  if (row.previousAssessmentId !== null && typeof row.previousAssessmentId !== 'string') throw new LocationIntegrityContractError('Riwayat pemeriksaan tidak valid.');
  if (typeof row.status !== 'string' || !STATUSES.has(row.status as LocationIntegrityStatus)) throw new LocationIntegrityContractError('Status pemeriksaan tidak dikenal.');
  if (row.source !== 'PWA_BROWSER' && row.source !== 'ANDROID_NATIVE' && row.source !== 'UNAVAILABLE') throw new LocationIntegrityContractError('Sumber pemeriksaan tidak dikenal.');
  if (row.status === 'NORMAL_SIGNAL' && row.source !== 'ANDROID_NATIVE') throw new LocationIntegrityContractError('Sumber ini tidak dapat menyatakan bahwa tidak ada mock signal.');
  if (row.capturedAt !== null && typeof row.capturedAt !== 'string') throw new LocationIntegrityContractError('Waktu pengambilan sinyal tidak valid.');
  if (typeof row.assessedAt !== 'string' || !Array.isArray(row.reasonCodes) || !row.reasonCodes.every((item) => typeof item === 'string') || !Array.isArray(row.limitations) || !row.limitations.every((item) => typeof item === 'string')) {
    throw new LocationIntegrityContractError('Rincian pemeriksaan tidak lengkap.');
  }
  return {
    schemaVersion: 'location-integrity/v2',
    assessmentId: row.assessmentId,
    assessmentVersion: Number(row.assessmentVersion),
    previousAssessmentId: row.previousAssessmentId as string | null,
    status: row.status as LocationIntegrityStatus,
    source: row.source as LocationIntegritySource,
    capturedAt: row.capturedAt as string | null,
    assessedAt: row.assessedAt,
    reasonCodes: [...row.reasonCodes] as string[],
    limitations: [...row.limitations] as string[],
    ...(row.quality === 'GOOD' || row.quality === 'POOR' || row.quality === 'UNAVAILABLE' ? { quality: row.quality } : {}),
    ...(row.freshness === 'FRESH' || row.freshness === 'STALE' || row.freshness === 'UNAVAILABLE' ? { freshness: row.freshness } : {})
  };
}

export async function performLocationRecheck(
  api: LocationIntegrityApiAdapter,
  workflowId: string,
  previous: LocationIntegrityAssessment
): Promise<LocationIntegrityAssessment> {
  const next = parseLocationIntegrityAssessment(await api.assess({
    workflowId,
    purpose: 'RECHECK',
    previousAssessmentId: previous.assessmentId
  }));
  if (next.previousAssessmentId !== previous.assessmentId || next.assessmentVersion <= previous.assessmentVersion || next.assessmentId === previous.assessmentId) {
    throw new LocationIntegrityContractError('Pemeriksaan ulang tidak terikat ke versi sebelumnya.');
  }
  return next;
}

export async function submitLocationExplanation(
  api: LocationIntegrityApiAdapter,
  workflowId: string,
  assessment: LocationIntegrityAssessment,
  explanation: string
): Promise<VerificationActionResponse> {
  const clean = explanation.trim();
  if (clean.length < 5 || clean.length > 1000) throw new LocationIntegrityContractError('Penjelasan harus berisi 5 sampai 1.000 karakter.');
  const response = await api.submitExplanation({ workflowId, assessmentId: assessment.assessmentId, explanation: clean });
  if (response.recorded !== true || response.assessmentId !== assessment.assessmentId || response.action !== 'PROVIDE_EXPLANATION' || response.technicalEvidenceChanged !== false || response.riskChanged !== false) {
    throw new LocationIntegrityContractError('Server tidak mengonfirmasi bahwa penjelasan dicatat terpisah dari sinyal teknis.');
  }
  return response;
}

export async function requestLocationAlternative(
  api: LocationIntegrityApiAdapter,
  workflowId: string,
  assessment: LocationIntegrityAssessment
): Promise<VerificationActionResponse> {
  const response = await api.requestAlternativeVerification({ workflowId, assessmentId: assessment.assessmentId });
  if (response.recorded !== true || response.assessmentId !== assessment.assessmentId || response.action !== 'REQUEST_ALTERNATIVE_VERIFICATION' || response.technicalEvidenceChanged !== false || response.riskChanged !== false) {
    throw new LocationIntegrityContractError('Server tidak mengonfirmasi permintaan verifikasi alternatif.');
  }
  return response;
}

type WorkflowState =
  | { kind: 'loading' }
  | { kind: 'inconclusive'; message: string }
  | { kind: 'session-expired' }
  | { kind: 'error'; message: string }
  | { kind: 'assessment'; assessment: LocationIntegrityAssessment; busy: 'recheck' | 'explanation' | 'alternative' | 'continue' | null; message: string | null; explanationOpen: boolean };

function errorState(error: unknown): WorkflowState {
  if (error instanceof LocationIntegrityApiError && error.code === 'SESSION_EXPIRED') return { kind: 'session-expired' };
  if (error instanceof LocationIntegrityContractError || error instanceof LocationIntegrityApiError && error.code === 'INVALID_RESPONSE') {
    return { kind: 'inconclusive', message: error.message || 'Respons pemeriksaan tidak dapat dipastikan.' };
  }
  return { kind: 'error', message: error instanceof Error ? error.message : 'Pemeriksaan tidak dapat diselesaikan.' };
}

function assessmentState(value: unknown): WorkflowState {
  try {
    return { kind: 'assessment', assessment: parseLocationIntegrityAssessment(value), busy: null, message: null, explanationOpen: false };
  } catch (error) {
    return errorState(error);
  }
}

function statusCopy(status: LocationIntegrityStatus): { title: string; message: string; tone: string } {
  switch (status) {
    case 'NORMAL_SIGNAL': return {
      title: 'Tidak ada mock flag yang dilaporkan',
      message: 'Pemeriksaan yang tersedia tidak melaporkan indikator mock-location. Ini belum membuktikan lokasi fisik.',
      tone: 'border-sky-500/40 bg-sky-500/10 text-sky-100'
    };
    case 'MOCK_DETECTED': return {
      title: 'Perangkat melaporkan indikator mock-location',
      message: 'Sinyal platform ini belum membuktikan penyalahgunaan. Anda dapat memeriksa ulang, memberi penjelasan, atau meminta verifikasi alternatif.',
      tone: 'border-amber-500/40 bg-amber-500/10 text-amber-100'
    };
    case 'SUSPICIOUS': return {
      title: 'Kualitas atau kebaruan lokasi perlu diperiksa',
      message: 'Akurasi atau waktu lokasi belum memenuhi kriteria pemeriksaan. Kondisi ini bukan bukti Fake GPS dan bukan penilaian terhadap pelapor.',
      tone: 'border-amber-500/40 bg-amber-500/10 text-amber-100'
    };
    case 'SIGNAL_UNAVAILABLE': return {
      title: 'Pemeriksaan lokasi tidak tersedia',
      message: 'Perangkat atau sumber lokasi tidak memberikan sinyal yang dapat dinilai. Tidak tersedianya sinyal tidak dianggap sebagai sinyal normal.',
      tone: 'border-slate-500/40 bg-slate-500/10 text-slate-100'
    };
  }
}

export interface LocationIntegrityWorkflowProps {
  workflowId: string;
  api: LocationIntegrityApiAdapter;
  initialAssessment?: LocationIntegrityAssessment | null;
  onContinue: (assessment: LocationIntegrityAssessment) => void;
  onSignIn?: () => void;
}

/** Isolated citizen-facing workflow. It holds only server assessment IDs and user-entered context in memory. */
export function LocationIntegrityWorkflow({ workflowId, api, initialAssessment = null, onContinue, onSignIn }: LocationIntegrityWorkflowProps) {
  const [state, setState] = useState<WorkflowState>(() => initialAssessment
    ? assessmentState(initialAssessment)
    : { kind: 'loading' });
  const [explanation, setExplanation] = useState('');
  const requestGeneration = useRef(0);

  useEffect(() => {
    const generation = ++requestGeneration.current;
    if (initialAssessment) {
      setState(assessmentState(initialAssessment));
      return;
    }
    setState({ kind: 'loading' });
    api.assess({ workflowId, purpose: 'INITIAL' })
      .then((result) => {
        if (requestGeneration.current !== generation) return;
        setState({ kind: 'assessment', assessment: parseLocationIntegrityAssessment(result), busy: null, message: null, explanationOpen: false });
      })
      .catch((error: unknown) => {
        if (requestGeneration.current === generation) setState(errorState(error));
      });
    return () => { requestGeneration.current++; };
  }, [api, workflowId, initialAssessment]);

  const retryInitial = async () => {
    const generation = ++requestGeneration.current;
    setState({ kind: 'loading' });
    try {
      const assessment = parseLocationIntegrityAssessment(await api.assess({ workflowId, purpose: 'INITIAL' }));
      if (requestGeneration.current === generation) setState({ kind: 'assessment', assessment, busy: null, message: null, explanationOpen: false });
    } catch (error) {
      if (requestGeneration.current === generation) setState(errorState(error));
    }
  };

  const recheck = async () => {
    if (state.kind !== 'assessment' || state.busy) return;
    const previous = state.assessment;
    setState({ ...state, busy: 'recheck', message: null });
    try {
      const next = await performLocationRecheck(api, workflowId, previous);
      setState({ kind: 'assessment', assessment: next, busy: null, message: 'Pemeriksaan baru tercatat dan ditautkan ke pemeriksaan sebelumnya.', explanationOpen: false });
      setExplanation('');
    } catch (error) {
      const mapped = errorState(error);
      setState(mapped.kind === 'error' ? { kind: 'assessment', assessment: previous, busy: null, message: mapped.message, explanationOpen: false } : mapped);
    }
  };

  const sendExplanation = async () => {
    if (state.kind !== 'assessment' || state.busy) return;
    const previous = state;
    setState({ ...state, busy: 'explanation', message: null });
    try {
      const response = await submitLocationExplanation(api, workflowId, previous.assessment, explanation);
      setState({ ...previous, busy: null, message: response.message || 'Penjelasan dicatat sebagai konteks Anda. Hasil sinyal dan risiko tidak berubah.', explanationOpen: false });
      setExplanation('');
    } catch (error) {
      const mapped = errorState(error);
      setState(mapped.kind === 'error' ? { ...previous, busy: null, message: mapped.message } : mapped);
    }
  };

  const alternative = async () => {
    if (state.kind !== 'assessment' || state.busy) return;
    const previous = state;
    setState({ ...state, busy: 'alternative', message: null });
    try {
      const response = await requestLocationAlternative(api, workflowId, previous.assessment);
      setState({ ...previous, busy: null, message: response.message, explanationOpen: false });
    } catch (error) {
      const mapped = errorState(error);
      setState(mapped.kind === 'error' ? { ...previous, busy: null, message: mapped.message } : mapped);
    }
  };

  const continueWithReview = async () => {
    if (state.kind !== 'assessment' || state.busy) return;
    const previous = state;
    setState({ ...state, busy: 'continue', message: null });
    try {
      const response = api.continueWithReview ? await api.continueWithReview(workflowId, previous.assessment) : null;
      setState({ ...previous, busy: null, message: response?.message || 'Pemeriksaan diteruskan sesuai alur PINN. Sinyal ini bukan penilaian terhadap pelapor.' });
      onContinue(previous.assessment);
    } catch (error) {
      const mapped = errorState(error);
      setState(mapped.kind === 'error' ? { ...previous, busy: null, message: mapped.message } : mapped);
    }
  };

  return <section aria-labelledby="location-integrity-title" className="rounded-2xl border border-white/10 bg-slate-950/70 p-4 text-slate-100" data-testid="location-integrity-workflow">
    <h2 id="location-integrity-title" className="text-lg font-semibold">Pemeriksaan integritas lokasi</h2>
    <p className="mt-1 text-sm text-slate-300">Pemeriksaan ini menilai sinyal yang tersedia. Hasilnya tidak membuktikan lokasi fisik dan tidak otomatis menolak pengajuan.</p>

    {state.kind === 'loading' && <p role="status" aria-live="polite" className="mt-3">Memeriksa sinyal lokasi…</p>}
    {state.kind === 'session-expired' && <div className="mt-3 space-y-2" role="alert"><p>Sesi Anda telah berakhir. Masuk kembali untuk melanjutkan pemeriksaan.</p>{onSignIn ? <button type="button" onClick={onSignIn} className="rounded-lg border px-3 py-2">Masuk kembali</button> : <button type="button" onClick={() => void retryInitial()} className="rounded-lg border px-3 py-2">Coba lagi</button>}</div>}
    {state.kind === 'error' && <div className="mt-3 space-y-2"><p role="alert">{state.message}</p><button type="button" onClick={() => void retryInitial()} className="rounded-lg border px-3 py-2">Coba lagi</button></div>}
    {state.kind === 'inconclusive' && <div className="mt-3 space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3" role="status" aria-live="polite"><h3 className="font-semibold">Hasil pemeriksaan belum dapat ditentukan</h3><p>{state.message}</p><p>Respons yang tidak dikenal tidak dianggap sebagai sinyal normal.</p><button type="button" onClick={() => void retryInitial()} className="rounded-lg border px-3 py-2">Periksa ulang</button></div>}

    {state.kind === 'assessment' && (() => {
      const copy = statusCopy(state.assessment.status);
      const pending = state.busy !== null;
      return <>
        <div className={`mt-3 rounded-xl border p-3 ${copy.tone}`} role="status" aria-live="polite" data-status={state.assessment.status}>
          <h3 className="font-semibold">{state.assessment.quality === 'POOR' ? 'Akurasi lokasi rendah' : state.assessment.freshness === 'STALE' ? 'Waktu lokasi sudah lama' : copy.title}</h3>
          <p className="mt-1 text-sm">{copy.message}</p>
          <p className="mt-2 text-xs">Sumber: {state.assessment.source} · pemeriksaan versi {state.assessment.assessmentVersion}</p>
          {state.assessment.reasonCodes.length > 0 && <p className="mt-1 text-xs">Keterangan: {state.assessment.reasonCodes.join(', ')}</p>}
          {state.assessment.limitations.map((item) => <p className="mt-1 text-xs" key={item}>Batas pemeriksaan: {item}</p>)}
        </div>
        {state.message && <p className="mt-2" role="status" aria-live="polite">{state.message}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => void continueWithReview()} className="rounded-lg border px-3 py-2" disabled={pending}>{state.busy === 'continue' ? 'Meneruskan…' : state.assessment.status === 'NORMAL_SIGNAL' ? 'Lanjutkan' : 'Lanjutkan dengan pemeriksaan'}</button>
          {state.assessment.status !== 'NORMAL_SIGNAL' && <button type="button" onClick={() => void recheck()} className="rounded-lg border px-3 py-2" disabled={pending}>{state.busy === 'recheck' ? 'Memeriksa ulang…' : 'Periksa ulang'}</button>}
          {state.assessment.status !== 'NORMAL_SIGNAL' && <button type="button" onClick={() => setState({ ...state, explanationOpen: !state.explanationOpen })} className="rounded-lg border px-3 py-2" disabled={pending}>Berikan penjelasan</button>}
          {state.assessment.status !== 'NORMAL_SIGNAL' && <button type="button" onClick={() => void alternative()} className="rounded-lg border px-3 py-2" disabled={pending}>{state.busy === 'alternative' ? 'Meminta…' : 'Verifikasi alternatif'}</button>}
        </div>
        {state.explanationOpen && <form className="mt-3 space-y-2" onSubmit={(event) => { event.preventDefault(); void sendExplanation(); }}>
          <label htmlFor="location-integrity-explanation" className="block text-sm font-medium">Penjelasan Anda (opsional)</label>
          <textarea id="location-integrity-explanation" value={explanation} onChange={(event) => setExplanation(event.target.value)} maxLength={1000} rows={4} aria-describedby="location-integrity-explanation-help" className="w-full rounded-lg border border-white/20 bg-slate-900 p-2" />
          <p id="location-integrity-explanation-help" className="text-xs text-slate-300">Penjelasan disimpan terpisah sebagai konteks pengguna. Penjelasan tidak mengubah sinyal teknis atau penilaian risiko.</p>
          <button type="submit" disabled={pending || explanation.trim().length < 5} className="rounded-lg border px-3 py-2">{state.busy === 'explanation' ? 'Mengirim…' : 'Kirim penjelasan'}</button>
        </form>}
        {pending && <p role="status" aria-live="polite" className="mt-2">Permintaan sedang diproses…</p>}
      </>;
    })()}
  </section>;
}
