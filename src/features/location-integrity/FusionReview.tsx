/**
 * Reviewer view of the multi-layer fusion (P5): risk level, score, confidence and coverage kept
 * apart, every evidence item with its source, reliability, availability and limitation, and the
 * native / Play Integrity / GNSS layers. Missing layers read UNSUPPORTED / UNAVAILABLE / NOT
 * COLLECTED exactly as recorded; nothing is filled in.
 */
import type { V5LocationIntegrityP1Record } from '../../domain/v5/locationIntegrityP1';

const AVAILABILITY_LABEL: Record<string, string> = {
  AVAILABLE: 'Tersedia', UNAVAILABLE: 'Tidak tersedia', UNSUPPORTED: 'Tidak didukung platform', NOT_COLLECTED: 'Tidak dikumpulkan', VERIFICATION_FAILED: 'Verifikasi gagal'
};
const ACTION_LABEL: Record<string, string> = { ROUTINE: 'Rutin', REVIEW: 'Perlu ditinjau', PRIORITY_REVIEW: 'Prioritas tinjau' };
const pct = (bps: number) => `${Math.round(bps / 100)}%`;
const when = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? `${new Date(value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Jakarta' })} WIB` : 'Tidak tersedia';

function Cell({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return <div className="min-w-0"><dt className="text-xs text-slate-400">{label}</dt><dd className="break-words text-sm font-semibold text-white" data-testid={testId}>{value}</dd></div>;
}

export function FusionReview({ record }: { record: V5LocationIntegrityP1Record }) {
  const f = record.fusion;
  if (!f) {
    return <section className="rounded-lg border border-slate-700 p-3" data-testid="fusion-review" data-state="unavailable">
      <h5 className="font-semibold text-white">Fusi multi-lapis</h5>
      <p className="text-sm text-slate-300">Tidak tersedia: laporan ini direkam sebelum mesin fusi aktif. Ketiadaan fusi bukan hasil bersih.</p>
    </section>;
  }
  const gnss = record.gnss;
  const pi = record.playIntegrity;
  return <section aria-label="Fusi multi-lapis" className="min-w-0 space-y-3 rounded-lg border border-slate-700 p-3 [overflow-wrap:anywhere]" data-testid="fusion-review" data-state="available" data-risk-level={f.riskLevel} data-fusion-id={f.fusionId}>
    <div>
      <h5 className="font-semibold text-white">Fusi multi-lapis (provisional, belum dikalibrasi)</h5>
      <p className="text-xs text-slate-400">{f.modelVersion} · {f.fusionId} · platform {f.platform}. Sinyal berkorelasi dari satu sumber dihitung sekali; sinyal yang hilang tidak menaikkan risiko.</p>
    </div>
    <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
      <Cell label="Risk level" value={f.riskLevel} testId="fusion-risk-level" />
      <Cell label="Risk score" value={`${f.score} / 100`} testId="fusion-score" />
      <Cell label="Confidence" value={pct(f.confidenceBps)} testId="fusion-confidence" />
      <Cell label="Evidence coverage" value={`${pct(f.coverageBps)} · ${f.layers.collected.length}/${f.layers.applicable.length} lapis`} testId="fusion-coverage" />
      <Cell label="Rekomendasi reviewer" value={ACTION_LABEL[f.recommendedReviewerAction] ?? f.recommendedReviewerAction} testId="fusion-action" />
    </dl>
    {f.qualityLimited && <p className="text-xs text-amber-200">Kualitas sinyal terbatas: menurunkan confidence, tidak menaikkan risiko.</p>}

    <div className="max-w-full overflow-x-auto">
      <table className="w-full min-w-[720px] text-left text-xs" data-testid="fusion-evidence">
        <thead className="text-slate-400"><tr><th className="p-1">Lapis</th><th className="p-1">Kode alasan</th><th className="p-1">Sumber / kelas</th><th className="p-1">Ketersediaan</th><th className="p-1">Reliabilitas</th><th className="p-1">Confidence</th><th className="p-1">Kontribusi</th><th className="p-1">Waktu</th></tr></thead>
        <tbody>
          {f.evidence.map((e) => <tr key={e.id} className="border-t border-slate-700 align-top" data-evidence={e.id} data-availability={e.availability}>
            <td className="p-1">{e.layer}</td>
            <td className="p-1 font-semibold text-white">{e.reasonCode}<div className="font-normal text-slate-400">{e.basis}</div><div className="font-normal text-slate-500">Batas: {e.limitation}</div></td>
            <td className="p-1">{e.source}<div className="text-slate-400">{e.sourceClass} · {e.provenance}</div></td>
            <td className="p-1">{AVAILABILITY_LABEL[e.availability] ?? e.availability}</td>
            <td className="p-1">{pct(e.reliabilityBps)}</td>
            <td className="p-1">{pct(e.confidenceBps)}</td>
            <td className="p-1">{e.direction === 'RISK' ? pct(e.effectiveBps) : e.direction === 'QUALITY_LIMITATION' ? 'Kualitas' : '—'}</td>
            <td className="p-1">{when(e.observedAt)}</td>
          </tr>)}
        </tbody>
      </table>
    </div>

    <dl className="grid gap-3 sm:grid-cols-3" data-testid="fusion-native-layers">
      <Cell label="Native mock indicator" value={record.native ? `${record.native.status}${record.native.intakeEnabled ? '' : ' (intake nonaktif)'}` : record.platform === 'ANDROID_NATIVE' ? 'NOT COLLECTED' : 'UNSUPPORTED (PWA)'} testId="fusion-native" />
      <Cell label="Play Integrity" value={pi ? `${pi.status} · app ${pi.appIntegrity} · device ${pi.deviceIntegrity.join('+') || 'tidak ada'} · request ${pi.requestBound ? 'terikat' : 'tidak terikat'}` : record.platform === 'ANDROID_NATIVE' ? 'NOT COLLECTED' : 'UNSUPPORTED (PWA)'} testId="fusion-play-integrity" />
      <Cell label="GNSS" value={gnss ? `${gnss.availability} · ${gnss.hypothesis}${gnss.synthetic ? ' · SINTETIS, bukan bukti' : ''} · ${gnss.provenance}` : 'Tidak tersedia'} testId="fusion-gnss" />
    </dl>
    {gnss && gnss.indicators.length > 0 && <ul className="list-inside list-disc text-xs text-slate-300">{gnss.indicators.map((i) => <li key={i.code}>{i.code} ({i.hypothesis}, confidence {pct(i.confidenceBps)}): {i.basis} Batas: {i.limitation}</li>)}</ul>}
    <p className="text-xs text-slate-400" data-testid="fusion-missing">Belum tersedia: {f.missingSignals.join(', ') || 'tidak ada'}</p>
    <ul className="list-inside list-disc text-xs text-slate-400">{f.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
  </section>;
}
