/**
 * Submission-path deviations (reviewer intelligence, shadow-only).
 *
 * Location checks look at what the client sends. A client under someone's control can also choose
 * *how* it sends: skip the pre-submit check, drop the GPS trail, reuse a confirmation, or run the
 * check many times until it comes back clean. Missing data stays neutral for the location status
 * (a citizen with a slow GPS must never be suspected), but the official client always runs the
 * check and always sends the trail it collected, so a different path is worth a reviewer's look.
 *
 * Every indicator attaches to the case, never to a person, is never shown to the citizen, never
 * changes the P1 status, severity, CV output or case state, and carries a basis and a limitation.
 * Confidences are provisional and uncalibrated.
 */
import type { P1BindingOutcome, PreflightLedgerView, SubmissionProtocolAssessment, SubmissionProtocolIndicator } from '../../src/domain/v5/locationIntegrityP1';

export type { SubmissionProtocolAssessment, SubmissionProtocolIndicator } from '../../src/domain/v5/locationIntegrityP1';

export const PROTOCOL_POLICY = Object.freeze({
  version: 'location-protocol/1-provisional',
  /** Answered + refused checks in one capture session before repetition is noted. */
  repeatedAt: 4,
  /** Distinct location inputs among them before repetition is noted. */
  distinctInputsAt: 3,
  /** Location change after the confirmed check that counts as a moved point (metres). */
  movedAtM: 50
});

export interface ProtocolInput {
  platform: 'PWA' | 'ANDROID_NATIVE';
  locationSource: 'device_gps' | 'map_pin' | 'manual';
  gpsSamplesStatus: 'NONE' | 'PROVIDED' | 'IGNORED_INVALID';
  bindingOutcome: P1BindingOutcome;
  locationChangedM: number | null;
  /** Pre-submit checks counted for this actor and capture session; null when none reached the server. */
  ledger: PreflightLedgerView | null;
}

const FLAGGED_BEFORE_NORMAL = new Set(['SUSPICIOUS', 'LOW_QUALITY', 'MOCK_DETECTED']);

export function assessSubmissionProtocol(input: ProtocolInput): SubmissionProtocolAssessment {
  const out: SubmissionProtocolIndicator[] = [];
  const add = (code: string, confidenceBps: number, basis: string, limitation: string) => out.push({ code, confidenceBps, basis, limitation });
  const ledger = input.ledger;

  if (input.bindingOutcome === 'ACTOR_MISMATCH' || input.bindingOutcome === 'ALREADY_USED' || input.bindingOutcome === 'VERSION_MISMATCH' || input.bindingOutcome === 'SESSION_MISMATCH') {
    add('CONFIRMATION_NOT_ISSUED_FOR_THIS_REPORT', 5000,
      `The location confirmation names a pre-submit check that does not belong to this report (${input.bindingOutcome}); the official form confirms the check it just received.`,
      'A browser tab restored from another session or a client defect can resend an older confirmation.');
  }
  if (input.bindingOutcome === 'BOUND_INPUT_CHANGED') {
    const moved = input.locationChangedM !== null && input.locationChangedM >= PROTOCOL_POLICY.movedAtM;
    add('LOCATION_CHANGED_AFTER_CHECK', moved ? 3000 : 1500,
      `The submitted location evidence differs from the evidence of the confirmed check${input.locationChangedM === null ? '' : ` (point moved ${input.locationChangedM} m)`}; the official form sends the same snapshot it checked.`,
      'An older client version or a location refresh racing the confirmation can also change the snapshot.');
  }
  if (input.bindingOutcome === 'NOT_PROVIDED' && (!ledger || (ledger.attempts === 0 && ledger.refused === 0))) {
    add('PRE_SUBMIT_CHECK_SKIPPED', 2000,
      'No pre-submit location check reached the server for this capture session; the official form runs one before every report.',
      'Older client versions and a network failure during the check produce the same pattern.');
  }
  if (input.platform === 'PWA' && input.locationSource === 'device_gps' && input.gpsSamplesStatus === 'NONE') {
    add('GPS_TRAIL_MISSING_FOR_DEVICE_GPS', 1500,
      'A device-GPS point arrived without the GPS sample trail the official form collects alongside it.',
      'A browser can return a single fix before its location watch delivers samples, for example right after GPS starts.');
  }
  if (input.gpsSamplesStatus === 'IGNORED_INVALID') {
    add('GPS_TRAIL_REJECTED_BY_SCHEMA', 1500,
      'The GPS sample trail did not match the expected shape or time window and was ignored.',
      'A device clock that is far off, or a form left open for a long time, also puts samples outside the window.');
  }
  if (ledger) {
    const tries = ledger.attempts + ledger.refused;
    const flippedToNormal = ledger.statuses.some((s, i) => s === 'NORMAL' && ledger.statuses.slice(0, i).some((p) => FLAGGED_BEFORE_NORMAL.has(p)));
    if (tries >= PROTOCOL_POLICY.repeatedAt && ledger.distinctInputs >= PROTOCOL_POLICY.distinctInputsAt) {
      add('PRE_SUBMIT_CHECK_REPEATED', flippedToNormal ? 5000 : 3000,
        `${tries} pre-submit checks (${ledger.refused} over the limit) with ${ledger.distinctInputs} different location inputs in one capture session${flippedToNormal ? '; the result changed to NORMAL after an earlier flagged result' : ''}.`,
        'Moving to find a better GPS fix and refreshing the location several times also repeats the check.');
    }
  }

  // Network-address correlation across sessions is deferred to a later release (docs/backlog/NETWORK_CORRELATION.md):
  // this release never reads, stores or scores client addresses for location risk.

  return {
    schemaVersion: 'location-protocol/1',
    mode: 'SHADOW',
    indicators: out,
    preflight: ledger,
    limitations: [
      'Describes how the report reached the server, not where the reporter was; it never proves manipulation.',
      `Confidences are provisional and uncalibrated (${PROTOCOL_POLICY.version}).`,
      'Reviewer-only: never shown to the citizen, never changes the location status, severity, CV output or case state.'
    ]
  };
}
