import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

const root = 'eval/fg4_active_flow_20261126/e2e-final';
const appPort = Number(process.env.FG4_FINAL_APP_PORT ?? 5331);
const dataDir = path.resolve(process.env.FG4_FINAL_DATA_DIR ?? path.join(root, 'data'));
const frontendDir = path.resolve(process.env.FG4_FINAL_FRONTEND_DIR ?? path.join(root, 'frontend-run-01'));
const artifactDir = path.resolve(process.env.FG4_FINAL_ARTIFACT_DIR ?? path.join(root, 'artifacts'));
const reportDir = path.resolve(process.env.FG4_FINAL_REPORT_DIR ?? path.join(root, 'html-report'));
const chrome = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')
].find((candidate) => !!candidate && fs.existsSync(candidate));

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(root, 'control'), { recursive: true });
fs.mkdirSync(artifactDir, { recursive: true });
if (!fs.existsSync(path.join(dataDir, 'test-access.local.json'))) {
  execFileSync(process.execPath, [
    path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('scripts/v6-create-workspaces.ts'),
    dataDir
  ], { stdio: 'inherit' });
}

export default defineConfig({
  testDir: path.join(root, 'specs'),
  testMatch: '**/*.spec.ts',
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  fullyParallel: false,
  reporter: [['list'], ['html', { outputFolder: reportDir, open: 'never' }]],
  outputDir: artifactDir,
  use: {
    baseURL: `http://127.0.0.1:${appPort}/`,
    viewport: { width: 1440, height: 1000 },
    screenshot: 'only-on-failure',
    trace: process.env.FG4_FINAL_MANUAL_TRACE === 'true' ? 'off' : 'on',
    geolocation: { latitude: -6.2006, longitude: 106.8574, accuracy: 8 },
    permissions: ['geolocation', 'camera'],
    launchOptions: { ...(chrome ? { executablePath: chrome } : {}), args: ['--no-proxy-server'] }
  },
  webServer: {
    command: `"${process.execPath}" "${path.resolve('node_modules/tsx/dist/cli.mjs')}" "${path.resolve(root, 'fg4-e2e-server.ts')}" --port ${appPort}`,
    url: `http://127.0.0.1:${appPort}/api/health`,
    env: {
      DATA_DIR: dataDir,
      PORT: String(appPort),
      FG4_FINAL_API_PORT: String(Number(process.env.FG4_FINAL_API_PORT ?? appPort + 1)),
      FG4_FINAL_FRONTEND_DIR: frontendDir,
      VITE_BASE_PATH: '/',
      DEMO_AUTH: 'false',
      NODE_TEST_CONTEXT: 'playwright',
      DISABLE_HMR: 'true'
    },
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: 'SIGINT', timeout: 10_000 }
  }
});
