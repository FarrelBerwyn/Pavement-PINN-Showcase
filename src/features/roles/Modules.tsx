/**
 * Workspace modules (docs/v6/V6_UPDATE_TWO_PORTALS.md §2.4-2.5, §3). One shared dashboard; what appears
 * follows the person's role. Plain words on the screen, technical words behind a toggle.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as maplibregl from 'maplibre-gl';
import { BASEMAP_SOURCES } from '../../components/maps/basemap';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { V5_STATE_LABELS, type V5State } from '../../domain/v5/model';
import { v5, v6 } from './api';
import { useV5 } from './context';
import { Card, ErrorNote, RolePavi, useAction, useLoad, when } from './ui';
import { CaseList, type StaffCase } from './StaffPages';
import { apiUrl } from './Capture';

maplibregl.setWorkerUrl(maplibreWorkerUrl);

export type ModuleId = 'today' | 'inbox' | 'field' | 'work' | 'cost' | 'monitor' | 'report' | 'audit' | 'team' | 'settings';

/** The matrix of §2.4. */
export const MODULES_BY_ROLE: Record<string, ModuleId[]> = {
  OM: ['today', 'inbox', 'work', 'cost', 'monitor', 'report', 'audit', 'team', 'settings'],
  FE: ['today', 'inbox', 'field', 'work', 'cost', 'monitor', 'report'],
  AUDITOR: ['today', 'inbox', 'work', 'cost', 'monitor', 'report', 'audit', 'team', 'settings'],
  CONTRACTOR: ['today']
};

export const MODULE_LABEL: Record<ModuleId, string> = {
  today: 'Hari Ini', inbox: 'Inbox & Peta', field: 'Lapangan', work: 'Perintah Kerja', cost: 'Biaya & Material', monitor: 'Pantau', report: 'Rapor', audit: 'Audit', team: 'Tim & Kode', settings: 'Pengaturan'
};

export const MODULE_ICON: Record<ModuleId, string> = {
  today: 'M12 3v2m0 14v2m9-9h-2M5 12H3m15.4-6.4-1.4 1.4M7 17l-1.4 1.4m12.8 0L17 17M7 7 5.600 5.600M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  inbox: 'M9 20l-5-2V5l5 2m0 13l6-2m-6 2V7m6 11l5 2V7l-5-2m0 13V5m0 0L9 7',
  field: 'M4 8h3l2-3h6l2 3h3v11H4zM12 11a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  work: 'M9 4h6l1 2h3v14H5V6h3zM9 11h6M9 15h6',
  cost: 'M12 3v18M16.500 7.500A4 3.500 0 0 0 12 6c-2.500 0-4.500 1.300-4.500 3s2 2.700 4.500 3 4.500 1.300 4.500 3-2 3-4.500 3a4.500 3.500 0 0 1-4.500-1.500',
  monitor: 'M3 12h4l3-7 4 14 3-7h4',
  report: 'M5 21V10m7 11V4m7 17v-7',
  audit: 'M12 3l8 3v6c0 5-3.500 8-8 9-4.500-1-8-4-8-9V6zM9 12l2 2 4-4',
  team: 'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.500 10a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7zM21 19v-1a4 4 0 0 0-3-3.800M15 3.200a3.500 3.500 0 0 1 0 6.600',
  settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 5v4M6 15v4'
};

const Stat = ({ label, value, tone, testId }: { label: string; value: ReactNode; tone?: string; testId?: string }) => (
  <div className="v6-stat" data-testid={testId}>
    <span className="v6-stat-num" style={tone ? { color: tone } : undefined}>{value}</span>
    <span className="v6-stat-label">{label}</span>
  </div>
);

interface Today {
  numbers: { newCases: number; late: number; inRepair: number; failedInWarranty: number };
  actions: { what: string; where: string; why: string; caseId: string }[];
  briefing: string[];
  briefingSource: string;
  rain: { heavyDays: number; openHoles: number; days: string[]; source: string } | null;
  holes: { id: string; publicCode: string; place: string }[];
}

