/**
 * Live capture and evidence (05 §3). One-time nonce, server time, GPS and motion checks, perceptual
 * hash, EXIF strip, face blur, encrypted original. A failed check refuses the photo.
 * The original is deleted after 7 days; the public derivative and all hashes stay.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CaptureTrust, EvidenceKind, EvidenceRef } from '../../src/domain/v5/model';
import { EVIDENCE_KINDS } from '../../src/domain/v5/model';
import { callInferenceBytes } from '../services/inferenceClient';

export const NONCE_TTL_MS = 10 * 60_000;
export const MAX_PHOTO_BYTES = 500 * 1024;
export const MAX_GPS_ACCURACY_M = 50;
export const MAX_SPEED_MPS = 10 / 3.6;
export const PHASH_DUPLICATE_DISTANCE = 8;
export const ORIGINAL_RETENTION_MS = 7 * 86_400_000;

export interface Detection { label: string; taxonomyCode: string; confidence: number; bbox: [number, number, number, number] }

export interface EvidenceRecord {
  id: string;
  ownerId: string;
  kind: EvidenceKind;
  stage: string | null;
  captureTrust: CaptureTrust;
  sha256Public: string;
  sha256OriginalEnc: string | null;
  phash: string | null;
  gps: { lat: number; lon: number; accuracyM: number; speedMps: number | null } | null;
  gpsSamples?: { lat: number; lon: number; accuracyM: number; timestamp: number; speedMps: number | null; altitudeM: number | null; headingDeg: number | null; sequence: number }[];
  receivedAt: string;
  clientTime: string | null;
  checks: Record<string, string>;
  warnings: string[];
  privacy: { facesBlurred: number | null; platesBlurred: null; status: 'APPLIED' | 'NOT_AVAILABLE' };
  /** `failure` says why no detection exists (service down, refused input, failed analysis); never a fake result. */
  ai: { status: 'REAL' | 'MODEL_UNAVAILABLE' | 'NOT_RUN'; modelId: string | null; device: string | null; detections: Detection[]; width: number | null; height: number | null; failure?: { code: string; message: string } | null };
  marker: { found: boolean; pxPerMm: number | null; tiltRatio: number | null } | null;
  values: Record<string, unknown> | null;
  usedByCaseId: string | null;
  /** CLIP vector of the photo, to compare it with others. Never sent to a browser. */
  clipEmbedding?: number[] | null;
}

export type CaptureFailure = { code: string; message: string };

interface Nonce { ownerId: string; purpose: string; evidenceDigest: string | null; createdAt: number; expiresAt: number; usedAt: number | null }

const hamming = (a: string, b: string) => {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x > 0n) { n += Number(x & 1n); x >>= 1n; }
  return n;
};

export class CaptureService {
  private nonces = new Map<string, Nonce>();
  private readonly nonceFile: string;
  private readonly nonceLockFile: string;
  private records = new Map<string, EvidenceRecord>();
  private readonly file: string;
  private readonly imageDir: string;
  private readonly originalDir: string;

  /** `lenient` is for tests without the AI service: a failed check is noted instead of refused. */
  constructor(private readonly dir: string, private readonly lenient = false) {
    this.file = path.join(dir, 'evidence.json');
    this.nonceFile = path.join(dir, 'capture-nonces.json');
    this.nonceLockFile = `${this.nonceFile}.lock`;
    this.imageDir = path.join(dir, 'evidence');
    this.originalDir = path.join(dir, 'originals');
    fs.mkdirSync(this.imageDir, { recursive: true });
    fs.mkdirSync(this.originalDir, { recursive: true });
    if (fs.existsSync(this.file)) for (const r of JSON.parse(fs.readFileSync(this.file, 'utf8')) as EvidenceRecord[]) this.records.set(r.id, r);
    if (fs.existsSync(this.nonceFile)) for (const [key, value] of Object.entries(JSON.parse(fs.readFileSync(this.nonceFile, 'utf8')) as Record<string, Nonce>)) this.nonces.set(key, value);
  }

