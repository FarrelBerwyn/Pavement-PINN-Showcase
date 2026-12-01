/**
 * Pre-submit (preflight) P1 assessments. A preflight runs the same engine on the same capture
 * session before the report exists, so the citizen sees the backend's result before confirming.
 * At submission the server binds the confirmation to this record (same actor, same capture
 * session, same input digest) and the binding outcome is written to the case's audit chain.
 *
 * Privacy: an unbound record holds the assessment, an input digest and the submitted point for at
 * most PREFLIGHT_TTL_MS. Binding removes all of that and keeps only a used-marker (no case id, no
 * coordinates) until USED_MARKER_TTL_MS, so a second report cannot reuse the same confirmation.
 */
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { P1Assessment } from './locationIntegrityP1';
import type { LocationSample } from './locationRisk';
import type { P1DetectionStatus, PreflightLedgerView } from '../../src/domain/v5/locationIntegrityP1';

export type { PreflightLedgerView } from '../../src/domain/v5/locationIntegrityP1';

export const PREFLIGHT_TTL_MS = 15 * 60_000;
export const USED_MARKER_TTL_MS = 24 * 60 * 60_000;
/**
 * Limits on pre-submit checks. A real citizen needs one or two per report (a retry after moving
 * outdoors); repeated checks with changing inputs turn the backend into a tuning oracle for a
 * crafted location feed, and unbounded records turn the store into a write amplifier.
 * Refused checks never block the report: the citizen can still send it, and the server assesses it.
 */
export const MAX_PREFLIGHTS_PER_SESSION = 6;
export const MAX_PREFLIGHTS_PER_ACTOR = 20;
/** Window of the counters (longer than a preflight lives, so the submission can still read them). */
export const LEDGER_TTL_MS = 60 * 60_000;
/** Pending records kept at most; the oldest are dropped first (their binding then reads NOT_FOUND_OR_EXPIRED). */
export const MAX_PENDING_RECORDS = 2000;
const LEDGER_LIST_MAX = 12;

export interface PreflightInput {
  captureSessionId: string | null;
  lat: number;
  lon: number;
  accuracyM: number;
  locationSource: 'device_gps' | 'map_pin' | 'manual';
  locationCapturedAt: string | null;
  samples: readonly LocationSample[];
}

interface PendingRecord { kind: 'PENDING'; actorRef: string; inputDigest: string; pointE6: [number, number]; assessment: P1Assessment; createdAt: number; expiresAt: number }
interface UsedRecord { kind: 'USED'; actorRef: string; usedAt: number; expiresAt: number }
/** Counters per actor + capture session. Digests only: no coordinates, no case id. */
interface LedgerRecord { kind: 'LEDGER'; actorRef: string; captureSessionId: string | null; attempts: number; refused: number; inputDigests: string[]; statuses: P1DetectionStatus[]; expiresAt: number }
interface ActorWindowRecord { kind: 'ACTOR_WINDOW'; actorRef: string; attempts: number; expiresAt: number }
type State = { version: 1; records: Record<string, PendingRecord | UsedRecord | LedgerRecord | ActorWindowRecord> };

export type PreflightAdmission = { allowed: true } | { allowed: false; reason: 'SESSION_LIMIT' | 'ACTOR_LIMIT' };

const ledgerKey = (actorRef: string, captureSessionId: string | null) => `ledger:${actorRef}:${captureSessionId ?? 'none'}`;
const actorKey = (actorRef: string) => `actor:${actorRef}`;
const ledgerView = (l: LedgerRecord): PreflightLedgerView => ({ attempts: l.attempts, refused: l.refused, distinctInputs: l.inputDigests.length, statuses: [...l.statuses] });

export type PreflightBinding =
  | { outcome: 'BOUND' | 'BOUND_INPUT_CHANGED'; preflight: P1Assessment; locationChangedM: number }
  | { outcome: 'NOT_PROVIDED' | 'NOT_FOUND_OR_EXPIRED' | 'ALREADY_USED' | 'ACTOR_MISMATCH' | 'VERSION_MISMATCH' | 'SESSION_MISMATCH' | 'BINDING_STORE_UNAVAILABLE'; preflight: null; locationChangedM: null };

