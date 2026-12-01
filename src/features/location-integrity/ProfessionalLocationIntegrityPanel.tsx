import type { V5Case, V5Role } from '../../domain/v5/model';
import type { V5LocationIntegrityP1Record } from '../../domain/v5/locationIntegrityP1';
import { P1AssessmentReview, type P1AssessmentReviewProps } from './P1AssessmentReview';

type EvidenceRow = { id: string; kind: string; receivedAt?: string; unavailable?: boolean };
type WorkflowRow = { kind: string; at: string; assessmentId?: string; assessmentVersion?: number; status?: string; quality?: string; freshness?: string; previousAssessmentId?: string | null; action?: string; explanation?: string; note?: string };
type AuditEvent = { seq: number; type: string; actor: { role: string }; server_received_at: string; payload: Record<string, unknown> };

export interface ProfessionalLocationIntegrityPanelProps {
  caseData: V5Case;
  role: V5Role | null;
  integrity?: V5Case['locationIntegrity'] | null;
  risk?: V5Case['locationRiskAssessment'] | null;
  fingerprint?: V5Case['browserDeviceIntelligence'] | null;
  samples?: V5Case['locationSamples'] | null;
  evidence: EvidenceRow[];
  workflow: WorkflowRow[];
  events?: AuditEvent[];
  eventChainValid?: boolean;
  assessments: NonNullable<V5Case['riskAssessments']>;
  reviewHistory: NonNullable<V5Case['fraudReview']>['history'];
  action: string;
  setAction: (value: string) => void;
  note: string;
  setNote: (value: string) => void;
  actionBusy: boolean;
  actionMessage: string;
  onSubmitAction: () => void;
  detailError?: string | null;
  /** Normalized P1 assessment bound to this report (same id the citizen saw). */
  p1?: V5LocationIntegrityP1Record | null;
  p1ActionBusy?: boolean;
  p1ActionMessage?: string;
  onP1Action?: P1AssessmentReviewProps['onAction'];
}

const statusLabels: Record<string, string> = {
  NORMAL_SIGNAL: 'Tidak ada mock flag yang dilaporkan',
  MOCK_DETECTED: 'Indikator mock dilaporkan',
  SUSPICIOUS: 'Perlu pemeriksaan',
  SIGNAL_UNAVAILABLE: 'Sinyal tidak tersedia'
};

