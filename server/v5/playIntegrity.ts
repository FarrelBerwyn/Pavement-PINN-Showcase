/**
 * Server-side Google Play Integrity verification for native Android location claims (P3).
 *
 * The Android app requests a *standard* integrity token with `requestHash = nativeClaimRequestHash(claim)`.
 * The server decodes the token through Google's `decodeIntegrityToken` endpoint (never trusts a verdict
 * sent by the client), checks package, request hash, freshness, app and device verdicts, and refuses
 * token replay. Play Integrity attests the app/device/request; it does not prove GPS coordinates.
 *
 * No credentials are bundled: without PLAY_INTEGRITY_* configuration `createPlayIntegrityVerifier`
 * returns null and every native claim stays NATIVE_SIGNAL_UNVERIFIED.
 */
import { createHash, createSign } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { NativeIntegrityVerifier, NativeLocationClaim } from './nativeIntegrity';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface PlayIntegrityConfig {
  packageName: string;
  serviceAccount: { client_email: string; private_key: string; token_uri?: string };
  timeoutMs: number;
}

/** Separate verdicts, kept for the reviewer. None of them is a GPS verdict. */
export interface PlayIntegrityVerdict {
  /** STALE: decoded, but issued outside the freshness window; cannot verify this claim, not a finding. */
  status: 'VERIFIED' | 'FAILED' | 'REPLAYED' | 'STALE' | 'UNAVAILABLE';
  appIntegrity: 'PLAY_RECOGNIZED' | 'UNRECOGNIZED_VERSION' | 'UNEVALUATED' | 'UNKNOWN';
  deviceIntegrity: string[];
  requestBound: boolean;
  packageMatches: boolean;
  tokenIssuedAt: number | null;
  reason: string;
}

/** SHA-256 (hex) of the GNSS measurement set exactly as sent; the claim carries it as `gnssSha256`. */
export function gnssPayloadSha256(gnss: unknown): string {
  return createHash('sha256').update(JSON.stringify(gnss ?? null)).digest('hex');
}

/**
 * Canonical hash the Android client passes as `requestHash`. Binds every claim field, the capture
 * session and (when present) the GNSS measurement digest, so none of them can be swapped later.
 */
export function nativeClaimRequestHash(claim: Omit<NativeLocationClaim, 'integrityToken'> & { gnssSha256?: string | null }): string {
  const canonical = JSON.stringify([
    claim.version, claim.platform, claim.captureSessionId, claim.sequence, claim.capturedAt,
    claim.latitude, claim.longitude, claim.accuracyM, claim.speedMps, claim.altitudeM, claim.headingDeg, claim.mockFlag,
    typeof claim.gnssSha256 === 'string' && /^[0-9a-f]{64}$/.test(claim.gnssSha256) ? claim.gnssSha256 : null
  ]);
  return createHash('sha256').update(`pavement-pinn:native-claim:v1:${canonical}`).digest('base64url');
}

export function playIntegrityConfigFromEnv(env: NodeJS.ProcessEnv): { config: PlayIntegrityConfig | null; problem: string | null } {
  if (env.PLAY_INTEGRITY_ENABLED !== 'true') return { config: null, problem: 'PLAY_INTEGRITY_ENABLED is not true.' };
  const packageName = env.PLAY_INTEGRITY_PACKAGE_NAME?.trim() ?? '';
  if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(packageName)) return { config: null, problem: 'PLAY_INTEGRITY_PACKAGE_NAME is missing or invalid.' };
  let raw = env.PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON?.trim() ?? '';
  const file = env.PLAY_INTEGRITY_SERVICE_ACCOUNT_FILE?.trim();
  if (!raw && file) {
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return { config: null, problem: 'PLAY_INTEGRITY_SERVICE_ACCOUNT_FILE cannot be read.' }; }
  }
  try {
    const account = JSON.parse(raw) as PlayIntegrityConfig['serviceAccount'];
    if (typeof account.client_email !== 'string' || typeof account.private_key !== 'string' || !account.private_key.includes('PRIVATE KEY')) throw new Error('fields');
    const timeout = Number.parseInt(env.PLAY_INTEGRITY_TIMEOUT_MS ?? '', 10);
    return { config: { packageName, serviceAccount: account, timeoutMs: Number.isFinite(timeout) ? Math.max(200, Math.min(timeout, 10_000)) : 3000 }, problem: null };
  } catch {
    return { config: null, problem: 'Play Integrity service account JSON is missing or invalid.' };
  }
}

