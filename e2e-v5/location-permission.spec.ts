/**
 * Policy A (GPS required for citizen reports) and the location-permission UX, real browser against
 * the production bundle.
 *
 *  Group 1, real browser permission (geolocation not granted): persistent notice with steps,
 *  "Coba lagi" while still denied, input <-> review consistency, no report without GPS, a typed
 *  address cannot stand in, then permission granted -> fix -> report created with that fix.
 *
 *  Group 2, a controlled geolocation stub (permission granted at browser level): GPS on but no
 *  position keeps the "not available" notice and blocks sending; repeated "Coba lagi" taps start
 *  one request only; positions coming back restore eligibility.
 */
import fs from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const screenshots = process.env.V5_SCREENSHOT_DIR ?? 'test-results/v5-screens';
const POINT = { latitude: -6.2006, longitude: 106.8574, accuracy: 8 };

type Json = Record<string, any>;

async function prepareCitizen(context: BrowserContext) {
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 800; canvas.height = 600;
      const ctx = canvas.getContext('2d')!;
      let seed = Math.floor(Math.random() * 1e6) + 1;
      const next = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
      for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) {
        const shade = Math.floor(next() * 255);
        ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
        ctx.fillRect(x * 50, y * 50, 50, 50);
      }
      const stream = canvas.captureStream(5);
      setInterval(() => { const pixel = ctx.getImageData(0, 0, 1, 1); ctx.putImageData(pixel, 0, 0); }, 200);
      return stream;
    };
    localStorage.setItem('pp-onboarded', '1');
    localStorage.setItem('pp-map-coach', '1');
  });
}

