/** Screenshots of the current staff portal after a real code + PIN sign-in. */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { signInAs } from './testSupport';

const OUT = process.env.E2E_ARTIFACT_DIR ?? 'test-results/e2e-local';
fs.mkdirSync(OUT, { recursive: true });

test('capture current staff workspace screens as an Operations Manager', async ({ page }) => {
  await signInAs(page, 'OM');
  const modules = ['today', 'inbox', 'work', 'cost', 'monitor', 'report', 'audit', 'team', 'settings'];
  for (const module of modules) {
    await page.goto(`/kerja/m/${module}/`);
    await expect(page.locator('.v5-page')).toBeVisible();
    await expect(page.locator('.v5-page')).not.toContainText('Memuat…');
    await page.screenshot({ path: path.join(OUT, `om-${module}.png`), fullPage: true });
  }
  await expect(page.getByTestId('v6-agency-name')).toContainText('Dinas PUPR Kabupaten Karawang');
  await expect(page.getByTestId('v5-role-name')).toHaveText('OM');
});