/** Durable single-use marker for decoded tokens (hash only; the token itself is never stored). */
export class FileTokenReplayGuard {
  private readonly lockPath: string;
  constructor(private readonly file: string, private readonly ttlMs = 30 * 60_000, private readonly now: () => number = Date.now) { this.lockPath = `${file}.lock`; }
  /** True on first use; false when this token was already presented. */
  async firstUse(token: string): Promise<boolean> {
    const key = createHash('sha256').update(`pavement-pinn:play-integrity-token:v1:${token}`).digest('hex');
    await mkdir(path.dirname(this.file), { recursive: true });
    const started = Date.now();
    let lock;
    while (!lock) {
      try { lock = await open(this.lockPath, 'wx', 0o600); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error;
        const age = await stat(this.lockPath).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
        if (age > 30_000) await unlink(this.lockPath).catch(() => undefined);
        else if (Date.now() - started > 5_000) throw new Error('token replay guard lock wait expired');
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    try {
      let used: Record<string, number> = {};
      try { used = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, number>; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const now = this.now();
      for (const [k, expiry] of Object.entries(used)) if (expiry <= now) delete used[k];
      const first = !used[key];
      if (first) used[key] = now + this.ttlMs;
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(used), { mode: 0o600 });
      await rename(tmp, this.file);
      return first;
    } finally {
      await lock.close();
      await unlink(this.lockPath).catch(() => undefined);
    }
  }
}

async function accessToken(config: PlayIntegrityConfig, fetcher: FetchLike, nowMs: number, signal: AbortSignal): Promise<string> {
  const tokenUri = config.serviceAccount.token_uri ?? 'https://oauth2.googleapis.com/token';
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(nowMs / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: config.serviceAccount.client_email, scope: 'https://www.googleapis.com/auth/playintegrity', aud: tokenUri, iat, exp: iat + 3600 })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(config.serviceAccount.private_key).toString('base64url');
  const response = await fetcher(tokenUri, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString()
  });
  if (!response.ok) throw new Error(`token endpoint HTTP ${response.status}`);
  const body = await response.json() as { access_token?: unknown };
  if (typeof body.access_token !== 'string') throw new Error('token endpoint returned no access token');
  return body.access_token;
}

/** Interpret a decoded `tokenPayloadExternal` against the claim. Pure; exported for tests. */
export function interpretIntegrityPayload(payload: unknown, config: Pick<PlayIntegrityConfig, 'packageName'>, expectedRequestHash: string): Omit<PlayIntegrityVerdict, 'status' | 'reason'> {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, any>;
  const request = p.requestDetails ?? {};
  const app = p.appIntegrity ?? {};
  const device = p.deviceIntegrity ?? {};
  const issued = Number(request.timestampMillis);
  const appVerdict = ['PLAY_RECOGNIZED', 'UNRECOGNIZED_VERSION', 'UNEVALUATED'].includes(app.appRecognitionVerdict) ? app.appRecognitionVerdict : 'UNKNOWN';
  return {
    appIntegrity: appVerdict,
    deviceIntegrity: Array.isArray(device.deviceRecognitionVerdict) ? device.deviceRecognitionVerdict.filter((v: unknown): v is string => typeof v === 'string').slice(0, 8) : [],
    requestBound: request.requestHash === expectedRequestHash,
    packageMatches: request.requestPackageName === config.packageName && (app.packageName === undefined || app.packageName === config.packageName),
    tokenIssuedAt: Number.isFinite(issued) && issued > 0 ? issued : null
  };
}

