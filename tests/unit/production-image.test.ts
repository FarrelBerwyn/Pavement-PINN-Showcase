/** The production image can do everything the app needs: the audit-report PDF in particular. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('the audit PDF works in the Docker image: playwright-core is a runtime dependency and Chromium is installed', () => {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> };
  assert.ok(pkg.dependencies['playwright-core'], 'npm ci --omit=dev must install playwright-core (server/v5/documents.ts imports it)');
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, { dev?: boolean }> };
  assert.notEqual(lock.packages['node_modules/playwright-core']?.dev, true, 'the lockfile must not mark it dev-only');
  const docker = fs.readFileSync('Dockerfile', 'utf8');
  const runtime = docker.slice(docker.lastIndexOf('FROM '));
  assert.match(runtime, /apt-get install[^\n]*\bchromium\b/, 'the runtime stage installs Chromium');
  assert.match(runtime, /PLAYWRIGHT_CHROMIUM_EXECUTABLE=\/usr\/bin\/chromium/);
  assert.match(fs.readFileSync('server/v5/documents.ts', 'utf8'), /process\.env\.PLAYWRIGHT_CHROMIUM_EXECUTABLE/, 'the renderer honours the variable');
});