/** Today: four big numbers, the briefing, and what this person should do now. */
export function TodayModule() {
  const { v6Role, role, go } = useV5();
  const { data, error } = useLoad(() => v6<Today>('/today'), []);
  const write = useAction();
  const [ai, setAi] = useState<{ text: string; source: string; label: string } | null>(null);
  return (
    <>
      {v6Role !== 'CONTRACTOR' && (
        <>
          <div className="v6-stats" data-testid="v6-today-numbers">
            <Stat label="Kasus baru" value={data?.numbers.newCases ?? '–'} tone="#FFD60A" testId="v6-num-new" />
            <Stat label="Lewat tenggat" value={data?.numbers.late ?? '–'} tone="#FF6B2C" testId="v6-num-late" />
            <Stat label="Sedang diperbaiki" value={data?.numbers.inRepair ?? '–'} tone="#22D3EE" testId="v6-num-repair" />
            <Stat label="Gagal dalam pemeliharaan" value={data?.numbers.failedInWarranty ?? '–'} tone="#FF6B6B" testId="v6-num-warranty" />
          </div>
          <Card title="Ringkasan hari ini" testId="v6-briefing">
            <div className="v6-briefing">
              <RolePavi role={role} mood="scan" size={56} />
              <div>
                {error && <p>{error.message}</p>}
                {(data?.briefing ?? ['Memuat…']).map((line) => <p key={line}>{line}</p>)}
                {data && data.actions.length > 0 && (
                  <ol className="v6-actions" data-testid="v6-actions">
                    {data.actions.map((a) => <li key={a.caseId}><button type="button" className="v5-link" onClick={() => go(`/kerja/${a.caseId}`)}><strong>{a.what}</strong></button><span>{a.where}</span><span className="v5-caption">{a.why}</span></li>)}
                  </ol>
                )}
                <p className="v5-caption">{data?.briefingSource}</p>
                {ai && <div className="v5-note" data-testid="v6-ai-briefing"><p className="v5-warn">{ai.label}</p><p>{ai.text}</p><p className="v5-caption">{ai.source === 'SLM' ? 'Saran ditulis Qwen2.5 lewat OpenVINO GenAI; angka ditulis sistem.' : 'Semua kalimat ditulis sistem.'}</p></div>}
                <button type="button" className="v5-link" disabled={write.busy} onClick={() => write.run(async () => setAi(await v6('/today/ai-briefing', {})))} data-testid="v6-ai-briefing-run">{write.busy ? 'AI sedang menulis…' : 'Tulis dengan AI'}</button>
                <ErrorNote error={write.error} />
              </div>
            </div>
          </Card>
          {data && data.holes.length > 0 && (
            <Card title="Tambal sebelum hujan" testId="v6-rain">
              <p>Hujan lebat diperkirakan {data.rain?.days.join(', ')}. Lubang tergenang sulit terlihat pengendara.</p>
              <ul className="v5-list">{data.holes.map((h) => <li key={h.id}><button type="button" onClick={() => go(`/kerja/${h.id}`)}><strong>{h.publicCode}</strong><span>{h.place}</span></button></li>)}</ul>
              <p className="v5-caption">Sumber: {data.rain?.source}</p>
            </Card>
          )}
        </>
      )}
      <CaseList title={v6Role === 'CONTRACTOR' ? 'Perintah kerja Anda' : v6Role === 'AUDITOR' ? 'Temuan dan kasus' : 'Perlu tindakan kamu'} scope="ACTION" />
    </>
  );
}

const INBOX_COLORS: Record<string, string> = { POTHOLE: '#FF6B2C', SEVERE_BREAKUP: '#FF3B30', ALLIGATOR: '#FFD60A' };

