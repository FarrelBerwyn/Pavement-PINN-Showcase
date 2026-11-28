/**
 * v5 case store: a JSON snapshot next to the append-only event log (07 §2.3). The event is written
 * first, then the snapshot, and the snapshot records the chain head, so a truncated or rolled-back
 * log is detected even though each remaining event still verifies.
 */
import { randomBytes, randomUUID, sign, verify as verifySignature } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { actorForAction, applyCommand, isV5Failure, type CommandContext, type V5Command, type V5Failure } from '../../src/domain/v5/stateMachine';
import { blankCase, type V5Actor, type V5Case } from '../../src/domain/v5/model';
import { EventChain, sha256Hex, type ChainEvent, type ChainId, type VerifyReport } from './chain';
import { checkpointText, consistencyProof, merkleRoot, verifyConsistency } from './merkle';
import type { AnchorRecord } from './anchoring';

export interface Checkpoint {
  chainId: ChainId;
  period: string;
  firstSeq: number;
  lastSeq: number;
  root: string;
  prev: string;
  time: string;
  signedText: string;
  checkpointHash: string;
  sig: string;
  keyId: string;
}

export interface IssuedDocument {
  id: string;
  kind: 'AUDIT_REPORT';
  caseId: string;
  publicCode: string;
  version: number;
  supersedes: string | null;
  supersededBy: string | null;
  sha256: string;
  issuedAt: string;
  filePath: string;
  snapshot: { chainId: string; firstSeq: number; lastSeq: number; root: string; period: string; time: string; lastCaseSeq: number };
}

interface Snapshot {
  cases: Record<string, V5Case>;
  heads: Partial<Record<ChainId, { seq: number; hash: string }>>;
  checkpoints: Checkpoint[];
  documents: IssuedDocument[];
  caseDeletions: Record<string, CaseDeletionRecord>;
  /** OpenTimestamps receipts by checkpoint hash. */
  anchors?: Record<string, AnchorRecord>;
}

export interface CheckpointVerifyReport {
  ok: boolean;
  checked: number;
  failures: { index: number; checkpointHash: string; problem: 'TEXT_MISMATCH' | 'HASH_MISMATCH' | 'BAD_SIGNATURE' | 'UNKNOWN_KEY' | 'PREV_LINK_BROKEN' | 'SIZE_DECREASED' | 'ROOT_NOT_IN_LOG' | 'NOT_CONSISTENT' }[];
}

export interface CaseDeletionRecord {
  caseId: string;
  requestedAt: string;
  reasonCode: string;
  actor: { ref: string; role: string; kind: string; overlap_basis: null };
  status: 'PENDING' | 'CASE_REMOVED' | 'COMPLETE';
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(prefix: string): string {
  const bytes = randomBytes(6);
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return `${prefix}-${code}`;
}

export interface TransitionOutcome {
  case: V5Case;
  event: ChainEvent;
}

export class V5Store {
  readonly chain: EventChain;
  private snapshot: Snapshot = { cases: {}, heads: {}, checkpoints: [], documents: [], caseDeletions: {} };
  private readonly file: string;
  private readonly deletionLedgerFile: string;

  constructor(readonly dir: string, private readonly fault?: (boundary: 'AFTER_EVENT_APPEND' | 'AFTER_CASE_SNAPSHOT') => void, deletionLedgerFile = path.join(dir, 'case-deletion-tombstones.jsonl'), requireDeletionLedger = false) {
    fs.mkdirSync(dir, { recursive: true });
    this.chain = new EventChain(dir);
    this.file = path.join(dir, 'cases.json');
    this.deletionLedgerFile = deletionLedgerFile;
    if (requireDeletionLedger && !fs.existsSync(deletionLedgerFile)) throw new Error('CASE_DELETION_LEDGER_MISSING');
    if (fs.existsSync(this.file)) {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Snapshot>;
      this.snapshot = { ...this.snapshot, ...saved, caseDeletions: saved.caseDeletions ?? {} };
    }
    this.loadDeletionLedger();
  }

