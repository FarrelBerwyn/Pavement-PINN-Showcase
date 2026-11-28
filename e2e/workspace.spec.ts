/** Browser-level authentication, session and role access for the active V6 staff portal. */
import { expect, test, type Page } from '@playwright/test';
import { signInAs, staffFixture } from './testSupport';

async function apiAs(page: Page, endpoint: string, method = 'GET', body?: unknown) {
  return page.evaluate(async ({ endpoint, method, body }) => {
    const token = localStorage.getItem('pp-v6-staff-session');
    const response = await fetch(endpoint, {
      method,
      headers: {
        ...(token ? { 'x-v5-session': token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
  }, { endpoint, method, body });
}

test('Operations Manager signs in through code and PIN; the server session survives refresh', async ({ page }) => {
  await signInAs(page, 'OM');
  await page.goto('/kerja/m/team/');
  await expect(page.getByTestId('v6-team')).toBeVisible();
  await expect(page.getByTestId('v6-staff-add')).toBeVisible();
  expect((await apiAs(page, '/api/v6/team')).status).toBe(200);
  await page.reload();
  await expect(page.getByTestId('v5-role-name')).toHaveText('OM');
  expect((await apiAs(page, '/api/v6/team')).status).toBe(200);
});

test('Field Engineer is denied team writes; Auditor can read but cannot write team data', async ({ page }) => {
  await signInAs(page, 'FE');
  await expect(page.getByTestId('v6-side-team')).toHaveCount(0);
  const fieldWrite = await apiAs(page, '/api/v6/team', 'POST', { name: 'Tidak boleh dibuat', title: 'Uji', role: 'FE' });
  expect(fieldWrite.status).toBe(403);
  await expect(page.getByTestId('v6-login-error')).toHaveCount(0);
  await page.getByTestId('v5-sign-out').click();
  await expect(page).toHaveURL(/\/login\//);
  await signInAs(page, 'AUDITOR');
  await page.goto('/kerja/m/team/');
  await expect(page.getByTestId('v6-team')).toBeVisible();
  await expect(page.getByTestId('v6-staff-add')).toHaveCount(0);
  expect((await apiAs(page, '/api/v6/team')).status).toBe(200);
  const write = await apiAs(page, '/api/v6/team', 'POST', { name: 'Tidak boleh dibuat', title: 'Uji', role: 'FE' });
  expect(write.status).toBe(403);
});

test('anonymous visitors are redirected from staff pages and cannot read staff endpoints', async ({ page }) => {
  await page.goto('/kerja/m/team/');
  await expect(page).toHaveURL(/\/login\//);
  await expect(page.getByTestId('v6-code')).toBeVisible();
  expect((await apiAs(page, '/api/v6/team')).status).toBe(401);
  expect(await page.evaluate(() => localStorage.getItem('pp-v6-staff-session'))).toBeNull();
});

test('anonymous access, unknown code and incorrect PIN are refused without a session', async ({ page }) => {
  const valid = staffFixture('FE');
  await page.goto('/login/');
  await page.getByTestId('v6-code').fill('AAA-AAA-AAAA');
  await page.getByTestId('v6-code-next').click();
  await expect(page.getByTestId('v6-login-error')).toContainText('tidak dikenal');
  await page.getByTestId('v6-code').fill(valid.code);
  await page.getByTestId('v6-code-next').click();
  await expect(page.getByTestId('v6-pin')).toBeVisible();
  await page.getByTestId('v6-pin').fill(valid.pin === '482916' ? '739201' : '482916');
  await page.getByTestId('v6-pin-ok').click();
  await expect(page.getByTestId('v6-login-error')).toContainText('PIN salah');
  expect(await page.evaluate(() => localStorage.getItem('pp-v6-staff-session'))).toBeNull();
  expect((await apiAs(page, '/api/v6/team')).status).toBe(401);
});

test('locking requires the remembered-device PIN and logout invalidates browser access', async ({ page }) => {
  const access = staffFixture('OM');
  await signInAs(page, 'OM');
  await page.getByTestId('v6-lock').click();
  await expect(page).toHaveURL(/\/login\//);
  await expect(page.getByTestId('v6-code')).toHaveCount(0);
  await page.getByTestId('v6-pin').fill(access.pin);
  await page.getByTestId('v6-pin-ok').click();
  await page.waitForURL(/\/kerja\//);
  expect((await apiAs(page, '/api/v6/team')).status).toBe(200);

  await page.getByTestId('v5-sign-out').click();
  await expect(page).toHaveURL(/\/login\//);
  await expect(page.getByTestId('v6-code')).toBeVisible();
  expect((await apiAs(page, '/api/v6/team')).status).toBe(401);
});
