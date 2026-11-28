import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fingerprintReferences, type FingerprintHmacKeyring, type FingerprintReference } from './fingerprintReferences';

interface EventBinding {
  canonicalEventRef: string;
  eventRefs: FingerprintReference[];
  linkedRefs: FingerprintReference[];
  visitorRefs: FingerprintReference[];
  createdAt: number;
  expiresAt: number;
  caseId: string | null;
}
interface State { version: 1; events: Record<string, EventBinding>; visitors: Record<string, Record<string, number>> }
export type EventConsumeResult = { status: 'FIRST_USE' | 'SAME_SUBMISSION' | 'REPLAY_CONFLICT'; priorCaseCount: number; eventReference: string };

/** Single-host durable event replay and 90-day pseudonymous visitor index. No raw provider IDs are written. */
export class FileFingerprintEventStore {
  private readonly lockPath: string;
  constructor(
    private readonly file: string,
    private readonly keyring: FingerprintHmacKeyring,
    private readonly now: () => number = Date.now,
    private readonly eventTtlMs = 24 * 60 * 60_000,
    private readonly visitorRetentionMs = 90 * 24 * 60 * 60_000,
    private readonly lockWaitMs = 5_000
  ) { this.lockPath = `${file}.lock`; }

  async consume(eventId: string, linkedId: string, visitorId: string | null): Promise<EventConsumeResult> {
    const eventRefs = fingerprintReferences(this.keyring, 'event_id', eventId);
    const linkedRefs = fingerprintReferences(this.keyring, 'linked_id', linkedId);
    const visitorRefs = visitorId ? fingerprintReferences(this.keyring, 'visitor_id', visitorId) : [];
    return this.transact((state, now) => {
      this.pruneState(state, now);
      const existing = eventRefs.map((ref) => state.events[ref.value]).find(Boolean);
      const priorCaseCount = this.priorCases(state, visitorRefs, now).size;
      const eventReference = eventRefs.find((ref) => ref.keyVersion === this.keyring.activeVersion)!.value;
      if (existing) {
        const sameSubmission = existing.linkedRefs.some((saved) => linkedRefs.some((provided) => provided.keyVersion === saved.keyVersion && provided.value === saved.value));
        return { status: sameSubmission ? 'SAME_SUBMISSION' : 'REPLAY_CONFLICT', priorCaseCount, eventReference };
      }
      const entry: EventBinding = { canonicalEventRef: eventReference, eventRefs, linkedRefs, visitorRefs, createdAt: now, expiresAt: now + this.eventTtlMs, caseId: null };
      for (const ref of eventRefs) state.events[ref.value] = entry;
      return { status: 'FIRST_USE', priorCaseCount, eventReference };
    });
  }

  /** Commit visitor continuity only after the report has a durable case ID. */
  async commit(eventId: string, linkedId: string, caseId: string): Promise<boolean> {
    const eventRefs = fingerprintReferences(this.keyring, 'event_id', eventId);
    const linkedRefs = fingerprintReferences(this.keyring, 'linked_id', linkedId);
    return this.transact((state, now) => {
      this.pruneState(state, now);
      const entry = eventRefs.map((ref) => state.events[ref.value]).find(Boolean);
      if (!entry || !entry.linkedRefs.some((saved) => linkedRefs.some((provided) => provided.keyVersion === saved.keyVersion && provided.value === saved.value))) return false;
      if (entry.caseId && entry.caseId !== caseId) return false;
      entry.caseId = caseId;
      for (const ref of entry.visitorRefs) {
        const byCase = state.visitors[ref.value] ?? (state.visitors[ref.value] = {});
        // Idempotent report retries must not extend the pseudonym retention window.
        if (byCase[caseId] === undefined) byCase[caseId] = now + this.visitorRetentionMs;
      }
      // Once indexed by case, the event replay row no longer needs visitor pseudonyms.
      entry.visitorRefs = [];
      return true;
    });
  }

