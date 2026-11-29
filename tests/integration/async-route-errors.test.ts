/**
 * Putaran 3, butir 2: a failing async handler must answer JSON 500 and leave the process running,
 * and nothing that reaches Express's error path may answer with a stack trace.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import ts from 'typescript';
import { createApp } from '../../server/app';
import { jsonErrorHandler } from '../../server/http/errorHandler';
import { WORKFLOW_API_PATHS } from '../../src/types';

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'use']);
const tsFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? tsFiles(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
const isAsyncFn = (n: ts.Node) => (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);

test('every async route handler under server/ is wrapped in asyncRoute', () => {
  const unwrapped: string[] = [];
  let wrapped = 0;
  for (const file of tsFiles('server')) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const asyncNames = new Set<string>();
    const collect = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isAsyncFn(n.initializer)) asyncNames.add(n.name.text);
      ts.forEachChild(n, collect);
    };
    collect(sf);
    const check = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && VERBS.has(n.expression.name.text)) {
        for (const arg of n.arguments) {
          if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === 'asyncRoute') { wrapped++; continue; }
          if (isAsyncFn(arg) || (ts.isIdentifier(arg) && asyncNames.has(arg.text))) {
            unwrapped.push(`${file}:${sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1}`);
          }
        }
      }
      ts.forEachChild(n, check);
    };
    check(sf);
  }
  assert.deepEqual(unwrapped, [], 'async handlers without asyncRoute (a rejection would end the process)');
  assert.ok(wrapped >= 71 + 7, `expected the server/routes handlers to be wrapped too (found ${wrapped})`);
});

const assertNoLeak = (text: string) => {
  assert.doesNotMatch(text, /boom-secret|\/[\w-]+\/[\w.-]+\.ts|\bat [\w.<>]+ \(|Error:/, `leaked internals: ${text}`);
};

test('a rejected async handler answers JSON 500 and the server process keeps running', async (t) => {
  // A real separate process with Node's default unhandled-rejection behaviour (exit), so the
  // process staying alive proves the rejection was handled.
  const child = spawn(process.execPath, ['-r', 'tsx/cjs', '-e', `
    const { createApp } = require(${JSON.stringify(path.resolve('server/app.ts'))});
    const { createWorkflowRuntime } = require(${JSON.stringify(path.resolve('server/services/workflowRuntime.ts'))});
    const runtime = createWorkflowRuntime();
    const fail = async () => { throw new Error('boom-secret /srv/app/server/secret.ts'); };
    runtime.service.listCases = fail;
    runtime.service.getCase = fail;
    const server = createApp({ workflow: runtime }).listen(0, '127.0.0.1', () => process.stdout.write('PORT ' + server.address().port + '\\n'));
  `], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'development' } });
  let out = '';
  t.after(() => { child.kill(); });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.on('data', (c: Buffer) => { out += c.toString(); const m = /PORT (\d+)/.exec(out); if (m) resolve(Number(m[1])); });
    child.stderr!.on('data', (c: Buffer) => { out += c.toString(); });
    child.once('exit', (code) => reject(new Error(`server exited early (${code}): ${out}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  for (const url of [WORKFLOW_API_PATHS.reports, WORKFLOW_API_PATHS.reports, WORKFLOW_API_PATHS.report.replace(':id', 'RPT-1')]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 500, url);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const text = await res.text();
    assertNoLeak(text);
    assert.equal(JSON.parse(text).error.code, 'INTERNAL');
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(child.exitCode, null, `the process must still run: ${out}`);
  assert.equal((await fetch(`${base}/api/health`)).status, 200, 'other requests are still served');
  assert.match(out, /request failed:.*boom-secret/s, 'the details go to the server log only');
});

const listen = (app: express.Express) => new Promise<{ base: string; close: () => void }>((resolve) => {
  const server = http.createServer(app).listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }));
});

test('the global handler answers JSON without a stack for sync throws and parser errors', async (t) => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development'; // where Express's default handler would print the stack
  t.after(() => { process.env.NODE_ENV = previous; });
  t.mock.method(console, 'error', () => undefined);

  const small = express();
  small.get('/sync', () => { throw new Error('boom-secret sync /srv/app/x.ts'); });
  small.use(jsonErrorHandler);
  const a = await listen(small);
  t.after(a.close);
  const sync = await fetch(`${a.base}/sync`);
  assert.equal(sync.status, 500);
  const syncText = await sync.text();
  assertNoLeak(syncText);
  assert.deepEqual(JSON.parse(syncText).error.code, 'INTERNAL');

  const b = await listen(createApp());
  t.after(b.close);
  const badJson = await fetch(`${b.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"role":' });
  assert.equal(badJson.status, 400);
  assert.match(badJson.headers.get('content-type') ?? '', /application\/json/);
  const badText = await badJson.text();
  assertNoLeak(badText);
  assert.equal(JSON.parse(badText).error.code, 'BAD_REQUEST');
  const big = await fetch(`${b.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob: 'x'.repeat(300_000) }) });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error.code, 'PAYLOAD_TOO_LARGE');
});