export interface PlayIntegrityVerifier extends NativeIntegrityVerifier {
  /** Detailed verdict of the last verify() for one claim; kept separate for the reviewer. */
  lastVerdict(captureSessionId: string): PlayIntegrityVerdict | null;
}

export function createPlayIntegrityVerifier(config: PlayIntegrityConfig | null, replay: FileTokenReplayGuard, fetcher: FetchLike = fetch, now: () => number = Date.now): PlayIntegrityVerifier | null {
  if (!config) return null;
  const verdicts = new Map<string, PlayIntegrityVerdict>();
  const remember = (session: string, verdict: PlayIntegrityVerdict) => {
    verdicts.set(session, verdict);
    if (verdicts.size > 500) verdicts.delete(verdicts.keys().next().value as string);
  };
  return {
    lastVerdict: (session) => verdicts.get(session) ?? null,
    async verify(claim, expectedCaptureSessionId) {
      const failed = (status: PlayIntegrityVerdict['status'], reason: string, partial: Partial<PlayIntegrityVerdict> = {}) => {
        remember(expectedCaptureSessionId, { status, appIntegrity: 'UNKNOWN', deviceIntegrity: [], requestBound: false, packageMatches: false, tokenIssuedAt: null, reason, ...partial });
        return null;
      };
      if (!claim.integrityToken || claim.integrityToken.length > 16_384) return failed('FAILED', 'Integrity token is missing or too large.');
      if (!(await replay.firstUse(claim.integrityToken))) return failed('REPLAYED', 'This integrity token was already presented.');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      try {
        const token = await accessToken(config, fetcher, now(), controller.signal);
        const response = await fetcher(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(config.packageName)}:decodeIntegrityToken`, {
          method: 'POST', signal: controller.signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ integrity_token: claim.integrityToken })
        });
        if (!response.ok) return failed('UNAVAILABLE', `decodeIntegrityToken HTTP ${response.status}.`);
        const body = await response.json() as { tokenPayloadExternal?: unknown };
        const { integrityToken: _token, ...unsigned } = claim;
        const verdict = interpretIntegrityPayload(body.tokenPayloadExternal, config, nativeClaimRequestHash(unsigned));
        const appOk = verdict.appIntegrity === 'PLAY_RECOGNIZED';
        const deviceOk = verdict.deviceIntegrity.includes('MEETS_DEVICE_INTEGRITY') || verdict.deviceIntegrity.includes('MEETS_STRONG_INTEGRITY');
        const ok = appOk && deviceOk && verdict.requestBound && verdict.packageMatches;
        // Same window as assessNativeLocationClaim (nativeIntegrity.ts): -5 min .. +30 s. A token outside it
        // cannot vouch for this claim; it is reported as STALE, never as VERIFIED.
        const issued = verdict.tokenIssuedAt;
        const fresh = issued !== null && issued <= now() + 30_000 && issued >= now() - 5 * 60_000;
        if (ok && !fresh) {
          remember(expectedCaptureSessionId, { status: 'STALE', ...verdict, reason: issued === null ? 'Decoded token carries no issue time.' : `Decoded token was issued ${Math.round((now() - issued) / 1000)} s before verification, outside the -5 min..+30 s window.` });
          return { appIntegrity: true, deviceIntegrity: true, requestBound: true, tokenIssuedAt: issued ?? Number.NaN };
        }
        remember(expectedCaptureSessionId, { status: ok ? 'VERIFIED' : 'FAILED', ...verdict, reason: ok ? 'Token decoded by Google; app, device and request binding verified.' : 'Decoded token did not establish app, device, package and request binding.' });
        return { appIntegrity: appOk && verdict.packageMatches, deviceIntegrity: deviceOk, requestBound: verdict.requestBound, tokenIssuedAt: verdict.tokenIssuedAt ?? Number.NaN };
      } catch (error) {
        return failed('UNAVAILABLE', controller.signal.aborted ? 'Play Integrity verification timed out.' : `Play Integrity verification failed: ${(error as Error).message.slice(0, 120)}`);
      } finally { clearTimeout(timer); }
    }
  };
}