const round6 = (v: number) => Math.round(v * 1e6);

/** Canonical digest of exactly the location evidence the assessment used. */
export function preflightInputDigest(input: PreflightInput): string {
  const canonical = JSON.stringify([
    input.captureSessionId, round6(input.lat), round6(input.lon), Math.round(input.accuracyM * 100), input.locationSource, input.locationCapturedAt,
    input.samples.map((s) => [s.sequence, round6(s.lat), round6(s.lon), Math.round(s.accuracyM * 100), s.capturedAt])
  ]);
  return createHash('sha256').update(`pavement-pinn:location-preflight:v1:${canonical}`).digest('hex');
}

const distanceM = (a: [number, number], b: [number, number]) => {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
};

export class FileLocationPreflightStore {
  private readonly lockPath: string;
  constructor(private readonly file: string, private readonly now: () => number = Date.now, private readonly lockWaitMs = 5_000) {
    this.lockPath = `${file}.lock`;
  }

  /**
   * Count one pre-submit check before it runs. Over a limit it is refused and counted as refused,
   * so the result of a crafted input is never returned and the submission can still see the attempts.
   */
  async admit(actorRef: string, input: PreflightInput): Promise<PreflightAdmission> {
    return this.transact((state, now) => {
      const lk = ledgerKey(actorRef, input.captureSessionId);
      const existing = state.records[lk];
      const ledger: LedgerRecord = existing?.kind === 'LEDGER' ? existing
        : { kind: 'LEDGER', actorRef, captureSessionId: input.captureSessionId, attempts: 0, refused: 0, inputDigests: [], statuses: [], expiresAt: now + LEDGER_TTL_MS };
      const ak = actorKey(actorRef);
      const windowRecord = state.records[ak];
      const actor: ActorWindowRecord = windowRecord?.kind === 'ACTOR_WINDOW' ? windowRecord : { kind: 'ACTOR_WINDOW', actorRef, attempts: 0, expiresAt: now + LEDGER_TTL_MS };
      state.records[lk] = ledger;
      state.records[ak] = actor;
      ledger.expiresAt = now + LEDGER_TTL_MS;
      if (ledger.attempts >= MAX_PREFLIGHTS_PER_SESSION) { ledger.refused++; return { allowed: false, reason: 'SESSION_LIMIT' }; }
      if (actor.attempts >= MAX_PREFLIGHTS_PER_ACTOR) { ledger.refused++; return { allowed: false, reason: 'ACTOR_LIMIT' }; }
      ledger.attempts++;
      actor.attempts++;
      const digest = preflightInputDigest(input);
      if (!ledger.inputDigests.includes(digest) && ledger.inputDigests.length < LEDGER_LIST_MAX) ledger.inputDigests.push(digest);
      return { allowed: true };
    });
  }

  async save(actorRef: string, input: PreflightInput, assessment: P1Assessment): Promise<void> {
    await this.transact((state, now) => {
      state.records[assessment.assessmentId] = {
        kind: 'PENDING', actorRef, inputDigest: preflightInputDigest(input), pointE6: [round6(input.lat), round6(input.lon)],
        assessment, createdAt: now, expiresAt: now + PREFLIGHT_TTL_MS
      };
      const ledger = state.records[ledgerKey(actorRef, input.captureSessionId)];
      if (ledger?.kind === 'LEDGER' && ledger.statuses.length < LEDGER_LIST_MAX) ledger.statuses.push(assessment.detectionStatus);
      // Bound the file: drop the oldest pending checks first (used markers and counters stay).
      const pending = Object.entries(state.records).filter((e): e is [string, PendingRecord] => e[1].kind === 'PENDING');
      if (pending.length > MAX_PENDING_RECORDS) {
        pending.sort((a, b) => a[1].createdAt - b[1].createdAt);
        for (const [key] of pending.slice(0, pending.length - MAX_PENDING_RECORDS)) delete state.records[key];
      }
    });
  }