  private loadDeletionLedger(): void {
    if (!fs.existsSync(this.deletionLedgerFile)) return;
    const rows = fs.readFileSync(this.deletionLedgerFile, 'utf8').split('\n').filter(Boolean);
    for (const line of rows) {
      let row: CaseDeletionRecord;
      try { row = JSON.parse(line) as CaseDeletionRecord; } catch { throw new Error('CASE_DELETION_LEDGER_CORRUPT'); }
      if (!row || typeof row.caseId !== 'string' || !row.caseId || typeof row.requestedAt !== 'string' || !Number.isFinite(Date.parse(row.requestedAt)) || typeof row.reasonCode !== 'string' || !row.actor || typeof row.actor.ref !== 'string' || typeof row.actor.role !== 'string' || typeof row.actor.kind !== 'string') throw new Error('CASE_DELETION_LEDGER_CORRUPT');
      if (!this.snapshot.caseDeletions[row.caseId]) this.snapshot.caseDeletions[row.caseId] = { ...row, status: 'PENDING' };
    }
  }

  private save(): void {
    // A unique same-directory temp avoids cross-process collisions on a shared `.tmp` name.
    // Rename gives atomic replacement for the snapshot file, but does not make the event log
    // and snapshot one transaction or prevent stale multi-process last-writer-wins updates.
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(this.snapshot)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.file);
      let dirFd: number | undefined;
      try { dirFd = fs.openSync(path.dirname(this.file), 'r'); fs.fsyncSync(dirFd); } catch { /* Windows and some filesystems do not fsync directories */ }
      finally { if (dirFd !== undefined) fs.closeSync(dirFd); }
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
  }

  get(id: string): V5Case | null {
    if (this.snapshot.caseDeletions[id]) return null;
    return this.snapshot.cases[id] ?? null;
  }

  caseDeletion(id: string): CaseDeletionRecord | null { return this.snapshot.caseDeletions[id] ?? null; }

  pendingCaseDeletions(): CaseDeletionRecord[] { return Object.values(this.snapshot.caseDeletions).filter((item) => item.status !== 'COMPLETE'); }