  async deleteCaseReferences(caseId: string): Promise<{ visitorCaseReferencesRemoved: number; eventBindingsDetached: number }> {
    return this.transact((state, now) => {
      this.pruneState(state, now);
      let visitorCaseReferencesRemoved = 0;
      let eventBindingsDetached = 0;
      for (const [visitorRef, byCase] of Object.entries(state.visitors)) {
        if (byCase[caseId] !== undefined) { delete byCase[caseId]; visitorCaseReferencesRemoved++; }
        if (!Object.keys(byCase).length) delete state.visitors[visitorRef];
      }
      for (const entry of new Set(Object.values(state.events))) if (entry.caseId === caseId) {
        entry.caseId = null;
        // Retain only the short-lived event HMAC as an anti-replay tombstone.
        entry.linkedRefs = [];
        entry.visitorRefs = [];
        eventBindingsDetached++;
      }
      return { visitorCaseReferencesRemoved, eventBindingsDetached };
    });
  }

  async prune(): Promise<void> { await this.transact((state, now) => { this.pruneState(state, now); }); }

  private priorCases(state: State, refs: FingerprintReference[], now: number): Set<string> {
    const cases = new Set<string>();
    for (const ref of refs) for (const [caseId, expiresAt] of Object.entries(state.visitors[ref.value] ?? {})) if (expiresAt > now) cases.add(caseId);
    return cases;
  }

  private pruneState(state: State, now: number): void {
    const unique = new Set(Object.values(state.events));
    for (const entry of unique) if (entry.expiresAt <= now) for (const ref of entry.eventRefs) delete state.events[ref.value];
    for (const [visitorRef, byCase] of Object.entries(state.visitors)) {
      for (const [caseId, expiresAt] of Object.entries(byCase)) if (expiresAt <= now) delete byCase[caseId];
      if (!Object.keys(byCase).length) delete state.visitors[visitorRef];
    }
  }

  private async transact<T>(action: (state: State, now: number) => T): Promise<T> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const started = this.now();
    let lock;
    while (!lock) {
      try { lock = await open(this.lockPath, 'wx', 0o600); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const occupied = code === 'EEXIST' || code === 'EPERM' || (code === 'EACCES' && await stat(this.lockPath).then(() => true).catch(() => false));
        if (!occupied) throw error;
        const age = await stat(this.lockPath).then((s) => this.now() - s.mtimeMs).catch(() => 0);
        if (age > 30_000) await unlink(this.lockPath).catch(() => undefined);
        else if (this.now() - started >= this.lockWaitMs) throw new Error('FINGERPRINT_EVENT_STORE_BUSY');
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    try {
      let state: State = { version: 1, events: {}, visitors: {} };
      try {
        const parsed = JSON.parse(await readFile(this.file, 'utf8')) as State;
        if (parsed.version !== 1 || !parsed.events || !parsed.visitors) throw new Error('FINGERPRINT_EVENT_STORE_CORRUPT');
        state = parsed;
        const canonical = new Map<string, EventBinding>();
        for (const entry of Object.values(state.events)) {
          let shared = canonical.get(entry.canonicalEventRef);
          if (!shared) { shared = entry; canonical.set(entry.canonicalEventRef, shared); }
          for (const ref of entry.eventRefs) state.events[ref.value] = shared;
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const result = action(state, this.now());
      const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      const output = await open(tmp, 'wx', 0o600);
      try { await output.writeFile(JSON.stringify(state)); await output.sync(); } finally { await output.close(); }
      await rename(tmp, this.file);
      let directory;
      try { directory = await open(path.dirname(this.file), 'r'); await directory.sync(); } catch { /* Directory fsync is not supported on every platform. */ }
      finally { await directory?.close(); }
      return result;
    } finally { await lock.close(); await unlink(this.lockPath).catch(() => undefined); }
  }
}
