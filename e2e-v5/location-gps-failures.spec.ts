/**
 * Policy A (a citizen report needs a fresh device GPS fix) under every browser GPS failure, in a real
 * browser against the production bundle. The Geolocation API is replaced by a controllable fake so
 * each failure (no API, GPS off, timeout, permission revoked mid-session, stale fix) is reproducible.
 * For each: the citizen gets the correct explanation, nothing is sent while the claim is ineligible,
 * the report content is kept, and the flow recovers once a fresh fix exists.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

type GeoMode = 'ok' | 'absent' | 'unavailable' | 'timeout' | 'denied';

async function prepare(context: BrowserContext, mode: GeoMode, ageMs = 0) {
  await context.addInitScript(({ mode, ageMs }) => {
    const ctl = { mode, ageMs, lat: -6.2006, lon: 106.8574, acc: 8, watchers: [] as { s: PositionCallback; e?: PositionErrorCallback | null }[] };
    (window as unknown as { __geo: typeof ctl & { emit(): void } }).__geo = Object.assign(ctl, {
      emit() { ctl.watchers.forEach((w) => deliver(w.s, w.e)); }
    });
    const codes = { denied: 1, unavailable: 2, timeout: 3 } as const;
    const position = () => ({ coords: { latitude: ctl.lat, longitude: ctl.lon, accuracy: ctl.acc, altitude: null, altitudeAccuracy: null, heading: null, speed: null, toJSON() { return this; } }, timestamp: Date.now() - ctl.ageMs, toJSON() { return this; } }) as unknown as GeolocationPosition;
    const error = (code: number) => ({ code, message: 'simulated', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }) as GeolocationPositionError;
    function deliver(s: PositionCallback, e?: PositionErrorCallback | null) {
      if (ctl.mode === 'ok') s(position());
      else if (ctl.mode !== 'absent') e?.(error(codes[ctl.mode as keyof typeof codes]));
    }
    const geo = {
      getCurrentPosition: (s: PositionCallback, e?: PositionErrorCallback | null) => { setTimeout(() => deliver(s, e), 50); },
      watchPosition: (s: PositionCallback, e?: PositionErrorCallback | null) => { const id = ctl.watchers.push({ s, e }); setTimeout(() => deliver(s, e), 50); return id; },
      clearWatch: () => undefined
    };
    Object.defineProperty(Navigator.prototype, 'geolocation', { configurable: true, get: () => (ctl.mode === 'absent' ? undefined : geo) });
    let scene = Math.floor(Math.random() * 1e6);
    navigator.mediaDevices.getUserMedia = async () => {
      scene += 1;
      const canvas = document.createElement('canvas');
      canvas.width = 800; canvas.height = 600;
      const ctx = canvas.getContext('2d')!;
      let seed = scene * 2654435761;
      const next = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
      for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) { const v = Math.floor(next() * 255); ctx.fillStyle = `rgb(${v},${v},${v})`; ctx.fillRect(x * 50, y * 50, 50, 50); }
      const stream = canvas.captureStream(5);
      setInterval(() => { const p = ctx.getImageData(0, 0, 1, 1); ctx.putImageData(p, 0, 0); }, 200);
      return stream;
    };
    localStorage.setItem('pp-onboarded', '1');
    localStorage.setItem('pp-map-coach', '1');
  }, { mode, ageMs });
}

/** Counts location-integrity and case submissions, which must not happen for an ineligible claim. */
function countSubmissions(page: Page) {
  const seen = { preflight: 0, cases: 0 };
  page.on('request', (r) => {
    if (r.method() !== 'POST') return;
    const p = new URL(r.url()).pathname;
    if (p === '/api/v5/location-integrity/preflight') seen.preflight++;
    if (p === '/api/v5/cases') seen.cases++;
  });
  return seen;
}