function InboxMap({ cases, rings }: { cases: StaffCase[]; rings: [number, number][][] }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const start = cases[0] ? [cases[0].location.lonE6 / 1e6, cases[0].location.latE6 / 1e6] : rings[0]?.[0] ? [rings[0][0][1], rings[0][0][0]] : null;
  const hasStart = !!start;
  useEffect(() => {
    if (!box.current || !start || map.current) return;
    map.current = new maplibregl.Map({
      container: box.current,
      style: { version: 8, sources: { base: { type: 'raster', tiles: [BASEMAP_SOURCES.DARK.url], tileSize: 256, attribution: BASEMAP_SOURCES.DARK.attribution }, area: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } }, layers: [{ id: 'base', type: 'raster', source: 'base' }, { id: 'area-line', type: 'line', source: 'area', paint: { 'line-color': '#FFD60A', 'line-width': 3 } }] },
      center: start as [number, number],
      zoom: 12,
      attributionControl: { compact: true }
    });
    return () => { map.current?.remove(); map.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasStart]);
  // The agency's area, drawn from the same boundaries routing uses (§2.5).
  useEffect(() => {
    const m = map.current;
    if (!m || rings.length === 0) return;
    // The layer is part of the style, so it does not wait for the map tiles.
    let timer = 0;
    const fill = () => {
      const source = m.getSource('area') as maplibregl.GeoJSONSource | undefined;
      if (!source) { timer = window.setTimeout(fill, 200); return; }
      source.setData({ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: rings.map((r) => r.map(([lat, lon]) => [lon, lat])) } });
      const points = rings.flat();
      m.fitBounds([[Math.min(...points.map((q) => q[1])), Math.min(...points.map((q) => q[0]))], [Math.max(...points.map((q) => q[1])), Math.max(...points.map((q) => q[0]))]], { padding: 24, animate: false });
    };
    fill();
    return () => window.clearTimeout(timer);
  }, [rings, hasStart]);
  useEffect(() => {
    if (!map.current) return;
    const pins = cases.map((c) => {
      const dot = document.createElement('div');
      dot.className = 'v6-pin';
      dot.style.background = INBOX_COLORS[c.damageClass ?? ''] ?? '#FFD60A';
      dot.title = c.publicCode;
      return new maplibregl.Marker({ element: dot }).setLngLat([c.location.lonE6 / 1e6, c.location.latE6 / 1e6]).addTo(map.current!);
    });
    return () => pins.forEach((p) => p.remove());
  }, [cases]);
  if (!start) return null;
  return <div ref={box} className="v6-map" data-testid="v6-inbox-map" />;
}

export function InboxModule() {
  const { data } = useLoad(() => v5<StaffCase[]>('/cases'), []);
  const area = useLoad(() => v6<[number, number][][]>('/agency/boundary'), []);
  return (
    <>
      <FraudReviewQueue />
      <InboxMap cases={data ?? []} rings={area.data ?? []} />
      <CaseList title="Inbox, urut prioritas" scope="INBOX" />
    </>
  );
}