  /** Pre-submit checks counted for this actor and capture session, or null when there were none. */
  async ledgerFor(actorRef: string, captureSessionId: string | null): Promise<PreflightLedgerView | null> {
    return this.transact((state) => {
      const ledger = state.records[ledgerKey(actorRef, captureSessionId)];
      return ledger?.kind === 'LEDGER' ? ledgerView(ledger) : null;
    });
  }

  /** Latest unexpired, unbound preflight of this actor and capture session (for the next version number). */
  async latestFor(actorRef: string, captureSessionId: string | null): Promise<P1Assessment | null> {
    if (!captureSessionId) return null;
    return this.transact((state) => {
      const mine = Object.values(state.records).filter((r): r is PendingRecord => r.kind === 'PENDING' && r.actorRef === actorRef && r.assessment.captureSessionId === captureSessionId);
      return mine.sort((a, b) => b.assessment.assessmentVersion - a.assessment.assessmentVersion)[0]?.assessment ?? null;
    });
  }

  /**
   * Bind a citizen confirmation to its preflight and consume it. Never throws for a mismatch: the
   * outcome is recorded with the case (shadow-only, the report is never refused because of it).
   */
  async bind(actorRef: string, reference: { assessmentId: unknown; assessmentVersion: unknown }, input: PreflightInput): Promise<PreflightBinding> {
    const none = (outcome: Exclude<PreflightBinding['outcome'], 'BOUND' | 'BOUND_INPUT_CHANGED'>): PreflightBinding => ({ outcome, preflight: null, locationChangedM: null });
    if (typeof reference.assessmentId !== 'string' || !/^LIP1-[0-9a-f-]{36}$/.test(reference.assessmentId)) return none('NOT_PROVIDED');
    const id = reference.assessmentId;
    return this.transact((state, now) => {
      const record = state.records[id];
      if (!record || (record.kind !== 'PENDING' && record.kind !== 'USED')) return none('NOT_FOUND_OR_EXPIRED');
      if (record.actorRef !== actorRef) return none('ACTOR_MISMATCH');
      if (record.kind === 'USED') return none('ALREADY_USED');
      if (record.assessment.assessmentVersion !== reference.assessmentVersion) return none('VERSION_MISMATCH');
      if (record.assessment.captureSessionId !== input.captureSessionId) return none('SESSION_MISMATCH');
      const changed = record.inputDigest !== preflightInputDigest(input);
      const locationChangedM = Math.round(distanceM([record.pointE6[0] / 1e6, record.pointE6[1] / 1e6], [input.lat, input.lon]));
      state.records[id] = { kind: 'USED', actorRef: record.actorRef, usedAt: now, expiresAt: now + USED_MARKER_TTL_MS };
      return { outcome: changed ? 'BOUND_INPUT_CHANGED' : 'BOUND', preflight: record.assessment, locationChangedM };
    });
  }

  private async transact<T>(fn: (state: State, now: number) => T): Promise<T> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const started = Date.now();
    let lock;
    while (!lock) {
      try { lock = await open(this.lockPath, 'wx', 0o600); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const occupied = code === 'EEXIST' || code === 'EPERM' || (code === 'EACCES' && await stat(this.lockPath).then(() => true).catch(() => false));
        if (!occupied) throw error;
        const age = await stat(this.lockPath).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
        if (age > 30_000) await unlink(this.lockPath).catch(() => undefined);
        else if (Date.now() - started > this.lockWaitMs) throw new Error('location preflight store lock wait expired');
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    try {
      let state: State = { version: 1, records: {} };
      try { state = JSON.parse(await readFile(this.file, 'utf8')) as State; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const now = this.now();
      for (const [key, record] of Object.entries(state.records)) if (record.expiresAt <= now) delete state.records[key];
      const result = fn(state, now);
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
      await rename(tmp, this.file);
      return result;
    } finally {
      await lock.close();
      await unlink(this.lockPath).catch(() => undefined);
    }
  }
}
