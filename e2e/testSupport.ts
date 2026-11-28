import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';

type StaffFixture = { id: string; code: string; pin: string };
type StaffRole = 'OM' | 'FE' | 'AUDITOR';

const ids: Record<StaffRole, string> = {
  OM: 'dpupr-karawang-om1',
  FE: 'dpupr-karawang-fe1',
  AUDITOR: 'dpupr-karawang-auditor'
};

function fixture(role: StaffRole): StaffFixture {
  const dataDir = process.env.E2E_DATA_DIR;
  if (!dataDir) throw new Error('E2E_DATA_DIR must point to an isolated Playwright data directory.');
  const file = path.join(dataDir, 'test-access.local.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8')) as StaffFixture[];
  const match = rows.find((row) => row.id === ids[role]);
  if (!match) throw new Error(`Missing isolated E2E staff fixture for role ${role}.`);
  return match;
}

/** Uses the production login form and real v6 endpoints; no injected session or auth mock. */
export async function signInAs(page: Page, role: StaffRole): Promise<void> {
  const access = fixture(role);
  await page.addInitScript(() => {
    localStorage.setItem('pp-onboarded', '1');
    localStorage.setItem('pp-map-coach', '1');
  });
  // The app may keep external tile/font connections open; login readiness is asserted by the
  // code/PIN controls below, so waiting for every load event is not a useful readiness signal.
  await page.goto('/login/', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('v6-code').fill(access.code);
  await page.getByTestId('v6-code-next').click();
  await expect(page.getByTestId('v6-pin')).toBeVisible();
  await page.getByTestId('v6-pin').fill(access.pin);
  await page.getByTestId('v6-pin-ok').click();
  await page.waitForURL(/\/kerja\//);
  await expect(page.getByTestId('v6-agency-name')).toContainText('Dinas PUPR Kabupaten Karawang');
  await expect(page.getByTestId('v5-role-name')).toHaveText(role === 'AUDITOR' ? 'Auditor' : role);

  // Confirm the browser-held session is accepted by the protected server endpoint.
  const result = await page.evaluate(async () => {
    const token = localStorage.getItem('pp-v6-staff-session');
    const response = await fetch('/api/v5/me', { headers: token ? { 'x-v5-session': token } : {} });
    return { status: response.status, data: await response.json() };
  });
  expect(result.status).toBe(200);
  expect(result.data.data.v6Role).toBe(role);
}

export async function signOutThroughUi(page: Page): Promise<void> {
  await page.getByTestId('v5-sign-out').click();
  await expect(page).toHaveURL(/\/login\//);
  await expect(page.getByTestId('v6-code')).toBeVisible();
}

export { fixture as staffFixture };