function FraudReviewQueue() {
  const { role, v6Role, go } = useV5();
  const { data, error, reload } = useLoad(() => v5<StaffCase[]>('/review/queue'), []);
  const action = useAction();
  const [riskFilter, setRiskFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [region, setRegion] = useState('');
  const [evidenceFilter, setEvidenceFilter] = useState('ALL');
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const isSupervisor = role === 'AGENCY_HEAD' || role === 'SUPERVISOR' || v6Role === 'FE';
  const runReview = (id: string, command: string) => action.run(async () => {
    const result = await v5(`/cases/${id}/review`, { action: command, decision: command === 'OVERRIDE' ? 'APPROVE' : undefined, reasonCode: command, reason: reasons[id] ?? '' });
    await reload(); return result;
  });
  const rows = (data ?? []).filter((c) => (riskFilter === 'ALL' || c.fraudReview?.level === riskFilter) && (statusFilter === 'ALL' || c.fraudReview?.status === statusFilter) && (!fromDate || c.createdAt.slice(0, 10) >= fromDate) && (!toDate || c.createdAt.slice(0, 10) <= toDate) && (!region || `${c.routing?.authorityName ?? ''} ${c.routing?.officeName ?? ''}`.toLowerCase().includes(region.toLowerCase())) && (evidenceFilter === 'ALL' || (evidenceFilter === 'PENDING' ? c.fraudReview?.status === 'AWAITING_EVIDENCE' : c.evidence.length > 0)));
  if (role === 'AUDITOR') return null;
  return <Card title="Pemeriksaan integritas laporan" testId="v5-fraud-review-queue">
    <div className="v5-row">
      <select aria-label="Filter risk" value={riskFilter} onChange={(e) => setRiskFilter(e.target.value)}><option value="ALL">Semua risiko</option><option>LOW</option><option>MEDIUM</option><option>HIGH</option></select>
      <select aria-label="Filter status review" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}><option value="ALL">Semua status</option>{['REVIEW','AWAITING_EVIDENCE','ESCALATED','SUSPICIOUS','REJECT_RECOMMENDED'].map((s) => <option key={s}>{s}</option>)}</select>
      <input aria-label="Dari tanggal" type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} /><input aria-label="Sampai tanggal" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
      <input aria-label="Filter wilayah" placeholder="Wilayah / instansi" value={region} onChange={(e) => setRegion(e.target.value)} />
      <select aria-label="Filter evidence" value={evidenceFilter} onChange={(e) => setEvidenceFilter(e.target.value)}><option value="ALL">Semua bukti</option><option value="PENDING">Menunggu bukti warga</option><option value="HAS">Ada bukti</option></select>
    </div>
    {error && <p>{error.message}</p>}
    {rows.length === 0 && <p className="v5-muted">Tidak ada laporan yang sesuai filter.</p>}
    {rows.map((c) => <article key={c.id} className="v5-card" data-testid={`fraud-review-${c.publicCode}`}>
      <button className="v5-link" onClick={() => go(`/kerja/${c.id}`)}>{c.publicCode} · {c.fraudReview?.level} · {c.fraudReview?.status}</button>
      <p>{c.createdAt.slice(0, 10)} · {c.routing?.authorityName ?? 'Wilayah belum dipetakan'} · {c.fraudReview?.explanation.join(' · ')}</p>
      <p className="v5-caption">Akurasi GPS: {c.location.accuracyM} m · Bukti: {c.evidence.length} · AI: {c.screening?.label ?? 'belum memastikan'} · Duplikat: {c.fraudReview?.signals.includes('NEARBY_OPEN_CASE') ? 'kandidat dekat' : 'tidak ditandai'} · {c.fraudReview?.status === 'ESCALATED' ? 'Eskalasi supervisor' : c.fraudReview?.status === 'AWAITING_EVIDENCE' ? 'Menunggu bukti warga' : ''}</p>
      {c.evidence[0] && <img className="max-h-40 rounded-xl" src={apiUrl(`/api/v5/evidence/${c.evidence[0].id}/image`)} alt="Bukti laporan" />}
      <label className="v5-field"><span>Alasan keputusan (wajib, minimal 10 karakter)</span><textarea value={reasons[c.id] ?? ''} onChange={(e) => setReasons((r) => ({ ...r, [c.id]: e.target.value }))} /></label>
      <div className="v5-row">
        {!isSupervisor ? <>
          {(['VERIFY','REQUEST_EVIDENCE','SUSPICIOUS','RECOMMEND_REJECTION','ESCALATE'] as const).map((cmd) => <button key={cmd} className="v5-btn" disabled={action.busy || (reasons[c.id] ?? '').trim().length < 10} onClick={() => void runReview(c.id, cmd)}>{({ VERIFY: 'Verifikasi', REQUEST_EVIDENCE: 'Minta bukti', SUSPICIOUS: 'Mencurigakan', RECOMMEND_REJECTION: 'Rekomendasikan penolakan', ESCALATE: 'Eskalasi' })[cmd]}</button>)}
        </> : <>
          {(['APPROVE','REJECT','RETURN','REQUEST_EVIDENCE','OVERRIDE'] as const).map((cmd) => <button key={cmd} className="v5-btn" disabled={action.busy || (reasons[c.id] ?? '').trim().length < 10} onClick={() => void runReview(c.id, cmd)}>{({ APPROVE: 'Setujui', REJECT: 'Tolak', RETURN: 'Kembalikan', REQUEST_EVIDENCE: 'Minta bukti', OVERRIDE: 'Override: setujui' })[cmd]}</button>)}
        </>}
      </div>
    </article>)}
    <ErrorNote error={action.error} />
  </Card>;
}

export const FieldModule = () => <CaseList title="Tugasku di lapangan" scope="FIELD" />;
export const WorkModule = () => <CaseList title="Perintah kerja" scope="WORK" />;

interface MonitorRow { caseId: string; publicCode: string; place: string; milestone: string; dueAt: string | null; result: string | null; warranty: boolean }
const MILESTONE: Record<string, string> = { M1: '1 bulan', M3: '3 bulan', M6: '6 bulan', PRE_FHO: 'Akhir masa pemeliharaan', HEAVY_RAIN: 'Setelah hujan lebat pertama', EVERY_6M: 'Tiap 6 bulan' };
const RESULT: Record<string, string> = { OK: 'Masih bagus', GOOD: 'Masih bagus', DAMAGED: 'Rusak lagi', DEFECT: 'Ada cacat' };