async function reachSendStep(page: Page) {
  await page.goto('/beranda/');
  await expect(page.getByRole('heading', { name: /Lihat jalan rusak\?/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: /^Laporkan jalan rusak$/ }).first().click();
  await page.waitForURL(/peta/);
  await page.getByTestId('report-open-camera').click();
  await page.waitForFunction(() => { const v = document.querySelector('video'); return !!v && v.readyState >= 2 && v.videoWidth > 0; }, undefined, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Ambil Foto Kerusakan Jalan' }).click();
  await expect(page.getByRole('heading', { name: 'Konfirmasi Foto' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Lanjutkan' }).click();
  await expect(page.getByTestId('road-owner')).toBeVisible({ timeout: 90_000 });
  await page.getByLabel('Jenis kerusakan').selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
}
/** Change the simulated device; `emit` also pushes the new state to running position watches. */
const setGeo = (page: Page, patch: Partial<{ mode: GeoMode; ageMs: number }>, emit = true) => page.evaluate(({ p, emit }) => {
  const g = (window as unknown as { __geo: { emit(): void } & Record<string, unknown> }).__geo;
  Object.assign(g, p);
  if (emit) g.emit();
}, { p: patch, emit });

for (const c of [
  { mode: 'absent' as const, label: 'a browser without the Geolocation API', gpsText: 'tidak mendukung Geolocation' },
  { mode: 'unavailable' as const, label: 'device GPS switched off (POSITION_UNAVAILABLE)', gpsText: 'Sinyal GPS perangkat tidak tersedia' },
  { mode: 'timeout' as const, label: 'a GPS request that times out', gpsText: 'Waktu permintaan GPS habis' }
]) {
  test(`Policy A, ${c.label}: correct explanation, nothing is sent, the report is kept`, async ({ page, context }) => {
    await prepare(context, c.mode);
    const seen = countSubmissions(page);
    await reachSendStep(page);
    // The specific GPS problem is explained, and sending stays disabled with the reason next to it.
    await expect(page.getByText(c.gpsText).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Kirim laporan' })).toBeDisabled();
    await expect(page.getByText('Kirim laporan aktif setelah lokasi GPS perangkat diperoleh').first()).toBeVisible();
    expect(seen).toEqual({ preflight: 0, cases: 0 });
    await expect(page.getByLabel('Jenis kerusakan')).toHaveValue('POTHOLE');
  });
}

test('Policy A, permission revoked while the form is open: a persistent notice, and "Coba lagi" recovers', async ({ page, context }) => {
  await prepare(context, 'ok');
  await reachSendStep(page);
  await setGeo(page, { mode: 'denied' });
  const notice = page.getByTestId('location-permission-denied');
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await expect(notice).toContainText('Laporan memerlukan GPS perangkat');
  await page.waitForTimeout(6_000); // a transient error would have cleared itself by now
  await expect(notice).toBeVisible();
  // Location is allowed again in the browser settings; the citizen taps "Coba lagi".
  await setGeo(page, { mode: 'ok' }, false);
  await page.getByTestId('location-permission-retry').click();
  await expect(notice).toHaveCount(0, { timeout: 15_000 });
});

test('Policy A, stale fix: refused with the stale explanation, a fresh fix is requested, then the check runs', async ({ page, context }) => {
  await prepare(context, 'ok', 5 * 60_000);
  const seen = countSubmissions(page);
  await reachSendStep(page);
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  await expect(page.getByText('Lokasi GPS sudah lebih dari 2 menit').first()).toBeVisible({ timeout: 10_000 });
  expect(seen).toEqual({ preflight: 0, cases: 0 });
  // The device now delivers a fresh fix; the form already asked for one after the refusal.
  await setGeo(page, { ageMs: 0 });
  await expect.poll(async () => {
    // Once the check has gone out the confirmation dialog covers the button: stop clicking.
    if (seen.preflight === 0) await page.getByRole('button', { name: 'Kirim laporan' }).click({ timeout: 2_000 }).catch(() => undefined);
    return seen.preflight;
  }, { timeout: 30_000, intervals: [1_000, 2_000, 3_000] }).toBeGreaterThan(0);
  await expect(page.getByTestId('location-preflight')).toBeVisible();
  expect(seen.cases).toBe(0);

  // Complete the lifecycle: the check answers for the fresh fix, the citizen confirms, and the report
  // is bound to exactly that assessment and capture session. The stale fix never reached the server.
  await expect(page.getByTestId('location-preflight-result')).toBeVisible({ timeout: 30_000 });
  const checkedId = await page.getByTestId('location-preflight-result').getAttribute('data-assessment-id');
  expect(checkedId).toMatch(/^LIP1-/);
  await page.getByTestId('location-confirm-checkbox').check();
  const [casesRequest, casesResponse] = await Promise.all([
    page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/v5/cases'),
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v5/cases'),
    page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click()
  ]);
  const sentBody = casesRequest.postDataJSON() as { locationCapturedAt: string; captureSessionId: string; locationConfirmation: { assessmentId: string } };
  expect(Date.now() - Date.parse(sentBody.locationCapturedAt), 'the report carries the fresh fix, not the stale one').toBeLessThan(120_000);
  expect(sentBody.locationConfirmation.assessmentId, 'the confirmation names the check the citizen saw').toBe(checkedId);
  const reply = (await casesResponse.json()) as { data: { state: string; locationIntegrityP1: { confirmedAssessmentId: string; stage: string } } };
  expect(reply.data.state).toBe('TRIAGE');
  expect(reply.data.locationIntegrityP1.stage).toBe('SUBMISSION');
  expect(reply.data.locationIntegrityP1.confirmedAssessmentId, 'bound to the same assessment (same capture session) on the server').toBe(checkedId);
  expect(seen.preflight, 'exactly one check: the stale fix was never assessed').toBe(1);
  expect(seen.cases).toBe(1);
});