function when(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Waktu tidak tersedia';
  return new Date(value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' }) + ' WIB';
}

function Indicator({ title, status, detail, emphasis = 'neutral' }: { title: string; status: string; detail: string; emphasis?: 'neutral' | 'review' | 'alert' }) {
  const tone = emphasis === 'alert' ? 'border-rose-400/40 bg-rose-950/30' : emphasis === 'review' ? 'border-amber-300/40 bg-amber-950/20' : 'border-white/10 bg-[#242629]';
  return <article className={`min-w-0 rounded-xl border p-4 ${tone}`}>
    <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">{title}</p>
    <p className="mt-2 break-words font-semibold text-white">{status}</p>
    <p className="mt-1 break-words text-sm leading-5 text-slate-300">{detail}</p>
  </article>;
}

export function ProfessionalLocationIntegrityPanel(props: ProfessionalLocationIntegrityPanelProps) {
  const { caseData, role, integrity, risk, fingerprint, samples, evidence, workflow, events, eventChainValid, assessments, reviewHistory, action, setAction, note, setNote, actionBusy, actionMessage, onSubmitAction, detailError, p1, p1ActionBusy, p1ActionMessage, onP1Action } = props;
  const latestAssessment = [...workflow].reverse().find((item) => item.kind === 'ASSESSMENT' && item.assessmentId && Number.isInteger(item.assessmentVersion));
  const latestUpdatedAt = events?.at(-1)?.server_received_at ?? caseData.createdAt;
  const overallStatus = integrity?.status ?? 'SIGNAL_UNAVAILABLE';
  const reasons = new Set([...(integrity?.reasonCodes ?? integrity?.signals ?? []), ...(risk?.reasons.map((item) => item.code) ?? [])]);
  const history: { at: string; title: string; detail: string }[] = [];

  for (const item of evidence) if (item.receivedAt) history.push({ at: item.receivedAt, title: 'Bukti diterima', detail: `${item.kind}${item.unavailable ? ' · berkas tidak tersedia' : ''}` });
  for (const item of workflow) {
    const title = item.kind === 'ASSESSMENT'
      ? item.previousAssessmentId ? 'Pemeriksaan lokasi diperbarui' : 'Assessment lokasi dibuat'
      : item.kind === 'REVIEWER_ACTION' ? 'Tindakan reviewer' : item.action === 'PROVIDE_EXPLANATION' ? 'Penjelasan warga' : 'Respons verifikasi';
    const detail = item.kind === 'ASSESSMENT'
      ? `${statusLabels[item.status ?? ''] ?? item.status ?? 'Status tidak tersedia'} · kualitas ${item.quality ?? 'tidak tersedia'} · kebaruan ${item.freshness ?? 'tidak tersedia'}`
      : `${item.action ?? 'Respons dicatat'}${item.explanation ? ` · ${item.explanation}` : ''}${item.note ? ` · ${item.note}` : ''}`;
    history.push({ at: item.at, title, detail });
  }
  history.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const nativeStatus = integrity?.adapterSource !== 'ANDROID_NATIVE'
    ? 'Sinyal native tidak tersedia'
    : integrity.mockDetected === true ? 'Flag mock dilaporkan' : integrity.mockDetected === false ? 'Flag tidak dilaporkan' : 'Status belum tersedia';
  const deviceSignal = fingerprint?.signals.deviceConsistency;

  return <section aria-label="Location Integrity" data-testid="v5-location-integrity-review" className="mt-6 overflow-hidden rounded-2xl border border-slate-700 bg-[#181a1d] text-slate-100">
    <header className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-700 px-5 py-5 sm:px-6">
      <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-amber-300">Pemeriksaan investigasi</p><h3 className="mt-1 text-xl font-bold">Location Integrity</h3><p className="mt-1 text-sm text-slate-400">Informasi pendukung reviewer. Tidak memutuskan penerimaan laporan atau tingkat bahaya.</p></div>
      <span className="rounded-full border border-amber-300/40 bg-amber-300/10 px-3 py-1 text-xs font-semibold text-amber-200">SHADOW · REVIEW ONLY</span>
    </header>

    <div className="grid grid-cols-2 gap-px bg-slate-700 sm:grid-cols-3 xl:grid-cols-5" data-testid="location-integrity-case-header">
      <div className="bg-[#202226] p-4"><p className="text-xs text-slate-400">Case ID</p><p className="mt-1 break-all font-semibold text-white">{caseData.publicCode}</p></div>
      <div className="bg-[#202226] p-4"><p className="text-xs text-slate-400">Assessment version</p><p className="mt-1 font-semibold text-white">{p1 ? `P1 v${p1.current.assessmentVersion}` : latestAssessment?.assessmentVersion ?? 'Belum tersedia'}</p></div>
      <div className="bg-[#202226] p-4"><p className="text-xs text-slate-400">Integrity status (P1)</p><p className="mt-1 font-semibold text-white" data-testid="location-integrity-header-status">{p1 ? p1.current.detectionStatus : 'Tidak tersedia'}</p><p className="text-xs text-slate-400">Mock native: {statusLabels[overallStatus] ?? 'Tidak tersedia'}</p></div>
      <div className="bg-[#202226] p-4"><p className="text-xs text-slate-400">Pembaruan terakhir</p><p className="mt-1 break-words text-sm text-white">{when(latestUpdatedAt)}</p></div>
      <div className="col-span-2 bg-[#202226] p-4 sm:col-span-1"><p className="text-xs text-slate-400">Reviewer</p><p className="mt-1 font-semibold text-white">{role ?? 'Tidak diketahui'}</p><p className="text-xs text-slate-400">Penugasan khusus tidak tersedia pada record</p></div>
    </div>

    <div className="space-y-6 p-5 sm:p-6">
      <section aria-labelledby="li-summary-title">
        <div className="mb-3 flex flex-wrap items-end justify-between gap-2"><div><h4 id="li-summary-title" className="text-base font-bold">Ringkasan integritas lokasi</h4><p className="text-sm text-slate-400">Status, ketersediaan sumber dan hasil shadow engine.</p></div><span className="text-xs text-slate-400">Diperiksa {integrity?.evaluatedAt ? when(integrity.evaluatedAt) : 'belum tersedia'}</span></div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <Indicator title="Sinyal mock native & kualitas" status={statusLabels[overallStatus] ?? 'Tidak tersedia'} detail={integrity?.signalTrustLevel === 'UNVERIFIED_CLIENT_CLAIM' ? 'Klaim browser tidak membuktikan lokasi fisik.' : integrity?.limitations?.[0] ?? 'Status berasal dari assessment server.'} emphasis={overallStatus === 'MOCK_DETECTED' ? 'review' : 'neutral'} />
          <Indicator title="Sinyal GPS browser" status={samples ? `${samples.samples.length} sampel tersedia` : 'Sampel tidak tersedia'} detail="Koordinat dan sensor browser tetap merupakan klaim client; format dan urutan divalidasi server." />
          <Indicator title="Verifikasi Android native" status={nativeStatus} detail="PWA tidak dapat memanggil Android Location.isMock(). Status ini bukan bukti GPS asli." emphasis={integrity?.mockDetected === true ? 'review' : 'neutral'} />
          <Indicator title="Fingerprint provider" status={fingerprint?.status ?? 'Tidak tersedia'} detail={fingerprint?.verified ? `Event diverifikasi server · ${fingerprint.observedAt ? when(fingerprint.observedAt) : 'waktu tidak tersedia'}` : 'Provider tidak terverifikasi/tersedia; laporan tetap berjalan.'} emphasis={fingerprint?.status === 'INVALID' ? 'review' : 'neutral'} />
          <Indicator title="Shadow risk signal" status={risk ? `${risk.score}/35` : 'Belum tersedia'} detail={risk ? 'Skor sinyal heuristik, bukan peluang kesalahan pelapor dan bukan keputusan.' : 'Assessment tidak tersedia; ketiadaan data bukan hasil bersih.'} emphasis={risk?.score ? 'review' : 'neutral'} />
        </div>
      </section>

      {onP1Action && <P1AssessmentReview record={p1} workflow={workflow} busy={p1ActionBusy ?? false} message={p1ActionMessage ?? ''} onAction={onP1Action} />}

      <section aria-labelledby="li-indicators-title">
        <div className="mb-3"><h4 id="li-indicators-title" className="text-base font-bold">Indikator bukti</h4><p className="text-sm text-slate-400">Unavailable dan missing evidence tidak diperlakukan sebagai bukti aman.</p></div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <Indicator title="Konsistensi GPS" status={reasons.has('FINAL_SAMPLE_LOCATION_MISMATCH') ? 'Perbedaan titik terindikasi' : samples ? 'Sampel tersedia; mismatch tidak ditandai' : 'Tidak tersedia'} detail={reasons.has('FINAL_SAMPLE_LOCATION_MISMATCH') ? 'Sampel akhir berbeda dari titik laporan menurut heuristik server.' : 'Tidak adanya indikator bukan verifikasi lokasi fisik.'} emphasis={reasons.has('FINAL_SAMPLE_LOCATION_MISMATCH') ? 'review' : 'neutral'} />
          <Indicator title="Anomali pergerakan" status={reasons.has('SAMPLE_MOVEMENT_IMPLAUSIBLE') || reasons.has('HISTORY_TRAVEL_IMPLAUSIBLE') ? 'Anomali heuristik ditandai' : (samples?.samples.length ?? 0) > 1 ? 'Tidak ditandai oleh heuristik' : 'Data pergerakan terbatas'} detail="Perhitungan menggunakan koordinat/waktu client dan bukan bukti teleportasi atau Fake GPS." emphasis={reasons.has('SAMPLE_MOVEMENT_IMPLAUSIBLE') || reasons.has('HISTORY_TRAVEL_IMPLAUSIBLE') ? 'review' : 'neutral'} />
          <Indicator title="Pola sinyal sintetis" status={['SAMPLE_JITTER_ABSENT', 'ACCURACY_IMPLAUSIBLY_PRECISE', 'COORDINATE_PRECISION_LOW', 'SPEED_FIELD_INCONSISTENT', 'HISTORY_COORDINATE_REUSE'].some((code) => reasons.has(code)) ? 'Pola heuristik ditandai' : (samples?.samples.length ?? 0) >= 3 ? 'Tidak ditandai oleh heuristik' : 'Sampel terlalu sedikit untuk dinilai'} detail="Tanpa noise pengukuran, akurasi di bawah 1 m, koordinat dibulatkan, kecepatan tidak cocok dengan perpindahan, atau koordinat sama persis dengan laporan lama. Masing-masing lemah sendiri-sendiri dan bukan bukti Fake GPS." emphasis={['SAMPLE_JITTER_ABSENT', 'ACCURACY_IMPLAUSIBLY_PRECISE', 'COORDINATE_PRECISION_LOW', 'SPEED_FIELD_INCONSISTENT', 'HISTORY_COORDINATE_REUSE'].some((code) => reasons.has(code)) ? 'review' : 'neutral'} />
          <Indicator title="Konsistensi waktu" status={reasons.has('GPS_SAMPLE_STALE') || reasons.has('LOCATION_TIME_SUSPICIOUS') ? 'Waktu perlu ditinjau' : samples ? 'Urutan tercatat; waktu dari client' : 'Tidak tersedia'} detail="Timestamp browser dapat dimanipulasi dan terpengaruh cache/jaringan." emphasis={reasons.has('GPS_SAMPLE_STALE') || reasons.has('LOCATION_TIME_SUSPICIOUS') ? 'review' : 'neutral'} />
          <Indicator title="Metadata foto" status={reasons.has('PHOTO_EXIF_LOCATION_MISMATCH') ? 'Perbedaan EXIF terindikasi' : 'Tidak tersedia / tidak dinilai'} detail="EXIF dapat hilang, usang, diedit atau disalin; metadata yang hilang tidak menilai pelapor." emphasis={reasons.has('PHOTO_EXIF_LOCATION_MISMATCH') ? 'review' : 'neutral'} />
          <Indicator title="Native mock-location" status={nativeStatus} detail={integrity?.mockDetected === false ? 'Tidak dilaporkan bukan bukti lokasi fisik asli.' : 'Browser PWA tidak menyediakan flag Android native.'} emphasis={integrity?.mockDetected === true ? 'alert' : 'neutral'} />
          <Indicator title="Device integrity" status={deviceSignal?.status ?? 'Tidak tersedia'} detail={deviceSignal?.limitation ?? 'Signal device tidak mengautentikasi GNSS; provider mungkin tidak aktif.'} emphasis={deviceSignal?.status === 'SUSPICIOUS' ? 'review' : 'neutral'} />
          <Indicator title="Status Fingerprint" status={fingerprint?.status ?? 'Tidak tersedia'} detail={fingerprint?.limitation ?? 'Status provider tidak tersedia; tidak ditafsirkan sebagai aman.'} emphasis={fingerprint?.status === 'INVALID' ? 'review' : 'neutral'} />
        </div>
        {risk && <div className="mt-4 space-y-3" data-testid="location-risk-reasons">
          {risk.reasons.map((reason, index) => <article key={`${reason.code}-${index}`} className="rounded-xl border border-slate-700 bg-[#202226] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2"><h5 className="font-semibold capitalize text-white">{reason.code.replaceAll('_', ' ').toLowerCase()}</h5><span className="text-xs text-slate-300">Evidence confidence {Math.round(reason.confidence * 100)}% · signal {Math.round(reason.signal * 100)}% · kontribusi {reason.points}</span></div>
            <p className="mt-1 text-sm text-slate-200">{reason.basis}</p><p className="mt-1 text-xs text-slate-400">Batas: {reason.limitation}</p>
          </article>)}
          <p className="text-xs leading-5 text-slate-400">{risk.limitation}</p>
        </div>}
      </section>

      <section aria-labelledby="li-history-title">
        <div className="mb-3"><h4 id="li-history-title" className="text-base font-bold">Riwayat investigasi</h4><p className="text-sm text-slate-400">Pembaruan assessment, bukti, konteks warga dan tindakan reviewer.</p></div>
        {history.length ? <ol className="ml-2 space-y-0 border-l border-slate-600" data-testid="location-integrity-history">
          {history.map((item, index) => <li key={`${item.at}-${item.title}-${index}`} className="relative pb-5 pl-5 last:pb-0"><span aria-hidden="true" className="absolute -left-[5px] top-1 h-2.5 w-2.5 rounded-full border-2 border-amber-300 bg-[#181a1d]" /><p className="font-semibold text-white">{item.title}</p><p className="text-xs text-slate-400">{when(item.at)}</p><p className="mt-1 break-words text-sm text-slate-300">{item.detail}</p></li>)}
        </ol> : <p className="rounded-xl border border-slate-700 p-4 text-sm text-slate-400">Belum ada riwayat integrity yang tercatat.</p>}
      </section>

      {latestAssessment && <section className="rounded-xl border border-amber-300/30 bg-amber-300/[0.04] p-4" data-testid="location-integrity-reviewer-actions">
        <div className="mb-3"><h4 className="font-bold text-white">Tindakan reviewer</h4><p className="text-sm text-slate-400">Tindakan hanya mengarahkan pemeriksaan; tidak mengubah severity, skor risiko, atau state kasus.</p></div>
        <label className="block text-sm">Tindakan
          <select value={action} onChange={(event) => setAction(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-600 bg-[#202226] p-3 sm:w-auto sm:min-w-64">
            <option value="REQUEST_MORE_EVIDENCE">Minta bukti tambahan</option><option value="ACCEPT_WITH_REVIEW">Lanjutkan dengan review</option><option value="REQUIRE_ALTERNATIVE_VERIFICATION">Minta verifikasi alternatif</option><option value="ESCALATE">Eskalasi</option><option value="CLOSE">Tutup pemeriksaan</option>
          </select>
        </label>
        <label className="mt-3 block text-sm">Catatan (opsional)<textarea maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} className="mt-1 block min-h-20 w-full rounded-lg border border-slate-600 bg-[#202226] p-3" /></label>
        <button type="button" disabled={actionBusy} onClick={onSubmitAction} className="mt-3 min-h-11 rounded-lg bg-amber-400 px-4 py-2 font-semibold text-slate-950 disabled:opacity-60">{actionBusy ? 'Menyimpan…' : 'Catat tindakan integritas'}</button>
        {actionMessage && <p role="status" className="mt-2 text-sm">{actionMessage}</p>}
      </section>}

      <details className="rounded-xl border border-slate-700 bg-[#202226]" data-testid="location-integrity-technical-details">
        <summary className="cursor-pointer px-4 py-3 font-semibold text-slate-200">Detail teknis dan audit</summary>
        <div className="space-y-4 border-t border-slate-700 p-4 text-sm text-slate-300">
          <dl className="grid gap-3 sm:grid-cols-2">
            <div><dt className="text-slate-500">Internal case UUID</dt><dd className="break-all">{caseData.id}</dd></div>
            <div><dt className="text-slate-500">Assessment ID / version</dt><dd className="break-all">{latestAssessment ? `${latestAssessment.assessmentId} / ${latestAssessment.assessmentVersion}` : 'Tidak tersedia'}</dd></div>
            <div><dt className="text-slate-500">Capture session</dt><dd className="break-all">{samples?.captureSessionId ?? 'Tidak tersedia'}</dd></div>
            <div><dt className="text-slate-500">Evidence IDs</dt><dd className="break-all">{evidence.map((item) => item.id).join(', ') || 'Tidak tersedia'}</dd></div>
            <div><dt className="text-slate-500">Detector / method / trust</dt><dd className="break-all">{integrity ? `${integrity.detectorVersion ?? '—'} / ${integrity.signalMethod ?? '—'} / ${integrity.signalTrustLevel ?? '—'}` : 'Tidak tersedia'}</dd></div>
            <div><dt className="text-slate-500">Fingerprint provider reference</dt><dd className="break-all">{fingerprint?.eventReference ?? 'Tidak tersedia'}</dd></div>
            <div><dt className="text-slate-500">Request ID</dt><dd>Tidak disimpan pada reviewer response.</dd></div>
            <div><dt className="text-slate-500">API response mentah</dt><dd>Tidak disimpan/ditampilkan; hanya hasil normalisasi provider.</dd></div>
          </dl>
          {risk && <div><h5 className="font-semibold text-white">Policy dan reason codes</h5><p>Mode {risk.mode} · assessed {when(risk.assessedAt)}</p><ul className="list-inside list-disc">{risk.reasons.map((reason, index) => <li key={`${reason.code}-${index}`}>{reason.code} · basis {reason.basis}</li>)}</ul></div>}
          <div><h5 className="font-semibold text-white">Risk assessments</h5><ol className="list-inside list-decimal space-y-2">{assessments.map((item) => <li key={item.assessmentId ?? item.version}>v{item.version} · {item.assessmentId ?? 'ID legacy'} · {when(item.at)} · {item.level} ({item.score}) · policy {item.policyId ?? 'legacy'} / {item.policyVersion ?? '—'} · route {item.routingDecision ?? '—'} · {item.reason} · evidence {item.evidenceIds.join(', ') || '—'} · {item.scoreBreakdown?.map((part) => `${part.category}: ${part.points}`).join(', ')}</li>)}</ol></div>
          <div><h5 className="font-semibold text-white">Keputusan reviewer</h5><ol className="list-inside list-decimal space-y-2">{reviewHistory.map((item, index) => <li key={`${item.at}-${index}`}>{when(item.at)} · {item.actor} · {item.action} · {item.reasonCode}: {item.reason} · {item.previousStatus} → {item.newStatus} · assessment {item.assessmentId ?? 'legacy'} v{item.assessmentVersion ?? '—'}</li>)}</ol></div>
          <details className="rounded-lg border border-slate-700 p-3"><summary className="cursor-pointer font-medium">Raw audit events</summary>{detailError && <p role="alert">{detailError}</p>}<ol className="mt-3 space-y-3">{(events ?? []).filter((event) => event.type.includes('fraud') || event.type.includes('risk') || event.type.includes('additional_evidence') || event.type.includes('location')).map((event) => <li key={event.seq} className="break-words border-t border-slate-700 pt-2">#{event.seq} · {when(event.server_received_at)} · {event.actor.role} · {event.type}<pre className="mt-1 whitespace-pre-wrap break-all text-xs text-slate-400">{JSON.stringify(event.payload, null, 2)}</pre></li>)}</ol>{events && <p className="mt-3 text-xs">Rantai audit {eventChainValid ? 'valid' : 'perlu diperiksa'}.</p>}</details>
        </div>
      </details>
    </div>
  </section>;
}
