/** Isolated end-to-end run for the current code + PIN staff portal. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

const APP_PORT = Number(process.env.E2E_APP_PORT ?? 5277);
const runId = `${Date.now()}-${process.pid}`;
const DATA_DIR = process.env.E2E_DATA_DIR ?? path.join('.data', `e2e-security-${runId}`);
const ARTIFACT_DIR = process.env.E2E_ARTIFACT_DIR ?? path.join('test-results', `e2e-security-${runId}`);
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
process.env.E2E_DATA_DIR = DATA_DIR;
process.env.E2E_ARTIFACT_DIR = ARTIFACT_DIR;

// The e2e server serves the SPA at "/". A bundle built for GitHub Pages (base /PavementPinn/) loads
// no scripts there and every test would time out on a blank page, so stop early and say why.
const builtIndex = path.join('dist', 'index.html');
if (!fs.existsSync(builtIndex) || !/src="\/assets\//.test(fs.readFileSync(builtIndex, 'utf8'))) {
  throw new Error('dist/ is missing or was not built for base "/". Run: VITE_BASE_PATH=/ npm run build');
}

// This creates random test-only staff codes/PINs in a unique, gitignored run directory.
// It never clears or reuses a user's existing .data/e2e directory.
if (!fs.existsSync(path.join(DATA_DIR, 'test-access.local.json'))) {
  execFileSync(process.execPath, [
    path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('scripts/v6-create-workspaces.ts'),
    DATA_DIR
  ], { stdio: 'inherit' });
}

const chrome = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')
].find((candidate) => !!candidate && fs.existsSync(candidate));

export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  maxFailures: 0,
  reporter: [['list']],
  outputDir: path.join(ARTIFACT_DIR, 'runner'),
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}/`,
    viewport: { width: 1600, height: 1000 },
    screenshot: 'only-on-failure',
    ...(chrome ? { launchOptions: { executablePath: chrome } } : {})
  },
  webServer: {
    command: 'node dist/server.cjs',
    url: `http://127.0.0.1:${APP_PORT}/api/health`,
    env: { DATA_DIR, PORT: String(APP_PORT), VITE_BASE_PATH: '/', NODE_ENV: 'production', NODE_TEST_CONTEXT: 'playwright', DEMO_AUTH: 'false', ...(chrome ? { PLAYWRIGHT_CHROMIUM_EXECUTABLE: chrome } : {}) },
    reuseExistingServer: false,
    timeout: 180_000
  }
});