export function MonitorModule() {
  const { go } = useV5();
  const { data, error } = useLoad(() => v6<MonitorRow[]>('/monitor'), []);
  return (
    <Card title="Jadwal pemeriksaan setelah perbaikan" testId="v6-monitor">
      {error && <p>{error.message}</p>}
      {data?.length === 0 && <div className="v5-empty"><RolePavi role="SUPERVISOR" mood="sleep" /><p>Belum ada perbaikan yang dipantau.</p></div>}
      <ul className="v5-list">
        {(data ?? []).map((r) => (
          <li key={`${r.caseId}-${r.milestone}`}><button type="button" onClick={() => go(`/kerja/${r.caseId}`)}>
            <span className="v5-row-between"><strong>{r.publicCode}</strong><span>{MILESTONE[r.milestone] ?? r.milestone}</span></span>
            <span>{r.place}</span>
            <span className="v5-caption">{r.result ? RESULT[r.result] ?? r.result : r.dueAt ? `Jadwal ${when(r.dueAt)}` : 'Menunggu pemicu'}{r.warranty ? ' · Tanda garansi' : ''}</span>
          </button></li>
        ))}
      </ul>
    </Card>
  );
}

interface Rank { name: string; cases: number; checks: number; durablePct: number | null; failedInWarranty: number }
interface Report {
  card: { totalCases: number; medianResponseDays: number | null; withinSlaPct: number | null; durable3: { checked: number; stillGoodPct: number | null }; durable6: { checked: number; stillGoodPct: number | null }; late: number; costPerM2Idr: number | null };
  byArea: Rank[];
  byExecutor: Rank[];
}
const orDash = (v: number | null, suffix = '') => (v === null ? 'Belum ada data' : `${Math.round(v * 10) / 10}${suffix}`);

function Ranking({ title, rows, testId }: { title: string; rows: Rank[]; testId: string }) {
  return (
    <Card title={title} testId={testId}>
      {rows.length === 0 && <p className="v5-muted">Belum ada data.</p>}
      <ol className="v6-rank">
        {rows.map((r) => <li key={r.name}><strong>{r.name}</strong><span className="v5-caption">{r.cases} kasus · {r.durablePct === null ? 'belum ada pemeriksaan' : `${r.durablePct}% masih bagus dari ${r.checks} pemeriksaan`}{r.failedInWarranty ? ` · ${r.failedInWarranty} rusak dalam pemeliharaan` : ''}</span></li>)}
      </ol>
    </Card>
  );
}

export function ReportModule({ head }: { head: ReactNode }) {
  const { data } = useLoad(() => v6<Report>('/report-card'), []);
  const c = data?.card;
  return (
    <>
      <div className="v6-stats" data-testid="v6-report-card">
        <Stat label="Waktu respons tengah" value={c ? orDash(c.medianResponseDays, ' hari') : '–'} />
        <Stat label="Ditindak sesuai tenggat" value={c ? orDash(c.withinSlaPct, '%') : '–'} />
        <Stat label="Masih bagus di 3 bulan" value={c ? orDash(c.durable3.stillGoodPct, '%') : '–'} />
        <Stat label="Masih bagus di 6 bulan" value={c ? orDash(c.durable6.stillGoodPct, '%') : '–'} />
        <Stat label="Lewat tenggat" value={c?.late ?? '–'} tone="#FF6B2C" />
        <Stat label="Biaya tengah per m²" value={c?.costPerM2Idr ? `Rp ${Math.round(c.costPerM2Idr).toLocaleString('id-ID')}` : 'Belum ada data'} />
      </div>
      <Ranking title="Peringkat per wilayah kerja" rows={data?.byArea ?? []} testId="v6-rank-area" />
      <Ranking title="Peringkat per pelaksana, dari ketahanan perbaikan" rows={data?.byExecutor ?? []} testId="v6-rank-executor" />
      {head}
    </>
  );
}

interface AuditView {
  chain: { ok: boolean; count?: number };
  anomalies: { caseId: string; publicCode: string; kind: string; text: string }[];
  exceptions: { caseId: string; type: string; basis: string; at: string }[];
  documents: number;
  aiDecisions: number;
}
const FILTERS: [string, string][] = [['ALL', 'Semua'], ['COST_GAP', 'Selisih biaya'], ['WARRANTY', 'Rusak dini'], ['PHOTO', 'Foto ditandai'], ['FLAG', 'Catatan lain']];

