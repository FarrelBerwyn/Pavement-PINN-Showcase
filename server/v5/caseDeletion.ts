import type { V5Actor } from '../../src/domain/v5/model';
import type { CaptureService } from './capture';
import type { FileFingerprintEventStore } from './fingerprintEventStore';
import type { V5Store } from './store';

export type CaseDeletionBoundary = 'AFTER_INTENT' | 'AFTER_CASE_REMOVED' | 'AFTER_EVIDENCE_ERASURE' | 'AFTER_FINGERPRINT_ERASURE';
export type CaseDeletionHook = (boundary: CaseDeletionBoundary) => void | Promise<void>;

/** Resumable case deletion. Each step is idempotent; audit metadata contains no provider identifiers. */
export async function deleteCaseWithPrivacyCleanup(
  store: V5Store,
  capture: CaptureService,
  fingerprintEvents: FileFingerprintEventStore | null,
  caseId: string,
  actor?: V5Actor,
  reasonCode?: string,
  now = new Date().toISOString(),
  afterBoundary?: CaseDeletionHook
): Promise<boolean> {
  if (actor && reasonCode) store.beginCaseDeletion(caseId, actor, reasonCode, now);
  const intent = store.caseDeletion(caseId);
  if (!intent) return false;
  if (intent.status === 'COMPLETE') return true;

  await afterBoundary?.('AFTER_INTENT');
  if (!store.removeCaseSnapshotForDeletion(caseId)) return false;
  await afterBoundary?.('AFTER_CASE_REMOVED');
  capture.deleteCaseEvidence(caseId);
  await afterBoundary?.('AFTER_EVIDENCE_ERASURE');
  if (fingerprintEvents) await fingerprintEvents.deleteCaseReferences(caseId);
  await afterBoundary?.('AFTER_FINGERPRINT_ERASURE');
  return store.completeCaseDeletion(caseId);
}

/** Startup/periodic recovery for deletion intents interrupted between durable stores. */
export async function recoverPendingCaseDeletions(
  store: V5Store,
  capture: CaptureService,
  fingerprintEvents: FileFingerprintEventStore | null
): Promise<{ completed: number; pending: number }> {
  let completed = 0;
  let pending = 0;
  for (const deletion of store.pendingCaseDeletions()) {
    try {
      if (await deleteCaseWithPrivacyCleanup(store, capture, fingerprintEvents, deletion.caseId)) completed++;
      else pending++;
    } catch {
      // Keep the durable intent for a safe later retry. Do not log identifiers or reasons.
      pending++;
    }
  }
  return { completed, pending };
}