/** Every POST /api/v5/cases request body and response, in order. */
function recordCases(page: Page) {
  const requests: Json[] = [];
  const responses: { status: number; body: Json }[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v5/cases') requests.push(r.postDataJSON()); });
  page.on('response', async (r) => {
    if (r.request().method() !== 'POST' || new URL(r.url()).pathname !== '/api/v5/cases') return;
    try { responses.push({ status: r.status(), body: await r.json() }); } catch { /* asserted below */ }
  });
  return { requests, responses };
}

async function openFormAndPhotograph(page: Page) {
  await page.goto('/beranda/');
  await expect(page.getByRole('heading', { name: /Lihat jalan rusak\?/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: /^Laporkan jalan rusak$/ }).first().click();
  await page.waitForURL(/peta/);
  await page.getByTestId('report-open-camera').click();
  await expect(page.getByRole('heading', { name: 'Lapor jalan rusak' })).toBeVisible();
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return !!video && video.readyState >= 2 && video.videoWidth > 0;
  }, undefined, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Ambil Foto Kerusakan Jalan' }).click();
  await expect(page.getByRole('heading', { name: 'Konfirmasi Foto' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Lanjutkan' }).click();
  await expect(page.getByTestId('road-owner')).toBeVisible({ timeout: 90_000 });
  await page.getByLabel('Jenis kerusakan').selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
}

/** Review -> INPUT -> review (re-runs the photo check). */
async function roundTripThroughInput(page: Page, onInput: () => Promise<void>) {
  await page.getByRole('button', { name: 'Kembali' }).first().click();
  await expect(page.getByRole('button', { name: 'Lanjutkan' })).toBeVisible();
  await onInput();
  await page.getByRole('button', { name: 'Lanjutkan' }).click();
  await expect(page.getByTestId('road-owner')).toBeVisible({ timeout: 90_000 });
  const type = page.getByLabel('Jenis kerusakan');
  if (!(await type.inputValue().catch(() => ''))) await type.selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
}

async function submitThroughConfirmation(page: Page) {
  await page.getByTestId('report-submit').click();
  await expect(page.getByTestId('location-preflight-result').or(page.getByTestId('location-preflight-unavailable'))).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('location-confirm-checkbox').check();
  await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
}

test.describe('real browser permission', () => {
  // Camera only: geolocation is not granted, so the browser denies every location request.
  test.use({ permissions: ['camera'] });

  test('denied: persistent notice on both steps, no report without GPS, typed address refused; granted: report sent with the fix', async ({ page, context }) => {
    await prepareCitizen(context);
    const cases = recordCases(page);
    await openFormAndPhotograph(page);

    // E2E 1: persistent notice with the steps.
    const notice = page.getByTestId('location-permission-denied');
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice).toContainText('Izin lokasi diperlukan');
    await expect(notice).toContainText('ubah menjadi Izinkan');
    await page.waitForTimeout(6_000);
    await expect(notice).toBeVisible();
    // E2E 9: a denied permission is not a location-integrity signal.
    await expect(page.getByTestId('fake-gps-warning-dialog')).toHaveCount(0);
    // E2E 6: no submission without GPS (button disabled, explanation shown, no request sent).
    await expect(page.getByTestId('report-submit')).toBeDisabled();
    await expect(page.getByTestId('gps-required-hint')).toBeVisible();
    await notice.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${screenshots}/policy-a-01-denied-review.png` });

    // E2E 2: "Coba lagi" while still denied keeps the notice (permanent denial -> settings steps).
    await page.getByTestId('location-permission-retry').click();
    await page.waitForTimeout(2_000);
    await expect(notice).toBeVisible();
    await expect(page.getByTestId('report-submit')).toBeDisabled();

    // E2E 5 + 7: review -> INPUT keeps the notice; a typed address there cannot stand in for GPS.
    await roundTripThroughInput(page, async () => {
      await expect(notice).toBeVisible();
      await page.screenshot({ path: `${screenshots}/policy-a-02-denied-input.png` });
      await page.locator('#report-location').fill('Jalan Contoh No. 1, Jakarta');
    });
    await expect(notice).toBeVisible();
    await expect(page.getByTestId('report-submit')).toBeDisabled();
    expect(cases.requests.length, 'no report request was sent without GPS').toBe(0);

    // Permission granted: the GPS answer (not the permission alone) clears the notice.
    await context.grantPermissions(['geolocation', 'camera']);
    await context.setGeolocation(POINT);
    const retry = page.getByTestId('location-permission-retry');
    if (await retry.isVisible().catch(() => false)) await retry.click().catch(() => undefined);
    await expect(notice).toBeHidden({ timeout: 20_000 });
    // E2E 4: success state, submission eligible again.
    await expect(page.getByTestId('gps-fix-ok')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('report-submit')).toBeEnabled();
    await page.getByTestId('gps-fix-ok').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${screenshots}/policy-a-03-fix-ok.png` });

    // E2E 8: the report is created with the device fix, not the typed address or an old point.
    await submitThroughConfirmation(page);
    expect(cases.requests.length).toBe(1);
    const sent = cases.requests[0];
    expect(sent.locationSource).toBe('device_gps');
    expect(Math.abs(sent.lat - POINT.latitude)).toBeLessThan(1e-4);
    expect(Math.abs(sent.lon - POINT.longitude)).toBeLessThan(1e-4);
    expect(Date.now() - Date.parse(sent.locationCapturedAt)).toBeLessThan(120_000);
    const created = cases.responses[0];
    expect(created.status).toBe(200);
    // E2E 9/10: the earlier denial produced no mock status and no warning modal.
    expect(created.body.data.locationIntegrity.status).not.toBe('MOCK_DETECTED');
    expect(created.body.data.locationIntegrityP1.status).not.toBe('MOCK_DETECTED');
    await expect(page.getByTestId('fake-gps-warning-dialog')).toHaveCount(0);
    await page.screenshot({ path: `${screenshots}/policy-a-04-sent.png` });
    fs.writeFileSync(`${screenshots}/policy-a-real-permission-requests.json`, JSON.stringify({ requests: cases.requests.map((r) => ({ ...r, evidenceIds: '[redacted]', gpsSamples: r.gpsSamples?.length ?? 0 })), responses: cases.responses.map((r) => ({ status: r.status, locationIntegrity: r.body.data?.locationIntegrity, p1Status: r.body.data?.locationIntegrityP1?.status, error: r.body.error })) }, null, 2));
  });
});

test.describe('controlled geolocation', () => {
  test.use({ permissions: ['geolocation', 'camera'] });

  /** Replaces the browser geolocation with a stub driven by window.__geo.mode. */
  async function stubGeolocation(context: BrowserContext) {
    await context.addInitScript(({ lat, lon, acc }) => {
      const w = window as unknown as { __geo: { mode: 'denied' | 'unavailable' | 'ok'; inflight: number; maxInflight: number; calls: number } };
      w.__geo = { mode: 'unavailable', inflight: 0, maxInflight: 0, calls: 0 };
      const err = (code: number) => ({ code, message: 'stub', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }) as unknown as GeolocationPositionError;
      const pos = () => ({ coords: { latitude: lat, longitude: lon, accuracy: acc, speed: null, altitude: null, heading: null, altitudeAccuracy: null }, timestamp: Date.now() }) as unknown as GeolocationPosition;
      const answer = (ok: PositionCallback, fail?: PositionErrorCallback | null) => {
        if (w.__geo.mode === 'ok') ok(pos()); else fail?.(err(w.__geo.mode === 'denied' ? 1 : 2));
      };
      const geo = navigator.geolocation;
      geo.getCurrentPosition = (ok, fail, options) => {
        // Only the report form's own one-shot request is counted (other features use other options).
        const counted = options?.timeout === 10_000 && options?.maximumAge === 0;
        if (counted) { w.__geo.calls += 1; w.__geo.inflight += 1; w.__geo.maxInflight = Math.max(w.__geo.maxInflight, w.__geo.inflight); }
        setTimeout(() => { if (counted) w.__geo.inflight -= 1; answer(ok, fail); }, 700);
      };
      let nextId = 1;
      const timers = new Map<number, ReturnType<typeof setInterval>>();
      geo.watchPosition = (ok, fail) => {
        const id = nextId++;
        setTimeout(() => answer(ok, fail), 300);
        timers.set(id, setInterval(() => answer(ok, fail), 1_000));
        return id;
      };
      geo.clearWatch = (id) => { clearInterval(timers.get(id)); timers.delete(id); };
    }, { lat: POINT.latitude, lon: POINT.longitude, acc: POINT.accuracy });
  }
  const geoState = (page: Page) => page.evaluate(() => (window as unknown as { __geo: { mode: string; inflight: number; maxInflight: number; calls: number } }).__geo);
  const setMode = (page: Page, mode: 'denied' | 'unavailable' | 'ok') => page.evaluate((m) => { (window as unknown as { __geo: { mode: string } }).__geo.mode = m; }, mode);

  test('GPS on but no position keeps the notice and blocks sending; repeated taps start one request; positions back restore eligibility', async ({ page, context }) => {
    await prepareCitizen(context);
    await stubGeolocation(context);
    const cases = recordCases(page);
    await openFormAndPhotograph(page);

    // E2E 3: permission granted, provider off -> "not available" notice, not the permission notice.
    const unavailable = page.getByTestId('gps-error-review');
    await expect(unavailable).toBeVisible({ timeout: 20_000 });
    await expect(unavailable).toContainText('Sinyal GPS perangkat tidak tersedia');
    await expect(page.getByTestId('location-permission-denied')).toHaveCount(0);
    await page.waitForTimeout(6_000);
    await expect(unavailable).toBeVisible();
    await expect(page.getByTestId('report-submit')).toBeDisabled();
    await unavailable.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${screenshots}/policy-a-05-provider-unavailable.png` });

    // E2E 2 (concurrency): denied -> three synchronous taps on "Coba lagi" start one request.
    await setMode(page, 'denied');
    const notice = page.getByTestId('location-permission-denied');
    await expect(notice).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(1_500);
    const before = await geoState(page);
    await page.evaluate(() => {
      (window as unknown as { __geo: { maxInflight: number } }).__geo.maxInflight = 0;
      const button = document.querySelector<HTMLButtonElement>('[data-testid="location-permission-retry"]')!;
      button.click(); button.click(); button.click();
    });
    await page.waitForTimeout(1_500);
    const after = await geoState(page);
    expect(after.calls - before.calls, 'three taps, one GPS request').toBe(1);
    expect(after.maxInflight, 'never two requests at once').toBe(1);
    await expect(notice).toBeVisible();
    expect(cases.requests.length).toBe(0);

    // Positions come back: the form takes its own fresh fix and sending is allowed again.
    await setMode(page, 'ok');
    await expect(notice).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId('gps-fix-ok')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('report-submit')).toBeEnabled();
    const final = await geoState(page);
    expect(final.maxInflight).toBeLessThanOrEqual(1);
    await page.getByTestId('gps-fix-ok').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${screenshots}/policy-a-06-recovered.png` });
  });
});