  /** Persist a minimal deletion intent before removing case data; no provider IDs are included. */
  beginCaseDeletion(caseId: string, actor: V5Actor, reasonCode: string, now: string): CaseDeletionRecord | null {
    const prior = this.snapshot.caseDeletions[caseId];
    if (prior) return prior;
    if (!this.snapshot.cases[caseId]) return null;
    const intent: CaseDeletionRecord = {
      caseId, requestedAt: now, reasonCode,
      actor: { ref: this.chain.actorRef(actor.kind, actor.personId ?? actor.accountId), role: actor.role, kind: actor.kind, overlap_basis: null },
      status: 'PENDING'
    };
    fs.mkdirSync(path.dirname(this.deletionLedgerFile), { recursive: true });
    const fd = fs.openSync(this.deletionLedgerFile, 'a', 0o600);
    try { fs.writeSync(fd, `${JSON.stringify(intent)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    let dirFd: number | undefined;
    try { dirFd = fs.openSync(path.dirname(this.deletionLedgerFile), 'r'); fs.fsyncSync(dirFd); } catch { /* Some platforms cannot fsync a directory. */ }
    finally { if (dirFd !== undefined) fs.closeSync(dirFd); }
    this.snapshot.caseDeletions[caseId] = intent;
    this.save();
    return intent;
  }

  /** Idempotent audit append followed by case snapshot removal; retry reconciles a crash after append. */
  removeCaseSnapshotForDeletion(caseId: string): boolean {
    const intent = this.snapshot.caseDeletions[caseId];
    if (!intent) return false;
    if (intent.status === 'PENDING') {
      const event = this.chain.append('prod', {
        type: 'case.deleted', entity: { type: 'case', id: caseId }, actor: intent.actor,
        server_received_at: intent.requestedAt,
        payload: { case_id: caseId, reason_code: intent.reasonCode },
        refs: { evidence_sha256: [], corrects_event_hash: null, prev_state: null, next_state: null },
        idempotency: { operationId: `case-deletion:${caseId}`, transitionId: 'case.deleted' }
      });
      this.snapshot.heads.prod = { seq: event.seq, hash: event.event_hash };
      delete this.snapshot.cases[caseId];
      intent.status = 'CASE_REMOVED';
      this.save();
    }
    return true;
  }

  completeCaseDeletion(caseId: string): boolean {
    const intent = this.snapshot.caseDeletions[caseId];
    if (!intent) return false;
    if (intent.status !== 'COMPLETE') { intent.status = 'COMPLETE'; this.save(); }
    return true;
  }

  byPublicCode(code: string): V5Case | null {
    return this.list().find((c) => c.publicCode === code) ?? null;
  }

  list(): V5Case[] {
    return Object.values(this.snapshot.cases).filter((c) => !this.snapshot.caseDeletions[c.id]);
  }

  private chainEvent(c: V5Case, type: string, payload: Record<string, unknown>, actor: V5Actor, now: string, refs: Partial<ChainEvent['refs']>, overlapBasis: string | null): ChainEvent {
    // The submission correlation is an operation ID only while initial case creation is
    // in flight. Reusing it for the entire case lifetime collides on legitimate repeated
    // workflow events (for example multiple work.stage_evidence records).
    const submissionInProgress = !!c.submissionCorrelationId && !c.idempotencyResponse;
    const event = this.chain.append(c.chainId, {
      type,
      entity: { type: 'case', id: c.id },
      actor: { ref: this.chain.actorRef(actor.kind, actor.personId ?? actor.accountId), role: actor.role, kind: actor.kind, overlap_basis: overlapBasis },
      server_received_at: now,
      payload: c.submissionCorrelationId ? { ...payload, submission_correlation_id: c.submissionCorrelationId } : payload,
      idempotency: submissionInProgress ? { operationId: c.submissionCorrelationId!, transitionId: `${type}:${refs.prev_state ?? ''}:${refs.next_state ?? ''}` } : undefined,
      refs
    });
    this.fault?.('AFTER_EVENT_APPEND');
    this.snapshot.heads[c.chainId] = { seq: event.seq, hash: event.event_hash };
    return event;
  }

  /** Runs one command through the state machine and chains its event. */
  apply(c: V5Case, cmd: V5Command, actor: V5Actor, now: string, expectedVersion: number, extra: Partial<CommandContext> = {}): TransitionOutcome | V5Failure {
    const result = applyCommand(c, cmd, { actor, now, expectedVersion, ...extra });
    if (isV5Failure(result)) return result;
    const event = this.chainEvent(result.next, result.event.type, result.event.payload, actorForAction(actor, cmd.action), now, { evidence_sha256: result.event.evidenceSha256, prev_state: result.event.prevState, next_state: result.event.nextState }, result.event.overlapBasis);
    this.snapshot.cases[result.next.id] = result.next;
    this.save();
    this.fault?.('AFTER_CASE_SNAPSHOT');
    return { case: result.next, event };
  }

  /** A change to something other than a case, such as who may enter a workspace. Chained the same way. */
  recordEntity(type: string, entity: { type: string; id: string }, payload: Record<string, unknown>, actor: V5Actor, now: string): ChainEvent {
    const event = this.chain.append('prod', {
      type,
      entity,
      actor: { ref: this.chain.actorRef(actor.kind, actor.personId ?? actor.accountId), role: actor.role, kind: actor.kind, overlap_basis: null },
      server_received_at: now,
      payload,
      refs: { evidence_sha256: [], corrects_event_hash: null, prev_state: null, next_state: null }
    });
    this.snapshot.heads.prod = { seq: event.seq, hash: event.event_hash };
    this.save();
    return event;
  }

  /** An analysis or note that does not change the state: chained, and no version bump. */
  record(c: V5Case, patch: Partial<V5Case>, type: string, payload: Record<string, unknown>, actor: V5Actor, now: string, evidenceSha256: string[] = []): V5Case {
    this.chainEvent(c, type, payload, actor, now, { evidence_sha256: evidenceSha256, prev_state: c.state, next_state: c.state }, null);
    const next = { ...(this.snapshot.cases[c.id] ?? c), ...patch };
    this.snapshot.cases[c.id] = next;
    this.save();
    this.fault?.('AFTER_CASE_SNAPSHOT');
    return next;
  }

  /** Starts a case in memory; it exists only once its SUBMIT event is chained. */
  newCase(fields: Omit<Parameters<typeof blankCase>[0], 'id' | 'publicCode'>, codePrefix: string, deterministicId?: string): V5Case {
    const id = deterministicId ? `CASE-${sha256Hex(deterministicId).slice(0, 16)}` : `CASE-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    return blankCase({ ...fields, id, publicCode: randomCode(codePrefix) });
  }

  eventsFor(caseId: string, chainId: ChainId): ChainEvent[] {
    return this.chain.events(chainId).filter((e) => e.entity.id === caseId);
  }

  /** Full chain check, plus the recorded head so removing the newest events is also caught. */
  verify(chainId: ChainId): VerifyReport & { truncated: boolean } {
    const report = this.chain.verify(chainId);
    const head = this.snapshot.heads[chainId];
    const truncated = report.ok && !!head && (report.checked !== head.seq || report.headHash !== head.hash);
    return { ...report, ok: report.ok && !truncated, truncated };
  }

  /** Ad hoc checkpoint before a document is issued (07 §4.3). Signed; a chain of checkpoints. */
  addCheckpoint(chainId: ChainId, eventHashes: string[], time: string): Checkpoint {
    const previous = [...this.snapshot.checkpoints].reverse().find((c) => c.chainId === chainId);
    const fields = { chainId, period: `adhoc:${time}`, firstSeq: 1, lastSeq: eventHashes.length, root: merkleRoot(eventHashes), prev: previous?.checkpointHash ?? '0'.repeat(64), time };
    const signedText = checkpointText(fields);
    const checkpoint: Checkpoint = { ...fields, signedText, checkpointHash: sha256Hex(signedText), sig: sign(null, Buffer.from(signedText, 'utf8'), this.chain.signingKey).toString('base64'), keyId: this.chain.keyId };
    this.snapshot.checkpoints.push(checkpoint);
    this.save();
    return checkpoint;
  }

  checkpoints(): Checkpoint[] {
    return this.snapshot.checkpoints;
  }

  /**
   * Re-checks every stored checkpoint against itself and against the current log: signed text
   * rebuilds from the fields, hash and Ed25519 signature hold, `prev` links form a chain, sizes never
   * shrink, each root equals the Merkle root of the log prefix it covers, and each checkpoint is an
   * RFC 6962-consistent extension of the one before. A rewritten or truncated history fails here
   * even if someone re-signed the events themselves.
   */
  verifyCheckpoints(chainId: ChainId): CheckpointVerifyReport {
    const keys = this.chain.verificationKeys();
    const hashes = this.chain.eventHashes(chainId);
    const list = this.snapshot.checkpoints.filter((c) => c.chainId === chainId);
    const failures: CheckpointVerifyReport['failures'] = [];
    let prev: Checkpoint | null = null;
    list.forEach((c, index) => {
      const fail = (problem: CheckpointVerifyReport['failures'][number]['problem']) => failures.push({ index, checkpointHash: c.checkpointHash, problem });
      const text = checkpointText({ chainId: c.chainId, period: c.period, firstSeq: c.firstSeq, lastSeq: c.lastSeq, root: c.root, prev: c.prev, time: c.time });
      if (text !== c.signedText) fail('TEXT_MISMATCH');
      else if (sha256Hex(text) !== c.checkpointHash) fail('HASH_MISMATCH');
      const key = keys.get(c.keyId);
      if (!key) fail('UNKNOWN_KEY');
      else if (!verifySignature(null, Buffer.from(c.signedText, 'utf8'), key, Buffer.from(c.sig, 'base64'))) fail('BAD_SIGNATURE');
      if (c.prev !== (prev?.checkpointHash ?? '0'.repeat(64))) fail('PREV_LINK_BROKEN');
      if (prev && c.lastSeq < prev.lastSeq) fail('SIZE_DECREASED');
      if (c.lastSeq > hashes.length || (c.lastSeq > 0 && merkleRoot(hashes.slice(0, c.lastSeq)) !== c.root)) fail('ROOT_NOT_IN_LOG');
      else if (prev && prev.lastSeq > 0 && prev.lastSeq <= c.lastSeq && prev.lastSeq <= hashes.length) {
        const proof = prev.lastSeq === c.lastSeq ? [] : consistencyProof(hashes.slice(0, c.lastSeq), prev.lastSeq);
        if (!verifyConsistency(prev.lastSeq, c.lastSeq, prev.root, c.root, proof)) fail('NOT_CONSISTENT');
      }
      prev = c;
    });
    return { ok: failures.length === 0, checked: list.length, failures };
  }

  anchorFor(checkpointHash: string): AnchorRecord | null {
    return this.snapshot.anchors?.[checkpointHash] ?? null;
  }

  saveAnchor(checkpointHash: string, record: AnchorRecord): void {
    this.snapshot.anchors = { ...(this.snapshot.anchors ?? {}), [checkpointHash]: record };
    this.save();
  }

  addDocument(doc: IssuedDocument): void {
    this.snapshot.documents.push(doc);
    this.save();
  }

  documents(): IssuedDocument[] {
    return this.snapshot.documents;
  }

  document(id: string): IssuedDocument | null {
    return this.snapshot.documents.find((d) => d.id === id) ?? null;
  }

  documentsFor(caseId: string): IssuedDocument[] {
    return this.snapshot.documents.filter((d) => d.caseId === caseId);
  }
}