  private withNonceLock<T>(fn: () => T): T {
    const started = Date.now();
    let fd: number;
    for (;;) {
      try { fd = fs.openSync(this.nonceLockFile, 'wx', 0o600); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const age = fs.existsSync(this.nonceLockFile) ? Date.now() - fs.statSync(this.nonceLockFile).mtimeMs : 0;
        if (age > 30_000) { try { fs.unlinkSync(this.nonceLockFile); } catch { /* raced */ } }
        else if (Date.now() - started > 2_000) throw new Error('capture nonce store is locked');
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      this.nonces.clear();
      if (fs.existsSync(this.nonceFile)) for (const [key, value] of Object.entries(JSON.parse(fs.readFileSync(this.nonceFile, 'utf8')) as Record<string, Nonce>)) this.nonces.set(key, value);
      const result = fn();
      const tmp = `${this.nonceFile}.${process.pid}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.nonces)), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, this.nonceFile);
      return result;
    } finally {
      fs.closeSync(fd!);
      try { fs.unlinkSync(this.nonceLockFile); } catch { /* lock already reclaimed */ }
    }
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.records.values()]));
    fs.renameSync(tmp, this.file);
  }

  issueNonce(ownerId: string, purpose: string, evidenceDigestOrNow: string | number | null = null, nowMs = Date.now()) {
    const evidenceDigest = typeof evidenceDigestOrNow === 'string' ? evidenceDigestOrNow : null;
    if (typeof evidenceDigestOrNow === 'number') nowMs = evidenceDigestOrNow;
    const nonce = randomBytes(16).toString('hex');
    this.withNonceLock(() => this.nonces.set(nonce, { ownerId, purpose, evidenceDigest, createdAt: nowMs, expiresAt: nowMs + NONCE_TTL_MS, usedAt: null }));
    return { nonce, expiresAt: new Date(nowMs + NONCE_TTL_MS).toISOString(), serverTime: new Date(nowMs).toISOString() };
  }

  /** Marks the nonce used. A second use or an expired nonce fails. */
  checkNonce(nonce: unknown, ownerId: string, purposeOrNow?: string | number, evidenceDigest?: string, nowMs = Date.now()): string | null {
    const purpose = typeof purposeOrNow === 'string' ? purposeOrNow : undefined;
    if (typeof purposeOrNow === 'number') nowMs = purposeOrNow;
    return this.withNonceLock(() => {
      const n = typeof nonce === 'string' ? this.nonces.get(nonce) : undefined;
      if (!n || n.ownerId !== ownerId) return 'NONCE_INVALID';
      if (n.usedAt) return 'NONCE_REUSED';
      if (n.expiresAt < nowMs) return 'NONCE_EXPIRED';
      if (purpose !== undefined && n.purpose !== purpose) return 'NONCE_ACTION_MISMATCH';
      if (n.evidenceDigest !== null && n.evidenceDigest !== evidenceDigest) return 'NONCE_DIGEST_MISMATCH';
      n.usedAt = nowMs;
      return null;
    });
  }

  get(id: string): EvidenceRecord | null {
    return this.records.get(id) ?? null;
  }

  /** Idempotently erase image material and metadata belonging to a deleted case. */
  deleteCaseEvidence(caseId: string): number {
    const records = [...this.records.values()].filter((record) => record.usedByCaseId === caseId);
    for (const record of records) {
      for (const file of [
        path.join(this.imageDir, `${record.id}.jpg`),
        path.join(this.originalDir, `${record.id}.enc`),
        path.join(this.originalDir, `${record.id}.key`)
      ]) fs.rmSync(file, { force: true });
    }
    if (records.length) {
      for (const record of records) this.records.delete(record.id);
      try { this.save(); }
      catch (error) {
        // Keep in-memory state retryable if metadata replacement failed after file erasure.
        for (const record of records) this.records.set(record.id, record);
        throw error;
      }
    }
    return records.length;
  }

  imagePath(id: string): string | null {
    const p = path.join(this.imageDir, `${id}.jpg`);
    return /^EV-[0-9a-f]{24}$/.test(id) && fs.existsSync(p) ? p : null;
  }

  /** Decrypts an original only for the separately authorized, audited staff endpoint. */
  originalBytes(id: string): Buffer | null {
    if (!/^EV-[0-9a-f]{24}$/.test(id) || !this.records.has(id)) return null;
    const encryptedPath = path.join(this.originalDir, `${id}.enc`);
    const keyPath = path.join(this.originalDir, `${id}.key`);
    if (!fs.existsSync(encryptedPath) || !fs.existsSync(keyPath)) return null;
    const encrypted = fs.readFileSync(encryptedPath);
    const key = fs.readFileSync(keyPath);
    if (encrypted.length < 28 || key.length !== 32) throw new Error('Stored evidence encryption data is invalid.');
    const iv = encrypted.subarray(0, 12);
    const authTag = encrypted.subarray(encrypted.length - 16);
    const ciphertext = encrypted.subarray(12, encrypted.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  private duplicateOf(hash: string, selfOwner: string): EvidenceRecord | null {
    for (const r of this.records.values()) {
      if (r.phash && hamming(r.phash, hash) <= PHASH_DUPLICATE_DISTANCE && !(r.ownerId === selfOwner && r.kind === 'CLOSEUP')) return r;
    }
    return null;
  }

  async capture(input: {
    ownerId: string;
    image?: unknown;
    nonce?: unknown;
    purpose?: unknown;
    kind?: unknown;
    stage?: unknown;
    gps?: { lat?: unknown; lon?: unknown; accuracyM?: unknown; speedMps?: unknown } | null;
    gpsSamples?: unknown;
    motionSamples?: unknown;
    queuedOffline?: unknown;
    clientTime?: unknown;
    values?: Record<string, unknown> | null;
    /** Where this photo must be, when it belongs to a case. */
    near?: { latE6: number; lonE6: number; maxM: number } | null;
  }, now = new Date()): Promise<EvidenceRecord | CaptureFailure> {
    const kind = input.kind as EvidenceKind;
    if (!EVIDENCE_KINDS.includes(kind)) return { code: 'VALIDATION', message: 'Unknown photo type.' };

    const prefix = 'data:image/jpeg;base64,';
    if (typeof input.image !== 'string' || !input.image.startsWith(prefix)) return { code: 'VALIDATION', message: 'Send the photo from the live camera.' };
    const encoded = input.image.slice(prefix.length);
    if (encoded.length > Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 8 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return { code: 'TOO_LARGE', message: 'This photo is too large or malformed.' };
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return { code: 'VALIDATION', message: 'This is not a complete JPEG photo.' };

    const checks: Record<string, string> = {};
    const warnings: string[] = [];
    const refuse = (code: string, message: string): CaptureFailure | null => {
      if (!this.lenient) return { code, message };
      warnings.push(message);
      return null;
    };

    if (bytes.length > MAX_PHOTO_BYTES) {
      const failed = refuse('TOO_LARGE', `photo is ${Math.round(bytes.length / 1024)} KB, limit 500 KB.`);
      if (failed) return failed;
    }

    const evidenceDigest = createHash('sha256').update(bytes).digest('hex');
    const nonceError = this.checkNonce(input.nonce, input.ownerId, input.purpose === undefined ? undefined : String(input.purpose), evidenceDigest, now.getTime());
    checks.nonce = nonceError ?? 'OK';
    if (nonceError) {
      const message = nonceError === 'NONCE_EXPIRED' ? 'this camera session expired. Open the camera again.' : 'this camera session is not valid. Open the camera again.';
      const failed = refuse(nonceError, message);
      if (failed) return failed;
    }

    const lat = Number(input.gps?.lat);
    const lon = Number(input.gps?.lon);
    const accuracyM = Number(input.gps?.accuracyM);
    const speedMps = input.gps?.speedMps === null || input.gps?.speedMps === undefined ? null : Number(input.gps.speedMps);
    const gpsSamples = Array.isArray(input.gpsSamples) ? input.gpsSamples.slice(-12).flatMap((value) => {
      if (!value || typeof value !== 'object') return [];
      const sample = value as Record<string, unknown>;
      const sampleLat = sample.lat, sampleLon = sample.lon, accuracy = sample.accuracyM, timestamp = sample.t;
      if (typeof sampleLat !== 'number' || !Number.isFinite(sampleLat) || sampleLat < -90 || sampleLat > 90 || typeof sampleLon !== 'number' || !Number.isFinite(sampleLon) || sampleLon < -180 || sampleLon > 180 || typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0 || typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return [];
      const optional = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? n : null;
      return [{ lat: sampleLat, lon: sampleLon, accuracyM: accuracy, timestamp, speedMps: optional(sample.speedMps), altitudeM: optional(sample.altitudeM), headingDeg: optional(sample.headingDeg), sequence: Number.isInteger(sample.sequence) && Number(sample.sequence) > 0 ? Number(sample.sequence) : 0 }];
    }) : [];
    const hasGps = Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(accuracyM);
    if (!hasGps) {
      checks.gps = 'MISSING';
      const failed = refuse('NO_GPS', 'no GPS. Move to open sky and wait 10 seconds.');
      if (failed) return failed;
    } else if (accuracyM > MAX_GPS_ACCURACY_M) {
      checks.gps = `POOR_${Math.round(accuracyM)}M`;
      warnings.push(`GPS accuracy is ${Math.round(accuracyM)} m. Location quality is limited; the report may need human review.`);
    } else {
      checks.gps = 'OK';
    }
    if (speedMps !== null && speedMps > MAX_SPEED_MPS) {
      checks.speed = 'TOO_FAST';
      const failed = refuse('SPEED_LOCK', 'you seem to be moving in a vehicle. Stop before taking the photo.');
      if (failed) return failed;
    }
    if (input.near && hasGps) {
      const distanceM = Math.hypot((lat - input.near.latE6 / 1e6) * 111_320, (lon - input.near.lonE6 / 1e6) * 111_320 * Math.cos((lat * Math.PI) / 180));
      checks.site = distanceM <= input.near.maxM ? 'OK' : `OFF_SITE_${Math.round(distanceM)}M`;
      if (distanceM > input.near.maxM) {
        const failed = refuse('OFF_SITE', `this photo is ${Math.round(distanceM)} m from the case; limit ${input.near.maxM} m.`);
        if (failed) return failed;
      }
    }
    checks.motion = Number(input.motionSamples) > 0 ? 'OK' : 'NO_SAMPLES';
    if (input.queuedOffline === true) {
      checks.offline = 'QUEUED';
      warnings.push('Taken without signal and sent later. The server clock did not see the moment of capture.');
    }
    if (checks.motion !== 'OK') warnings.push('No motion data from this device. Noted, not blocked.');

    // Hash, blur and stamp. Without the service the photo has no blur, so it is not kept as public.
    const id = `EV-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const processed = await callInferenceBytes('/v1/image/evidence', bytes, 'image/jpeg', 30_000);
    let publicBytes: Buffer;
    let phash: string | null = null;
    let facesBlurred: number | null = null;
    if ('unavailable' in processed || !processed.ok) {
      if ('unavailable' in processed) {
        const failed = refuse('PRIVACY_UNAVAILABLE', 'the privacy service is down, so faces cannot be blurred.');
        if (failed) return failed;
        checks.privacy = 'UNAVAILABLE';
        publicBytes = bytes;
      } else {
        return { code: 'VALIDATION', message: 'This photo could not be read.' };
      }
    } else {
      const body = processed.body as { phash: string; faces_blurred: number | null; jpeg_base64: string };
      if (body.faces_blurred === null) {
        const failed = refuse('PRIVACY_MODEL_UNAVAILABLE', 'the face-privacy model is unavailable, so this photo cannot be stored.');
        if (failed) return failed;
      }
      if (!Number.isInteger(body.faces_blurred) || (body.faces_blurred as number) < 0 || typeof body.jpeg_base64 !== 'string' || !body.jpeg_base64) {
        return { code: 'PRIVACY_INVALID_RESPONSE', message: 'the privacy service returned an incomplete result, so this photo cannot be stored.' };
      }
      phash = body.phash;
      facesBlurred = body.faces_blurred;
      publicBytes = Buffer.from(body.jpeg_base64, 'base64');
      checks.privacy = facesBlurred === null ? 'FACE_MODEL_MISSING' : 'OK';
    }

    if (phash) {
      const dup = this.duplicateOf(phash, input.ownerId);
      checks.duplicate = dup ? `MATCH_${dup.id}` : 'OK';
      if (dup) {
        const failed = refuse('DUPLICATE_EVIDENCE', 'this photo matches one already used. Take a new photo.');
        if (failed) return failed;
      }
    }

    fs.writeFileSync(path.join(this.imageDir, `${id}.jpg`), publicBytes);
    const sha256Public = createHash('sha256').update(publicBytes).digest('hex');

    // AES-256-GCM per file. Deleting the file and its key removes the original for good.
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    fs.writeFileSync(path.join(this.originalDir, `${id}.enc`), enc);
    fs.writeFileSync(path.join(this.originalDir, `${id}.key`), key, { mode: 0o400 });
    const sha256OriginalEnc = createHash('sha256').update(enc).digest('hex');

    const ai = await this.detect(kind, publicBytes);
    const marker = kind === 'MARKER_NADIR' ? await this.findMarker(publicBytes) : null;
    if (kind === 'MARKER_NADIR' && marker && !marker.found) warnings.push('No marker card found in this photo, so its size cannot count as measured.');

    const record: EvidenceRecord = {
      id,
      ownerId: input.ownerId,
      kind,
      stage: typeof input.stage === 'string' ? input.stage : null,
      captureTrust: 'LIVE_NONCE',
      sha256Public,
      sha256OriginalEnc,
      phash,
      gps: hasGps ? { lat, lon, accuracyM, speedMps } : null,
      ...(gpsSamples.length ? { gpsSamples } : {}),
      ...(gpsSamples.length ? { gpsSamples } : {}),
      receivedAt: now.toISOString(),
      clientTime: typeof input.clientTime === 'string' ? input.clientTime : null,
      checks,
      warnings,
      privacy: { facesBlurred, platesBlurred: null, status: facesBlurred === null ? 'NOT_AVAILABLE' : 'APPLIED' },
      ai,
      marker,
      values: input.values ?? null,
      usedByCaseId: null,
      clipEmbedding: await this.embed(kind, publicBytes)
    };
    this.records.set(id, record);
    this.save();
    return record;
  }

  private async embed(kind: EvidenceKind, bytes: Buffer): Promise<number[] | null> {
    if (kind !== 'OVERVIEW' && kind !== 'CLOSEUP' && kind !== 'TRACE_POINT') return null;
    const reply = await callInferenceBytes('/v1/image/embed', bytes, 'image/jpeg', 30_000);
    if ('unavailable' in reply || !reply.ok) return null;
    return (reply.body as { embedding: number[] }).embedding;
  }

  private async detect(kind: EvidenceKind, bytes: Buffer): Promise<EvidenceRecord['ai']> {
    const none = { modelId: null, device: null, detections: [], width: null, height: null };
    if (kind !== 'OVERVIEW' && kind !== 'CLOSEUP' && kind !== 'TRACE_POINT') return { status: 'NOT_RUN', ...none };
    const reply = await callInferenceBytes('/v1/cv/analyze-image', bytes, 'image/jpeg', 45_000);
    if ('unavailable' in reply) return { status: 'MODEL_UNAVAILABLE', ...none, failure: { code: 'INFERENCE_UNAVAILABLE', message: reply.message } };
    if (!reply.ok) {
      const detail = (reply.body as { detail?: { code?: string; message?: string } } | null)?.detail;
      return { status: 'MODEL_UNAVAILABLE', ...none, failure: { code: detail?.code ?? `HTTP_${reply.status}`, message: detail?.message ?? 'The AI service refused this photo.' } };
    }
    const body = reply.body as { status?: string; failure?: { code?: string; message?: string }; image: { width: number; height: number }; model?: { detector?: { modelId: string; device: string } }; detections?: { label: string; taxonomyCode: string; confidence: number; bbox: [number, number, number, number] }[] };
    // A 200 can still be a failed analysis (e.g. IMAGE_UNUSABLE): no detector ran, so this is not a
    // result with zero detections. Record it as unavailable with the reason.
    if (body.status === 'failed' || !body.model?.detector || !Array.isArray(body.detections)) {
      return { status: 'MODEL_UNAVAILABLE', ...none, failure: { code: body.failure?.code ?? 'ANALYSIS_FAILED', message: body.failure?.message ?? 'The AI analysis did not complete.' } };
    }
    return {
      status: 'REAL',
      modelId: body.model.detector.modelId,
      device: body.model.detector.device,
      width: body.image.width,
      height: body.image.height,
      detections: body.detections.map(({ label, taxonomyCode, confidence, bbox }) => ({ label, taxonomyCode, confidence, bbox }))
    };
  }

  private async findMarker(bytes: Buffer): Promise<EvidenceRecord['marker']> {
    const reply = await callInferenceBytes('/v1/image/marker', bytes, 'image/jpeg', 15_000);
    if ('unavailable' in reply || !reply.ok) return null;
    const m = reply.body as { found: boolean; px_per_mm: number | null; tilt_ratio: number | null };
    return { found: m.found, pxPerMm: m.px_per_mm, tiltRatio: m.tilt_ratio };
  }

  /** Turns evidence ids into chain references, after checking ownership and single use. */
  claim(ids: unknown, ownerId: string, caseId: string): { refs: EvidenceRef[]; records: EvidenceRecord[] } | CaptureFailure {
    if (!Array.isArray(ids)) return { refs: [], records: [] };
    const records: EvidenceRecord[] = [];
    for (const id of ids) {
      const r = this.records.get(String(id));
      if (!r) return { code: 'VALIDATION', message: 'A photo is missing. Take it again.' };
      if (r.ownerId !== ownerId) return { code: 'FORBIDDEN', message: 'That photo was taken by someone else.' };
      if (r.usedByCaseId && r.usedByCaseId !== caseId) return { code: 'DUPLICATE_EVIDENCE', message: 'That photo is already used on another case.' };
      records.push(r);
    }
    for (const r of records) r.usedByCaseId = caseId;
    this.save();
    return { records, refs: records.map((r) => ({ id: r.id, sha256: r.sha256Public, kind: r.kind, stage: r.stage, captureTrust: r.captureTrust, values: r.values })) };
  }

  /** Deletes originals past their retention. Hashes in the log stay valid (07 §9). */
  purgeOriginals(nowMs = Date.now()): number {
    let removed = 0;
    for (const name of fs.readdirSync(this.originalDir)) {
      const file = path.join(this.originalDir, name);
      if (nowMs - fs.statSync(file).mtimeMs > ORIGINAL_RETENTION_MS) {
        fs.rmSync(file, { force: true });
        removed++;
      }
    }
    return removed;
  }
}

export const isCaptureFailure = (r: unknown): r is CaptureFailure => !!r && typeof r === 'object' && 'code' in r && 'message' in r && !('id' in r);

/** Great-circle length of a walked trace, with the checks of 05 §6.4. */
export function analyseTrace(points: { lat: number; lon: number; accuracyM: number; t: number }[], photoCount: number) {
  const kept = points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && p.accuracyM <= 20);
  const flags: string[] = [];
  let lengthM = 0;
  let maxGapS = 0;
  let breaks = 0;
  for (let i = 1; i < kept.length; i++) {
    const a = kept[i - 1];
    const b = kept[i];
    const dy = (b.lat - a.lat) * 111_320;
    const dx = (b.lon - a.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
    const step = Math.hypot(dx, dy);
    const dt = (b.t - a.t) / 1000;
    if (dt > 15) { breaks++; maxGapS = Math.max(maxGapS, dt); continue; }
    maxGapS = Math.max(maxGapS, dt);
    if (dt > 0 && step / dt > 2.5) flags.push('SPEED');
    lengthM += step;
  }
  if (breaks > 1) flags.push('GAPS');
  const sorted = [...kept].map((p) => p.accuracyM).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : Infinity;
  const distinct = [...new Set(flags)];
  // T-2: more than one break in the walk is always LOW.
  const quality: 'HIGH' | 'MEDIUM' | 'LOW' = distinct.includes('GAPS') ? 'LOW' : distinct.length === 0 && median <= 5 ? 'HIGH' : distinct.length <= 1 && median <= 10 ? 'MEDIUM' : 'LOW';
  return { lengthM: Math.round(lengthM * 10) / 10, points: kept.length, medianAccuracyM: Number.isFinite(median) ? median : null, maxGapS: Math.round(maxGapS), flags: distinct, quality, enoughPhotos: photoCount >= 3, longEnough: lengthM >= 10 };
}