export function AuditModule() {
  const { go } = useV5();
  const { data } = useLoad(() => v6<AuditView>('/audit/overview'), []);
  const [filter, setFilter] = useState('ALL');
  const rows = (data?.anomalies ?? []).filter((a) => filter === 'ALL' || a.kind === filter);
  return (
    <>
      <Card title="Rantai bukti" testId="v6-chain">
        {!data && <p>Memuat…</p>}
        {data && <p className={data.chain.ok ? 'v6-ok' : 'v5-warn'} data-testid="v6-chain-status">{data.chain.ok ? 'Utuh. Tidak ada catatan yang berubah.' : 'Rusak. Ada catatan yang berubah.'}</p>}
        {data && <p className="v5-muted">{data.documents} laporan audit terbit · {data.aiDecisions} keputusan atas saran AI tercatat</p>}
      </Card>
      <Card title="Perlu klarifikasi" testId="v6-anomalies">
        <div className="v5-tabs-inline">{FILTERS.map(([id, label]) => <button key={id} type="button" className={`v5-tab${filter === id ? ' v5-tab-on' : ''}`} onClick={() => setFilter(id)}>{label}</button>)}</div>
        {rows.length === 0 && <p className="v5-muted">Tidak ada yang perlu klarifikasi.</p>}
        <ul className="v5-list">{rows.map((a, i) => <li key={i}><button type="button" onClick={() => go(`/kerja/${a.caseId}`)} data-testid={`v6-anomaly-${a.kind}`}><strong>{a.publicCode}</strong><span>{a.text}</span></button></li>)}</ul>
      </Card>
      <Card title="Pengecualian pemisahan tugas" testId="v6-exceptions">
        {data?.exceptions.length === 0 && <p className="v5-muted">Tidak ada pengecualian.</p>}
        <ul className="v5-list">{(data?.exceptions ?? []).map((e, i) => <li key={i}><button type="button" onClick={() => go(`/kerja/${e.caseId}`)}><span>{e.basis}</span><span className="v5-caption">{when(e.at)}</span></button></li>)}</ul>
      </Card>
      <CaseList title="Buka kasus untuk ekspor laporan" scope="ALL" />
    </>
  );
}

export function SettingsModule({ admin }: { admin: ReactNode }) {
  const { v6Role } = useV5();
  const { data, reload } = useLoad(() => v6<{ agency: { name: string; region: string; slaDays: number; sessionHours: number; logoUri: string | null } | null; jurisdictions: { adminArea: string; roadStatus: string; decreeRefs: string[] }[] }>('/agency'), []);
  const action = useAction();
  const [hours, setHours] = useState('');
  return (
    <>
      <Card title="Instansi" testId="v6-settings">
        <p><strong>{data?.agency?.name}</strong></p>
        <p className="v5-muted">Tenggat tindak lanjut: {data?.agency?.slaDays} hari</p>
        <p className="v5-muted">Lama sesi: {data?.agency?.sessionHours} jam</p>
        {v6Role === 'OM' && (
          <>
            <label className="v5-field"><span>Ubah lama sesi (jam)</span><input inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value.replace(/\D/g, ''))} data-testid="v6-session-hours" /></label>
            <button type="button" className="v5-btn" disabled={action.busy || !hours} onClick={() => action.run(async () => { await v6('/agency/session-hours', { hours: Number(hours) }); setHours(''); reload(); })} data-testid="v6-session-hours-save">Simpan</button>
            <ErrorNote error={action.error} />
          </>
        )}
      </Card>
      {v6Role === 'OM' && (
        <Card title="Logo instansi" testId="v6-logo">
          {data?.agency?.logoUri && <img src={data.agency.logoUri} alt="Logo instansi" width={64} height={64} data-testid="v6-logo-image" />}
          <p className="v5-muted">Unggah logo milik instansi Anda sendiri, PNG atau JPG, paling besar 200 KB. Aplikasi tidak membuat lambang.</p>
          <input type="file" accept="image/png,image/jpeg" data-testid="v6-logo-file" onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => void action.run(async () => { await v6('/agency/logo', { dataUri: reader.result }); reload(); });
            reader.readAsDataURL(file);
          }} />
        </Card>
      )}
      <Card title="Wilayah tanggung jawab" testId="v6-jurisdictions">
        {(data?.jurisdictions ?? []).map((j, i) => <p key={i}>{j.adminArea} · {j.roadStatus}{j.decreeRefs.length ? <span className="v5-caption"> · {j.decreeRefs.join('; ')}</span> : null}</p>)}
      </Card>
      {admin}
    </>
  );
}

export const stateId = (s: V5State) => V5_STATE_LABELS[s].id;
