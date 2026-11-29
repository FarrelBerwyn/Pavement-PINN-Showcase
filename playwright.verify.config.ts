/**
 * Flow proof suite (MISI_PUTARAN_2 §E): the production bundle (dist/server.cjs, NODE_ENV=production,
 * DEMO_AUTH=false, a random SESSION_SECRET, a throw-away DATA_DIR) with the real inference service on
 * port 8100. Specs under e2e-verify/ write their evidence to verification/.
 *
 *   VITE_BASE_PATH=/ npm run build && npx playwright test -c playwright.verify.config.ts
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

const APP_PORT = Number(process.env.VERIFY_APP_PORT ?? 5390);
const PY_PORT = Number(process.env.VERIFY_PY_PORT ?? 8100);
const DATA_DIR = process.env.VERIFY_DATA_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pp-verify-'));
const OUT = path.resolve(process.env.VERIFY_OUT ?? 'verification');
const ARTIFACT_DIR = path.join('test-results', `verify-${Date.now()}`);
process.env.VERIFY_DATA_DIR = DATA_DIR;
process.env.VERIFY_OUT = OUT;
process.env.VERIFY_APP_PORT = String(APP_PORT);
process.env.VERIFY_PY_PORT = String(PY_PORT);
fs.mkdirSync(path.join(OUT, 'screens'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'logs', 'flows'), { recursive: true });

const builtIndex = path.join('dist', 'index.html');
if (!fs.existsSync(builtIndex) || !/src="\/assets\//.test(fs.readFileSync(builtIndex, 'utf8'))) {
  throw new Error('dist/ is missing or was not built for base "/". Run: VITE_BASE_PATH=/ npm run build');
}
if (!fs.existsSync(path.join(DATA_DIR, 'test-access.local.json'))) {
  execFileSync(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('scripts/v6-create-workspaces.ts'), DATA_DIR], { stdio: 'inherit' });
}

const python = process.platform === 'win32' ? 'inference/.venv/Scripts/python.exe' : 'inference/.venv/bin/python';
const chrome = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe')
].find((candidate) => !!candidate && fs.existsSync(candidate));
const sessionSecret = randomBytes(32).toString('hex');

export default defineConfig({
  testDir: 'e2e-verify',
  timeout: 300_000,
  expect: { timeout: 45_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: path.join(OUT, 'logs', 'playwright-verify.json') }]],
  outputDir: path.join(ARTIFACT_DIR, 'runner'),
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}/`,
    viewport: { width: 1280, height: 800 },
    screenshot: 'only-on-failure',
    actionTimeout: 45_000,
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
      env: {
        DATA_DIR, PORT: String(APP_PORT), VITE_BASE_PATH: '/', NODE_ENV: 'production', NODE_TEST_CONTEXT: 'playwright',
        DEMO_AUTH: 'false', SESSION_SECRET: sessionSecret, INFERENCE_URL: `http://127.0.0.1:${PY_PORT}`,
        // Many separate citizens from one test IP in a few minutes; the production default is 10/min.
        'V5_SESSION-ISSUE_LIMIT': '500', 'V5_CASE-SUBMIT_LIMIT': '500', 'V5_EVIDENCE-UPLOAD_LIMIT': '2000', V5_WRITE_LIMIT: '5000', V5_PUBLIC_HEAVY_LIMIT: '1000', V6_PRICES_LIMIT: '1000', V6_WRITE_LIMIT: '1000', V6_LOGIN_LIMIT: '1000',
        PLAYWRIGHT_CHROMIUM_EXECUTABLE: chrome ?? ''
      },
      reuseExistingServer: false,
      timeout: 180_000
    }
  ]
});
