import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const appPort = Number(process.env.FG4_REVIEWER_APP_PORT ?? 5314);
const dataDir = process.env.FG4_REVIEWER_DATA_DIR ?? 'eval/fg4_active_flow_20261126/e2e-data-3';
const artifactDir = process.env.FG4_REVIEWER_ARTIFACT_DIR ?? 'eval/fg4_active_flow_20261126/reviewer-artifacts';
fs.mkdirSync(path.join(artifactDir, 'screens'), { recursive: true });
const chrome = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')
].find((candidate) => !!candidate && fs.existsSync(candidate));

export default defineConfig({
  testDir: 'eval/fg4_active_flow_20261126/e2e-reviewer',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: [['list']],
  outputDir: path.join(artifactDir, 'runner'),
  use: {
    baseURL: `http://127.0.0.1:${appPort}/PavementPinn/`,
    viewport: { width: 1440, height: 1000 },
    screenshot: 'only-on-failure',
    launchOptions: chrome ? { executablePath: chrome, args: ['--no-proxy-server'] } : { args: ['--no-proxy-server'] }
  },
  webServer: {
    command: `npm run dev -- --port ${appPort} --independent --data-dir ${dataDir.replaceAll('\\', '/')}`,
    url: `http://127.0.0.1:${appPort}/api/health`,
    env: { DATA_DIR: dataDir, VITE_BASE_PATH: '/', DEMO_AUTH: 'false' },
    reuseExistingServer: true,
    timeout: 120_000
  }
});
