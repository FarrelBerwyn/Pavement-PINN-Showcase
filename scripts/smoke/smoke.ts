/**
 * Post-deploy check from outside (docs/HANDOFF_VPS_ID.md):
 *
 *   npm run smoke -- https://lapor.contoh.id [--app-path /] [--expect-key <sha256>]
 *
 * Checks health, the reference-data report, the public transparency endpoint (the signed tree head
 * verifies with the published key, and with --expect-key that key is the one you expect), the home
 * page with its assets, the public chain check, and that demo logins are closed. Exit code 0 only
 * when every check passes. It sends no personal data and changes nothing on the server.
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { treeHeadText } from '../../server/v5/merkle';
import { DEMO_CREDENTIALS } from '../../src/data/reference/demoCredentials';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (!target) {
  console.error('Usage: npm run smoke -- <https://domain> [--app-path /PavementPinn/] [--expect-key <sha256>]');
  process.exit(2);
}
const origin = new URL(target).origin;
const appPath = (opt('--app-path') ?? (new URL(target).pathname || '/')).replace(/\/?$/, '/');
const expectKey = opt('--expect-key')?.toLowerCase();
const results: { check: string; ok: boolean; detail: string }[] = [];
const check = async (name: string, fn: () => Promise<string>) => {
  try { results.push({ check: name, ok: true, detail: await fn() }); } catch (e) { results.push({ check: name, ok: false, detail: (e as Error).message }); }
};
const must = (cond: unknown, message: string) => { if (!cond) throw new Error(message); };
const get = (p: string, init?: RequestInit) => fetch(`${origin}${p}`, { ...init, signal: AbortSignal.timeout(20_000), redirect: 'manual' });

async function main() {
  await check('GET /api/health', async () => { const r = await get('/api/health'); must(r.status === 200, `HTTP ${r.status}`); return 'HTTP 200'; });
  await check('GET /api/health/reference-data', async () => {
    const r = await get('/api/health/reference-data'); must(r.status === 200, `HTTP ${r.status}`);
    const body = await r.json() as { data: { pack: string; files: unknown[]; missing: string[] } };
    const missing = body.data.missing;
    return `HTTP 200; pack ${body.data.pack}; ${body.data.files.length} table(s) loaded, ${missing.length} missing${missing.length ? `: ${missing.join(', ')}` : ''}`;
  });
  await check('Transparansi: tree head bertanda tangan', async () => {
    const r = await get('/api/v5/public/transparency/prod'); must(r.status === 200, `HTTP ${r.status}`);
    const { data } = await r.json() as { data: { treeHead: { chainId: string; size: number; root: string; time: string; keyId: string; signedText: string; sig: string }; keys: { keyId: string; spkiPem: string }[]; eventLog: { ok: boolean } } };
    const th = data.treeHead;
    const key = data.keys.find((k) => k.keyId === th.keyId); must(key, `key ${th.keyId} not published`);
    must(treeHeadText(th) === th.signedText, 'signed text does not match its fields');
    const pub = createPublicKey(key!.spkiPem);
    must(verifySignature(null, Buffer.from(th.signedText), pub, Buffer.from(th.sig, 'base64')), 'tree head signature invalid');
    const fp = createHash('sha256').update(pub.export({ type: 'spki', format: 'der' })).digest('hex');
    if (expectKey) must(fp === expectKey, `key fingerprint ${fp} is not the expected one`);
    must(data.eventLog.ok, 'event log check failed on the server');
    return `size ${th.size}, key ${th.keyId} sha256:${fp}${expectKey ? ' (as expected)' : ''}`;
  });
  await check('GET /api/v5/public/chain/prod/verify', async () => { const r = await get('/api/v5/public/chain/prod/verify'); must(r.status === 200, `HTTP ${r.status}`); const b = await r.json() as { data: { ok: boolean; checked: number } }; must(b.data.ok, 'chain not intact'); return `${b.data.checked} events intact`; });
  await check(`Halaman utama ${appPath} + aset`, async () => {
    const r = await get(appPath); must(r.status === 200, `HTTP ${r.status}`);
    const html = await r.text(); must(/<div id="root">/.test(html), 'not the app page');
    const assets = [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map((m) => m[1]);
    must(assets.length > 0, 'no /assets/ referenced');
    for (const a of assets) { const s = (await get(a.startsWith('http') ? new URL(a).pathname : a)).status; must(s === 200, `${a}: HTTP ${s}`); }
    return `${assets.length} asset(s) HTTP 200`;
  });
  await check('Login demo tertutup', async () => {
    const demo = await get('/api/auth/demo-session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accountId: 'USR-001' }) });
    must(demo.status !== 200, 'demo session answered 200');
    const c = DEMO_CREDENTIALS[0];
    const login = await get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: c.username, password: c.password }) });
    must(login.status === 401, `demo credentials answered HTTP ${login.status}`);
    return `demo-session HTTP ${demo.status}, demo login HTTP ${login.status}`;
  });

  const width = Math.max(...results.map((r) => r.check.length));
  console.log(`Smoke test ${origin} (app ${appPath})\n`);
  for (const r of results) console.log(`  ${r.ok ? '✔' : '✘'} ${r.check.padEnd(width)}  ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\nGAGAL: ${failed} pemeriksaan.` : '\nOK: semua pemeriksaan lulus.');
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
