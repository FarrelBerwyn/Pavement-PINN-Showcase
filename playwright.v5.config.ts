/** Isolated golden path for the live camera, citizen report and V6 staff workflow. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

const APP_PORT = Number(process.env.V5_E2E_APP_PORT ?? 5310);
const PY_PORT = Number(process.env.V5_E2E_PY_PORT ?? 8180);
const runId = `${Date.now()}-${process.pid}`;
const DATA_DIR = process.env.V5_DATA_DIR ?? path.join('.data', `e2e-v5-security-${runId}`);
const ARTIFACT_DIR = process.env.V5_ARTIFACT_DIR ?? path.join('test-results', `e2e-v5-security-${runId}`);
const SHOTS = path.join(ARTIFACT_DIR, 'screens');
fs.mkdirSync(SHOTS, { recursive: true });
process.env.V5_DATA_DIR = DATA_DIR;
process.env.V5_ARTIFACT_DIR = ARTIFACT_DIR;
process.env.V5_SCREENSHOT_DIR = SHOTS;

// The e2e server serves the SPA at "/". A bundle built for GitHub Pages (base /PavementPinn/) loads
// no scripts there and every test would time out on a blank page, so stop early and say why.
const builtIndex = path.join('dist', 'index.html');
if (!fs.existsSync(builtIndex) || !/src="\/assets\//.test(fs.readFileSync(builtIndex, 'utf8'))) {
  throw new Error('dist/ is missing or was not built for base "/". Run: VITE_BASE_PATH=/ npm run build');
}

// Generate random test-only staff credentials under this run's isolated store.
if (!fs.existsSync(path.join(DATA_DIR, 'test-access.local.json'))) {
  execFileSync(process.execPath, [
    path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('scripts/v6-create-workspaces.ts'),
    DATA_DIR
  ], { stdio: 'inherit' });
}

const python = process.platform === 'win32' ? 'inference/.venv/Scripts/python.exe' : 'inference/.venv/bin/python';
const chrome = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')
].find((candidate) => !!candidate && fs.existsSync(candidate));

export default defineConfig({
  testDir: 'e2e-v5',
  timeout: 240_000,
  expect: { timeout: 45_000 },
  fullyParallel: false,
  workers: 1,
  maxFailures: 0,
  reporter: [['list']],
  outputDir: path.join(ARTIFACT_DIR, 'runner'),
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}/`,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    geolocation: { latitude: -6.2006, longitude: 106.8574, accuracy: 8 },
    permissions: ['geolocation', 'camera'],
    screenshot: 'only-on-failure',
    actionTimeout: 45_000,
    // Was a top-level key, which Playwright ignores; it belongs here.
    navigationTimeout: 60_000,
    launchOptions: {
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
      ...(chrome ? { executablePath: chrome } : {})
    }
  },
  webServer: [
    {
      command: `"${python}" -m uvicorn app.main:app --app-dir inference --port ${PY_PORT}`,
      url: `http://127.0.0.1:${PY_PORT}/v1/geometry/health`,
      reuseExistingServer: false,
      timeout: 180_000
    },
    {
      command: 'node dist/server.cjs',
      url: `http://127.0.0.1:${APP_PORT}/api/health`,
      // Every spec is a new citizen device from 127.0.0.1; the production default (10 registrations per
      // address per hour) would refuse the 11th. Raised for this isolated test server only.
      env: { DATA_DIR, PORT: String(APP_PORT), VITE_BASE_PATH: '/', NODE_ENV: 'production', NODE_TEST_CONTEXT: 'playwright', DEMO_AUTH: 'false', WORKFLOW_REGISTER_LIMIT: '500', INFERENCE_URL: `http://127.0.0.1:${PY_PORT}`, PLAYWRIGHT_CHROMIUM_EXECUTABLE: chrome ?? '' },
      reuseExistingServer: false,
      timeout: 180_000
    }
  ]
});
