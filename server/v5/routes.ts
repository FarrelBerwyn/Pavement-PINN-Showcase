/**
 * v5 API (02 §6), under /api/v5 so the v4 paths and their tests stay as they are. Roles, state and
 * separation of duties are decided here on the server from a signed session, never by the client.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, Router } from 'express';
import { V5_ACTIONS, SYSTEM_ACTOR, caseVisibleTo, type V5Action, type V5Command } from '../../src/domain/v5/stateMachine';
import { V5_STATE_LABELS, type EvidenceRef, type V5Actor, type V5Case, type V5Flag, type V5PinnRun, type V5RiskAssessment } from '../../src/domain/v5/model';
import { ladderStatus, LADDER } from '../../src/domain/v5/escalation';
import { fairCost, type CostRequest, type Mix } from '../../src/domain/v5/costEngine';
import { citizenDisputeTriggersInspection, hasDecree } from '../../src/domain/v5/sod';
import { followUpIsDue, followUpIsOverdue } from '../../src/domain/v5/followUps';
import { bannedWordsIn } from '../../src/domain/v5/wording';
import wordingLibrary from '../../config/wording/neutral_v1.json';
import { callInference } from '../services/inferenceClient';
import { envLimit, rateLimit } from '../middleware/rateLimit';
import { sharedRateLimit } from '../middleware/sharedRateLimit';
import { idempotency } from './idempotency';
import { deviceActor } from './staffAccounts';
import { Workspaces } from '../v6/workspaces';
import { checkReauth, registerV6Routes } from '../v6/routes';
import { AiDecisionLog, registerV6Insights } from '../v6/insights';
import { registerPriceRoutes } from '../v6/priceBook';
import { nearestPlaces } from '../v6/poi';
import { PIN_ACTIONS } from '../../src/domain/v6/roles';
import { sweepEscalations } from './escalationJob';
import { canonicalize, sha256Hex, type ChainEvent, type ChainId } from './chain';
import { V5Store, type IssuedDocument } from './store';
import { RoadRegistry, parseCsv, type RoutingDecision } from './routing';
import { CaptureService, analyseTrace, isCaptureFailure } from './capture';
import { buildPlaceholders, documentVerifyUrl, htmlToPdf, qrFor, renderTemplate, reportProblems } from './documents';
import { inclusionProof, merkleRoot } from './merkle';
import { readReferenceCsv, referenceStatus } from '../runtime/referenceData';
import { anchorCheckpoint, registerTransparencyRoutes } from './transparency';
import { anchorStatusLine } from './anchoring';
import { publicKeyFingerprint } from './chain';
import { assessCitizenRisk, validateCoordinates } from './riskAssessment';
import { normalizePwaLocationIntegrity } from './locationIntegrity';
import { assessLocationRisk, distanceMeters as locationDistanceMeters } from './locationRisk';
import { ANDROID_LOCATION_INTEGRITY_ENABLED } from './locationIntegrity';
import { buildP1Assessment, citizenP1View, type P1Assessment, type P1DetectionStatus } from './locationIntegrityP1';
import { FileLocationPreflightStore, type PreflightBinding, type PreflightInput } from './locationPreflight';
import { assessNativeLocationClaim, type NativeLocationAssessment } from './nativeIntegrity';
import { FileTokenReplayGuard, createPlayIntegrityVerifier, gnssPayloadSha256, playIntegrityConfigFromEnv, type PlayIntegrityVerdict, type PlayIntegrityVerifier } from './playIntegrity';
import { GNSS_CLAIM_TIME_TOLERANCE_MS, analyzeGnss, gnssClaimTimeOffsetMs, parseGnssMeasurementSet, unavailableGnss, type GnssAssessment } from './gnssIntelligence';
import { crossLayerIndicators, fuseLocationEvidence } from './locationRiskFusion';
import { assessSubmissionProtocol } from './locationProtocol';
import { P1_DETECTION_STATUSES, type V5LocationIntegrityP1Record } from '../../src/domain/v5/locationIntegrityP1';
import { GPS_REQUIREMENT_API_MESSAGE, checkGpsRequirement } from '../../src/domain/v5/gpsRequirement';
import { createFingerprintVerificationService, fingerprintConfigFromEnv, type FingerprintAssessment, type FingerprintVerificationService } from './fingerprintVerification';
import { FileFingerprintEventStore } from './fingerprintEventStore';
import { parseFingerprintHmacKeyring } from './fingerprintReferences';
import { deleteCaseWithPrivacyCleanup, recoverPendingCaseDeletions, type CaseDeletionHook } from './caseDeletion';
import { photoGpsPosition } from '../services/photoValidation';
import { reviewActionAllowed, type ReviewAction } from './reviewPolicy';
import { asyncRoute } from '../http/asyncRoute';
import { loginBadgeUrl, publicOrigin } from '../http/publicLinks';
import { publicCoordinate } from '../../src/domain/v5/publicCoordinates';

const SESSION_HOURS = 8;

type ParsedSamples = NonNullable<V5Case['locationSamples']>;
/**
 * GPS samples are shadow-only data: a sample set the server cannot use (phone clock off, form left
 * open, malformed) is ignored and noted, never a reason to refuse the report. Shared by the
 * preflight and the submission so both assess exactly the same evidence.
 */
function parseGpsSampleBody(body: Record<string, unknown>): { locationSamples: ParsedSamples | null; gpsSamplesStatus: 'NONE' | 'PROVIDED' | 'IGNORED_INVALID' } {
  // A capture session without samples (browser watch delivered nothing) is "no samples", not invalid input.
  if (body.gpsSamples === undefined) return { locationSamples: null, gpsSamplesStatus: 'NONE' };
  if (typeof body.captureSessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.captureSessionId) || !Array.isArray(body.gpsSamples) || body.gpsSamples.length < 1 || body.gpsSamples.length > 12) return { locationSamples: null, gpsSamplesStatus: 'IGNORED_INVALID' };
  const samples: ParsedSamples['samples'] = [];
  let previousSequence = 0;
  let previousSampleTime = -Infinity;
  for (const item of body.gpsSamples as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !validateCoordinates(item.lat as number, item.lon as number) || typeof item.accuracyM !== 'number' || !Number.isFinite(item.accuracyM) || item.accuracyM < 0 || typeof item.t !== 'number' || !Number.isFinite(item.t) || item.t > Date.now() + 60_000 || item.t < Date.now() - 30 * 60_000 || item.t < previousSampleTime || !Number.isInteger(item.sequence) || Number(item.sequence) <= previousSequence) return { locationSamples: null, gpsSamplesStatus: 'IGNORED_INVALID' };
    const optional = (value: unknown) => value === null ? null : typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const speed = optional(item.speedMps), altitude = optional(item.altitudeM), heading = optional(item.headingDeg);
    if (speed === undefined || altitude === undefined || heading === undefined || (speed !== null && speed < 0) || (heading !== null && (heading < 0 || heading >= 360))) return { locationSamples: null, gpsSamplesStatus: 'IGNORED_INVALID' };
    previousSequence = Number(item.sequence);
    previousSampleTime = item.t;
    samples.push({ lat: item.lat as number, lon: item.lon as number, accuracyM: item.accuracyM, capturedAt: new Date(item.t).toISOString(), speedMps: speed, altitudeM: altitude, headingDeg: heading, sequence: previousSequence });
  }
  return { locationSamples: { captureSessionId: body.captureSessionId, samples }, gpsSamplesStatus: 'PROVIDED' };
}

export interface V5Options {
  dataDir: string;
  /** Tests only, when the AI service is not running: a failed capture check is noted, not refused. */
  lenientCapture?: boolean;
  /** Optional server-side provider verifier; tests may inject a deterministic implementation. */
  fingerprintVerification?: FingerprintVerificationService;
  /** Tests only: an injected server-side Play Integrity verifier (the real one needs Google credentials). */
  playIntegrityVerifier?: PlayIntegrityVerifier | null;
  /** Tests only: opens native intake without ANDROID_NATIVE_INTAKE_ENABLED. */
  nativeIntakeEnabled?: boolean;
  /** Deterministic fault seam for disk-backed case-deletion integration tests only. */
  caseDeletionFault?: CaseDeletionHook;
}

/** Roles allowed to read the whole case and its event chain (03 matrix: case.read_full). */
const FULL_READ_ROLES = ['FIELD_INSPECTOR', 'COORDINATOR', 'APPROVER', 'REPAIR_CREW', 'SUPERVISOR', 'AUDITOR', 'AGENCY_HEAD'];
const PINN_ROLES = ['FIELD_INSPECTOR', 'COORDINATOR', 'APPROVER', 'AUDITOR'];
const COST_ROLES = ['FIELD_INSPECTOR', 'COORDINATOR', 'APPROVER', 'AUDITOR'];
const DOCUMENT_ROLES = ['COORDINATOR', 'AUDITOR', 'AGENCY_HEAD'];
const FLAG_ROLES = ['COORDINATOR', 'AUDITOR'];
const SPEND_LOWER_LIMIT_C = 120; // Default threshold, TODO_VERIFY: Spec 2018 rev.2 Divisi 6 table.

const REPAIR_OPTIONS: Record<string, string[]> = {
  POTHOLE: ['HOT_MIX_FULL_DEPTH_PATCH', 'COLD_MIX_TEMPORARY'],
  ALLIGATOR: ['OVERLAY', 'MILL_AND_INLAY'],
  SEVERE_BREAKUP: ['RECONSTRUCTION']
};

interface SessionClaims {
  kind: 'STAFF' | 'DEVICE' | 'REMEMBER';
  id: string;
  exp: number;
  /** Staff: raised when the person's code is renewed or revoked. */
  epoch?: number;
  /** Staff: lets the Lock button end this one session. */
  sid?: string;
}

class Sessions {
  private readonly key: Buffer;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session-key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o400 });
    this.key = Buffer.from(fs.readFileSync(file, 'utf8'), 'hex');
  }

  issue(kind: SessionClaims['kind'], id: string, extra: { hours?: number; epoch?: number; sid?: string } = {}): string {
    // A citizen's device key lasts, so "My reports" still works next week; staff hours come from their agency.
    const hours = extra.hours ?? (kind === 'DEVICE' ? 24 * 365 : SESSION_HOURS);
    const claims: SessionClaims = { kind, id, exp: Date.now() + hours * 3_600_000, ...(kind === 'DEVICE' ? {} : { epoch: extra.epoch ?? 0, sid: extra.sid ?? randomBytes(9).toString('hex') }) };
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${body}.${createHmac('sha256', this.key).update(body).digest('base64url')}`;
  }

  read(token: string | undefined): SessionClaims | null {
    if (!token) return null;
    // Exactly body.signature, and the signature in its one canonical spelling: base64url decoding is
    // lenient (extra parts, spare bits in the last character), which let one token appear as many.
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    if (!body || !sig) return null;
    const expected = Buffer.from(createHmac('sha256', this.key).update(body).digest('base64url'));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionClaims;
    return claims.exp > Date.now() ? claims : null;
  }
}

export const caseNow = (_c: V5Case) => new Date().toISOString();

const EVENT_LABEL: Record<string, string> = {
    'case.submitted': 'Citizen report received',
  'case.screening_started': 'Automatic screening started',
  'case.screened': 'Screened and routed to an office',
  'case.duplicate_suggested': 'Possible duplicate noted',
  'case.accepted': 'Accepted by the agency',
  'case.transfer_requested': 'Transfer to another agency asked',
  'case.transfer_confirmed': 'Transfer confirmed',
  'case.referred': 'Sent to an official channel',
  'case.pending_set': 'Delay reason published',
  'case.hazard_marked': 'Warning sign recorded',
  'inspection.assigned': 'Inspector assigned',
  'inspection.submitted': 'Inspection done on site',
  'inspection.verified': 'Inspection checked',
  'inspection.reinspection_requested': 'Inspection to be repeated',
  'pinn.run': 'Expected life calculated',
  'cost.estimated': 'Fair cost calculated',
  'plan.proposed': 'Repair plan proposed',
  'plan.returned': 'Plan returned for changes',
  'plan.approved': 'Repair plan approved',
  'work_order.issued': 'Repair scheduled',
  'work.started': 'Repair started',
  'work.stage_evidence': 'Repair photo added',
  'work.submitted': 'Repair evidence sent',
  'work.rejected': 'Repair needs rework',
  'work.verified': 'Repair checked by supervisor',
  'work.accepted': 'Repair accepted. Under watch',
  'follow_up.recorded': 'Follow-up recorded',
  'follow_up.scheduled': 'Follow-up scheduled',
  'flag.created': 'Under technical review',
  'response.added': 'Agency responded',
  'case.reopened': 'Broke again. Case reopened',
  'case.closed': 'Case closed',
  'document.issued': 'Audit report issued'
};

/** What anyone can see: no reporter, staff or provider data (02 §8.1 P-11). */
export function publicCaseView(c: V5Case, now: string, events: ChainEvent[] = []) {
  const { publicCode, state, closureReason, createdAt, mode, damageClass, sizeBand, routing, pending, hazard, underTechnicalReview, followUps, captureTrust, witnesses, trace, warrantyFlag } = c;
  const ladder = ladderStatus(c, now);
  return {
    publicCode,
    state,
    stateLabel: state ? V5_STATE_LABELS[state].en : null,
    closureReason,
    createdAt,
    mode,
    damageClass,
    sizeBand,
    routing: routing ? { segmentName: routing.segmentName, roadStatus: routing.roadStatus, authorityName: routing.authorityName, officeName: routing.officeName, confidence: routing.confidence, basis: routing.basis, note: routing.note } : null,
    pending,
    hazard,
    // Flags show only as a neutral line in public (02 CO-8.1).
    underTechnicalReview: underTechnicalReview || c.flags.some((f) => f.state === 'OPEN'),
    reviewStatus: c.fraudReview?.status === 'AWAITING_EVIDENCE' ? 'AWAITING_EVIDENCE' : c.fraudReview && !['NORMAL', 'APPROVED', 'REJECTED'].includes(c.fraudReview.status) ? 'UNDER_REVIEW' : null,
    reviewRequest: c.fraudReview?.status === 'AWAITING_EVIDENCE' ? c.fraudReview.requestedEvidenceReason ?? null : null,
    captureTrust,
    witnesses,
    trace: trace ? { lengthM: trace.lengthM, quality: trace.quality } : null,
    warrantyFlag,
    photos: c.evidence.filter((e) => ['OVERVIEW', 'CLOSEUP', 'TRACE_POINT'].includes(e.kind) || (e.kind === 'WORK_STAGE' && (e.stage === 'BEFORE' || e.stage === 'AFTER'))).map((e) => ({ id: e.id, kind: e.kind, stage: e.stage })),
    followUps: followUps.map(({ milestone, dueAt, trigger, result, recordedAt, windowDays }) => ({ milestone, dueAt, trigger, result, recordedAt, windowDays, due: followUpIsDue({ dueAt, result } as never, now), overdue: followUpIsOverdue({ dueAt, result, windowDays } as never, now) })),
    confirmations: { stillFixed: c.citizenConfirmations.filter((x) => x.result === 'OK').length, brokeAgain: c.citizenConfirmations.filter((x) => x.result === 'DAMAGED').length },
    ladder,
    complaintDraftAvailable: ladder.level === 'COMPLAINT' || !c.agencyId,
    handledBy: c.handledBy,
    now,
    // Only event types with a public label: location checks, risk reviews, original-photo access and
    // other internal events stay with staff, and no raw code reaches the citizen.
    timeline: events.filter((e) => e.type !== 'case.screening_started' && Object.hasOwn(EVENT_LABEL, e.type)).map((e) => ({ type: e.type, label: EVENT_LABEL[e.type] ?? e.type, at: e.server_received_at, role: e.actor.role, hash: e.event_hash.slice(0, 12), state: e.refs.next_state ? V5_STATE_LABELS[e.refs.next_state as keyof typeof V5_STATE_LABELS]?.en ?? null : null }))
  };
}

/** Priority with its reasons, so a coordinator can see why (02 CO-1). */
export function priorityOf(c: V5Case, now: string) {
  const reasons: { text: string; points: number }[] = [];
  if (c.hazard) reasons.push({ text: 'Hazard marked', points: 40 });
  if (c.sizeBand === 'L' || c.sizeBand === 'T3') reasons.push({ text: 'Large damage, as reported', points: 30 });
  else if (c.sizeBand === 'M' || c.sizeBand === 'T2') reasons.push({ text: 'Medium damage, as reported', points: 15 });
  if (c.damageClass === 'POTHOLE') reasons.push({ text: 'Pothole', points: 15 });
  if (c.witnesses > 0) reasons.push({ text: `${c.witnesses} witness${c.witnesses === 1 ? '' : 'es'}`, points: Math.min(20, c.witnesses * 5) });
  const ladder = ladderStatus(c, now);
  if (ladder.applies && ladder.daysWaiting > 0) reasons.push({ text: `Waiting ${ladder.daysWaiting} day${ladder.daysWaiting === 1 ? '' : 's'}`, points: Math.min(30, ladder.daysWaiting) });
  const near = nearestPlaces(c.location.latE6 / 1e6, c.location.lonE6 / 1e6);
  if (near.school) reasons.push({ text: `Dekat sekolah: ${near.school.name} (${near.school.distanceM} m)`, points: 20 });
  if (near.hospital) reasons.push({ text: `Dekat rumah sakit: ${near.hospital.name} (${near.hospital.distanceM} m)`, points: 20 });
  if (c.routing?.confidence === 'LOW') reasons.push({ text: 'Coordinator to confirm the owner', points: 5 });
  return { score: reasons.reduce((sum, r) => sum + r.points, 0), reasons };
}

const describeRouting = (d: RoutingDecision): NonNullable<V5Case['routing']> => ({
  segmentId: d.segment?.id ?? null,
  segmentName: d.segment?.name ?? null,
  roadStatus: d.status,
  authorityId: d.authorityId,
  authorityName: d.authorityName,
  authorityLevel: d.status,
  officeId: d.officeId,
  officeName: d.officeName,
  confidence: d.confidence,
  basis: `${d.basis} ${d.legalBasis}.`,
  note: d.coordinatorPrompt
});

const REGION_PREFIX = { jakarta: 'JKT', karawang: 'KRW' } as const;

export interface V5Runtime {
  store: V5Store;
  capture: CaptureService;
  registry: RoadRegistry;
}

export function registerV5Routes(router: Router, options: V5Options): V5Runtime {
  const dir = path.join(options.dataDir, 'v5');
  const deletionLedger = process.env.V5_DELETION_LEDGER_PATH?.trim();
  const store = new V5Store(dir, undefined, deletionLedger ? path.resolve(deletionLedger) : path.join(dir, 'case-deletion-tombstones.jsonl'), process.env.V5_DELETION_LEDGER_REQUIRED === 'true');
  const sessions = new Sessions(dir);
  const capture = new CaptureService(dir, options.lenientCapture === true);
  const fingerprintConfig = fingerprintConfigFromEnv(process.env);
  const fingerprintKeyring = parseFingerprintHmacKeyring(process.env.FINGERPRINT_PSEUDONYM_KEYS_JSON);
  const fingerprintEvents = fingerprintKeyring ? new FileFingerprintEventStore(
    path.join(dir, 'fingerprint-integrity.json'), fingerprintKeyring, Date.now,
    24 * 60 * 60_000, (fingerprintConfig.visitorRetentionDays ?? 90) * 24 * 60 * 60_000
  ) : null;
  const fingerprint = options.fingerprintVerification ?? createFingerprintVerificationService(fingerprintConfig, fetch, Date.now, fingerprintEvents);
  if (fingerprintEvents) {
    void fingerprintEvents.prune().catch(() => undefined);
    setInterval(() => { void fingerprintEvents.prune().catch(() => undefined); }, 24 * 60 * 60_000).unref();
  }
  const locationPreflights = new FileLocationPreflightStore(path.join(dir, 'location-preflight.json'));
  // P3: native intake opens only with an explicit flag AND a configured server-side token verifier.
  const playIntegrityEnv = playIntegrityConfigFromEnv(process.env);
  const playIntegrity: PlayIntegrityVerifier | null = options.playIntegrityVerifier !== undefined
    ? options.playIntegrityVerifier
    : createPlayIntegrityVerifier(playIntegrityEnv.config, new FileTokenReplayGuard(path.join(dir, 'play-integrity-tokens.json')));
  const nativeIntakeEnabled = ANDROID_LOCATION_INTEGRITY_ENABLED || ((options.nativeIntakeEnabled ?? process.env.ANDROID_NATIVE_INTAKE_ENABLED === 'true') && playIntegrity !== null);
  const recoverDeletions = () => { void recoverPendingCaseDeletions(store, capture, fingerprintEvents); };
  recoverDeletions();
  setInterval(recoverDeletions, 60_000).unref();
  const workspaces = new Workspaces(path.join(options.dataDir, 'v6'));
  // Parsed on first use: every createApp() in the v4 tests passes through here.
  let loadedRegistry: RoadRegistry | null = null;
  const roads = () => (loadedRegistry ??= new RoadRegistry());
  const registry = { officeContact: (id: string) => roads().officeContact(id), areaRings: (name: string) => roads().areaRings(name), decide: (...args: Parameters<RoadRegistry['decide']>) => roads().decide(...args), segmentsInBox: (...args: Parameters<RoadRegistry['segmentsInBox']>) => roads().segmentsInBox(...args), nearestRoadDistanceM: (...args: Parameters<RoadRegistry['nearestRoadDistanceM']>) => roads().nearestRoadDistanceM(...args), get version() { return roads().version; }, get available() { return roads().available; } } as RoadRegistry;
  // Overridable for test harnesses only (like the durable limits below); production keeps 240/min.
  const writeLimit = rateLimit('v5-write', envLimit('V5_WRITE_LIMIT', 240), 60_000);
  // Unauthenticated reads: a whole-chain verification hashes the full log, so it gets a tighter limit
  // than the light public pages (a map view loads many thumbnails).
  const publicHeavyLimit = rateLimit('v5-public-heavy', envLimit('V5_PUBLIC_HEAVY_LIMIT', 60), 60_000);
  const publicReadLimit = rateLimit('v5-public-read', 600, 60_000);
  // Pre-submit location checks per IP on top of the per-session/per-actor caps in the preflight store:
  // new device sessions are cheap, so this bounds the store writes one address can cause. Generous
  // because many phones share one address on Indonesian mobile networks (CGNAT).
  const preflightIpLimit = rateLimit('v5-preflight-ip', envLimit('V5_PREFLIGHT_IP_LIMIT', 120), 60_000);
  // Buckets follow the VERIFIED session (anonymous callers: their IP). The raw header used to be the
  // key, so any made-up or re-spelled token opened a fresh bucket. Issuing device sessions is always
  // per IP, or each new token would buy the next one a new bucket.
  const limitKey = (perIpOnly: boolean) => (req: Request) => {
    const claims = perIpOnly ? null : sessions.read(req.get('x-v5-session') ?? undefined);
    return claims ? `session:${claims.kind}:${claims.id}` : `ip:${req.ip ?? 'unknown'}`;
  };
  const durableLimit = (name: string, fallback: number, perIpOnly = false) => sharedRateLimit(
    path.join(dir, 'rate-limits.json'), name,
    Math.max(1, Number.parseInt(process.env[`V5_${name.toUpperCase()}_LIMIT`] ?? '', 10) || fallback),
    60_000,
    limitKey(perIpOnly)
  );
  const sessionIssueLimit = durableLimit('session-issue', 10, true);
  const evidenceLimit = durableLimit('evidence-upload', 30);
  const caseSubmissionLimit = durableLimit('case-submit', 10);
  // This projection is intentionally narrower than reviewer evidence: no coordinates, score,
  // routing, policy internals, or detector claim is returned to the citizen.
  const citizenLocationIntegrity = (integrity: V5Case['locationIntegrity'], assessment?: V5RiskAssessment) => {
    const reasons = integrity?.reasonCodes ?? integrity?.signals ?? [];
    return {
      assessmentId: assessment?.assessmentId ?? null,
      // Server clock: the warning shows when the server assessed the report, never a device time.
      assessedAt: assessment?.at ?? null,
      assessmentVersion: assessment?.version ?? null,
      status: integrity?.status ?? 'SIGNAL_UNAVAILABLE',
      quality: reasons.includes('GPS_ACCURACY_LOW') ? 'LOW_ACCURACY' : 'NOT_ASSESSED',
      freshness: reasons.includes('LOCATION_TIME_SUSPICIOUS') ? 'STALE_OR_INVALID' : reasons.includes('LOCATION_TIME_UNAVAILABLE') ? 'UNAVAILABLE' : 'NOT_ASSESSED',
      reasonCodes: reasons.filter((code) => ['GPS_ACCURACY_LOW', 'LOCATION_TIME_SUSPICIOUS', 'LOCATION_TIME_UNAVAILABLE', 'NATIVE_MOCK_SIGNAL_UNAVAILABLE', 'DEVICE_GPS_SIGNAL_UNAVAILABLE'].includes(code))
    };
  };
  const caseIdempotency = idempotency(path.join(dir, 'idempotency.json'), (correlationId) => {
    const existing = store.list().find((c) => c.submissionCorrelationId === correlationId);
    if (!existing) return null;
    if (existing.idempotencyResponse) return { status: 200, body: existing.idempotencyResponse };
    const events = store.eventsFor(existing.id, existing.chainId);
    const duplicates = store.list().filter((other) => other.id !== existing.id && other.state && V5_STATE_LABELS[other.state].open && distanceM(other, existing) <= 25).map((other) => other.publicCode);
    const assessment = existing.riskAssessments?.at(-1);
    return { status: 200, body: { success: true, data: { handledBy: existing.handledBy, caseId: existing.id, publicCode: existing.publicCode, state: existing.state, routing: existing.routing ?? null, screening: existing.screening ?? { status: 'MODEL_UNAVAILABLE', modelId: null, label: null, score: null }, duplicates, reviewStatus: existing.fraudReview?.status === 'AWAITING_EVIDENCE' ? 'AWAITING_EVIDENCE' : existing.fraudReview?.status === 'NORMAL' ? null : 'UNDER_REVIEW', locationWarningLevel: existing.locationIntegrity?.warningLevel ?? 'UNKNOWN', locationIntegrity: citizenLocationIntegrity(existing.locationIntegrity, assessment), locationIntegrityP1: existing.locationIntegrityP1 ? { ...citizenP1View(existing.locationIntegrityP1.current), confirmedAssessmentId: existing.locationIntegrityP1.binding.preflightAssessmentId } : null, eventHash: events.at(-1)?.event_hash } } };
  });
  const locationIntegrityIdempotency = idempotency(path.join(dir, 'location-integrity-idempotency.json'));

  capture.purgeOriginals();
  setInterval(() => capture.purgeOriginals(), 3_600_000).unref();
  const sweep = () => sweepEscalations(store, new Date().toISOString());
  sweep();
  setInterval(sweep, 900_000).unref();

  const sendFail = (res: Response, status: number, code: string, message: string, rule?: string) =>
    res.status(status).json({ success: false, error: { code, message, ...(rule ? { rule } : {}) } });
  const httpStatus = (code: string) => (code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : code === 'VERSION_CONFLICT' || code === 'INVALID_TRANSITION' ? 409 : code === 'UNAUTHENTICATED' ? 401 : 400);

  const actorOf = (req: Request): V5Actor | null => {
    const claims = sessions.read(req.get('x-v5-session') ?? undefined);
    if (!claims) return null;
    if (claims.kind === 'DEVICE') return deviceActor(claims.id);
    if (claims.kind !== 'STAFF') return null;
    const now = new Date().toISOString();
    const member = workspaces.member(claims.id);
    return member && workspaces.sessionValid(member, claims.sid, claims.epoch, now) ? workspaces.actorFor(member, now) : null;
  };

  /** Whether any duty this person holds is one of these roles. */
  const can = (actor: V5Actor, roles: readonly string[]) => (actor.duties ?? [actor.role]).some((r) => roles.includes(r));
  const visible = (actor: V5Actor) => store.list().filter((c) => caseVisibleTo(c, actor));

  const staffCase = (req: Request, res: Response, roles: readonly string[]): { actor: V5Actor; c: V5Case } | null => {
    const actor = actorOf(req);
    if (!actor) { sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.'); return null; }
    if (!can(actor, roles)) { sendFail(res, 403, 'FORBIDDEN', 'Your role cannot see this.'); return null; }
    const c = store.get(req.params.id);
    // Another agency's case looks the same as no case at all.
    if (!c || !caseVisibleTo(c, actor)) { sendFail(res, 404, 'NOT_FOUND', 'Case not found.'); return null; }
    return { actor, c };
  };

  // Physical case deletion preserves a minimal signed audit tombstone and resumes cleanup after crashes.
  router.delete('/api/v5/cases/:id', writeLimit, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a staff session first.');
    if (actor.kind !== 'PERSON' || !can(actor, ['ADMIN'])) return sendFail(res, 403, 'FORBIDDEN', 'Only an Operations Manager may delete a case.');
    const caseId = req.params.id;
    const prior = store.caseDeletion(caseId);
    const target = store.get(caseId);
    if (!target && !prior) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    // An Operations Manager deletes only their own agency's cases.
    if (target && !caseVisibleTo(target, actor)) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    const reasonCode = req.body?.reasonCode;
    if (!prior && (typeof reasonCode !== 'string' || !/^[A-Z][A-Z0-9_]{2,39}$/.test(reasonCode))) return sendFail(res, 400, 'VALIDATION', 'A deletion reason code is required.');
    try {
      const complete = await deleteCaseWithPrivacyCleanup(store, capture, fingerprintEvents, caseId, actor, typeof reasonCode === 'string' ? reasonCode : undefined, new Date().toISOString(), options.caseDeletionFault);
      if (!complete) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
      return res.json({ success: true, data: { caseId, deleted: true, privacyCleanup: 'COMPLETE' } });
    } catch {
      // The durable deletion intent is retained; the same DELETE may be retried safely.
      return sendFail(res, 503, 'DELETION_PENDING', 'Deletion is recorded and cleanup will resume safely. Retry this request if needed.');
    }
  }));

  /** Applies one command, chains it and answers. */
  const respondOutcome = (res: Response, outcome: ReturnType<V5Store['apply']>) => {
    if ('ok' in outcome) return sendFail(res, httpStatus(outcome.code), outcome.code, outcome.message, outcome.rule);
    return res.json({ success: true, data: { case: outcome.case, event: { seq: outcome.event.seq, event_hash: outcome.event.event_hash, type: outcome.event.type } } });
  };

  // Which location-integrity layers this server can actually use. Booleans and codes only: no key,
  // key prefix, service account or endpoint credential is ever returned.
  router.get('/api/v5/location-integrity/providers', (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    if (!can(actor, ['COORDINATOR', 'AGENCY_HEAD', 'SUPERVISOR', 'ADMIN', 'AUDITOR'])) return sendFail(res, 403, 'FORBIDDEN', 'Staff only.');
    res.json({ success: true, data: {
      p1LocationEngine: { status: 'ACTIVE', mode: 'SHADOW' },
      fingerprint: {
        status: !fingerprintConfig.enabled ? 'DISABLED' : !fingerprintConfig.secretKey ? 'MISSING_SECRET' : fingerprintConfig.configurationError ? 'MISCONFIGURED' : !fingerprintKeyring ? 'MISSING_PSEUDONYM_KEYRING' : 'CONFIGURED_NOT_LIVE_VALIDATED',
        region: fingerprintConfig.region,
        browserAgent: 'BUILD_TIME_VITE_ENV'
      },
      playIntegrity: { status: playIntegrity ? 'CONFIGURED_NOT_LIVE_VALIDATED' : 'NOT_CONFIGURED', problem: playIntegrity ? null : playIntegrityEnv.problem },
      androidNativeIntake: { status: nativeIntakeEnabled ? 'ENABLED' : 'DISABLED', compiledDefault: ANDROID_LOCATION_INTEGRITY_ENABLED },
      gnss: { status: nativeIntakeEnabled ? 'NATIVE_ONLY' : 'UNSUPPORTED_WITHOUT_NATIVE', analyzer: 'gnss-heuristics/1-provisional' },
      fusion: { model: 'location-fusion/1-provisional', status: 'PROVISIONAL_UNCALIBRATED' }
    } });
  });

  router.get('/api/v5/config', (_req, res) => {
    res.json({ success: true, data: { actions: V5_ACTIONS, ladder: LADDER } });
  });

  registerTransparencyRoutes(router, { store, actorOf, can, sendFail });
  registerV6Routes(router, { workspaces, store, sessions, actorOf, sendFail, qrFor });
  registerPriceRoutes(router, { workspaces, store, actorOf, sendFail, dataDir: options.dataDir });
  registerV6Insights(router, { workspaces, store, capture, decisions: new AiDecisionLog(path.join(options.dataDir, 'v6')), actorOf, sendFail, visible, caseNow, boundary: (name) => registry.areaRings(name) });

  // Who can be assigned: staff only, no contact details.
  router.get('/api/v5/staff', (req, res) => {
    const actor = actorOf(req);
    if (!actor || actor.kind !== 'PERSON' || !actor.agencyId || actor.onlyCaseId) return sendFail(res, 403, 'FORBIDDEN', 'Staff only.');
    res.json({ success: true, data: workspaces.members(actor.agencyId).filter((m) => m.status === 'ACTIVE' && m.role !== 'CONTRACTOR').map((m) => ({ accountId: m.id, role: m.role, displayName: m.name })) });
  });

  // Citizens have no login: a pseudonymous device identity only (02 C-1).
  router.post('/api/v5/session/device', sessionIssueLimit, (_req, res) => {
    const deviceId = `DEV-${randomUUID()}`;
    res.json({ success: true, data: { token: sessions.issue('DEVICE', deviceId), pseudonym: `Warga-${deviceId.slice(4, 8).toUpperCase()}` } });
  });

  router.get('/api/v5/me', (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    const member = workspaces.member(actor.accountId);
    res.json({ success: true, data: { role: actor.role, kind: actor.kind, accountId: actor.accountId, displayName: member?.name ?? null, v6Role: actor.v6Role ?? null, agencyName: actor.agencyId ? workspaces.agency(actor.agencyId)?.name ?? null : null, agencyLogo: actor.agencyId ? workspaces.agency(actor.agencyId)?.logoUri ?? null : null, onlyCaseId: actor.onlyCaseId ?? null } });
  });

  // ---- Capture ------------------------------------------------------------------------------
  router.post('/api/v5/capture/nonce', writeLimit, (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Start a session first.');
    const action = String(req.body?.action ?? req.body?.purpose ?? 'REPORT');
    const digest = req.body?.evidenceDigest;
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return sendFail(res, 400, 'VALIDATION', 'Evidence digest is required.');
    res.json({ success: true, data: capture.issueNonce(actor.accountId, action, digest) });
  });

  router.post('/api/v5/evidence', evidenceLimit, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Start a session first.');
    if (actor.role === 'AUDITOR' || actor.role === 'ADMIN' || actor.role === 'AGENCY_HEAD' || actor.role === 'APPROVER') return sendFail(res, 403, 'FORBIDDEN', 'Your role does not capture evidence.');
    const body = req.body ?? {};
    const c = body.caseId ? store.get(String(body.caseId)) : null;
    // A photo is sent first and attached to a case later, where the same limit applies again.
    if (actor.onlyCaseId && c && c.id !== actor.onlyCaseId) return sendFail(res, 403, 'FORBIDDEN', 'This code opens one work order only.');
    const maxM = can(actor, ['SUPERVISOR']) && c?.state === 'WORK_SUBMITTED' ? 200 : 50;
    const result = await capture.capture({ ownerId: actor.accountId, image: body.image, nonce: body.nonce, purpose: body.kind, kind: body.kind, stage: body.stage, gps: body.gps, gpsSamples: body.gpsSamples, motionSamples: body.motionSamples, queuedOffline: body.queuedOffline === true, clientTime: body.clientTime, values: body.values ?? null, near: c ? { latE6: c.location.latE6, lonE6: c.location.lonE6, maxM } : null });
    if (isCaptureFailure(result)) return sendFail(res, httpStatus(result.code) === 400 && result.code !== 'VALIDATION' ? 422 : httpStatus(result.code), result.code, result.message);
    const { ownerId: _owner, sha256OriginalEnc: _enc, clipEmbedding: _clip, ...view } = result;
    res.json({ success: true, data: { ...view, imageUrl: `/api/v5/evidence/${result.id}/image` } });
  }));

  // Public derivative only: blurred, EXIF-free. The original is never served.
  router.get('/api/v5/evidence/:id/image', publicReadLimit, (req, res) => {
    const record = capture.get(req.params.id);
    if (!record || (record.usedByCaseId && store.caseDeletion(record.usedByCaseId))) return sendFail(res, 404, 'NOT_FOUND', 'Photo not found.');
    const file = capture.imagePath(req.params.id);
    if (!file) return sendFail(res, 404, 'NOT_FOUND', 'Photo not found.');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.type('jpeg').send(fs.readFileSync(file));
  });

  router.get('/api/v5/evidence/:id/original', (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Sign in before reviewing original evidence.');
    if (!can(actor, ['COORDINATOR', 'AGENCY_HEAD', 'SUPERVISOR'])) return sendFail(res, 403, 'FORBIDDEN', 'Only an authorized reviewer may open original evidence.');
    const evidenceId = req.params.id;
    const c = store.list().find((candidate) => candidate.evidence.some((ref) => ref.id === evidenceId));
    if (!c || !caseVisibleTo(c, actor)) return sendFail(res, 404, 'NOT_FOUND', 'Evidence not found.');
    let original: Buffer | null;
    try {
      original = capture.originalBytes(evidenceId);
    } catch {
      return sendFail(res, 500, 'EVIDENCE_INTEGRITY', 'The encrypted original could not be verified.');
    }
    if (!original) return sendFail(res, 410, 'EVIDENCE_EXPIRED', 'The encrypted original is no longer available.');
    store.record(c, {}, 'evidence.original_accessed', { evidence_id: evidenceId, reason: 'Authorized staff review opened the encrypted original.', case_state: c.state }, actor, new Date().toISOString());
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.type('jpeg').send(original);
  });

  router.get('/api/v5/evidence/:id', publicReadLimit, (req, res) => {
    const r = capture.get(req.params.id);
    if (!r || (r.usedByCaseId && store.caseDeletion(r.usedByCaseId))) return sendFail(res, 404, 'NOT_FOUND', 'Photo not found.');
    // Public and unauthenticated (evidence ids are on public pages): an allowlist, never the record.
    // The GPS trail, client time, checks, case link and hashes stay with staff (review-detail).
    res.json({ success: true, data: { id: r.id, kind: r.kind, stage: r.stage, captureTrust: r.captureTrust, sha256Public: r.sha256Public, receivedAt: r.receivedAt, privacy: r.privacy, imageUrl: `/api/v5/evidence/${r.id}/image` } });
  });

  // ---- Routing and map ----------------------------------------------------------------------
  /** The "Handled by" card (v6 §1): who, where, why, in plain words. */
  const STATUS_WORD: Record<string, string> = { NASIONAL: 'jalan nasional', TOL: 'jalan tol', PROVINSI: 'jalan provinsi', KABUPATEN: 'jalan kabupaten', KOTA: 'jalan kota', DESA: 'jalan desa', KHUSUS: 'jalan khusus', UNKNOWN: 'jalan yang statusnya belum diketahui' };
  const handledBy = (d: { status: string; officeChain: string[]; officeName: string; segment: { name: string | null } | null; area: { kota: string | null; region: string | null; kecamatan: string | null }; confidence: string }, agencyId: string | null) => {
    const agency = agencyId ? workspaces.agency(agencyId) : null;
    const contactOffice = agency ? agency.id : d.officeChain.find((id) => registry.officeContact(id).address) ?? d.officeChain[0];
    const contact = contactOffice ? registry.officeContact(contactOffice) : { address: null, phone: null, channel: null };
    const place = d.area.kota ?? (d.area.region === 'karawang' ? 'Kabupaten Karawang' : null);
    return {
      connected: !!agency,
      name: agency?.name ?? d.officeName,
      fieldOffice: agency && d.officeName !== agency.name ? d.officeName : null,
      address: contact.address,
      phone: contact.phone,
      reason: `${d.segment?.name ?? 'Jalan ini'} ${d.confidence === 'LOW' ? 'diperkirakan' : ''} berstatus ${STATUS_WORD[d.status] ?? d.status}${place ? `, wilayah ${place}` : ''}.`.replace(/\s+/g, ' ')
    };
  };

  router.get('/api/v5/routing/resolve', publicReadLimit, (req, res) => {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return sendFail(res, 400, 'VALIDATION', 'Latitude and longitude are required.');
    const toll = req.query.toll === 'yes' || req.query.toll === 'no' ? (req.query.toll as 'yes' | 'no') : null;
    const decision = registry.decide(lat, lon, Number(req.query.accuracy) || 25, toll);
    res.json({ success: true, data: { ...decision, handledBy: handledBy(decision, workspaces.routeAgency(decision)?.id ?? null) } });
  });

  router.get('/api/v5/public/segments', publicReadLimit, (req, res) => {
    const box = String(req.query.bbox ?? '').split(',').map(Number);
    if (box.length !== 4 || box.some((n) => !Number.isFinite(n))) return sendFail(res, 400, 'VALIDATION', 'bbox must be south,west,north,east.');
    res.json({ success: true, data: registry.segmentsInBox(box[0], box[1], box[2], box[3]) });
  });

  router.get('/api/v5/public/cases', publicReadLimit, (_req, res) => {
    const now = new Date().toISOString();
    res.json({ success: true, data: store.list().filter((c) => c.state && c.state !== 'MERGED').map((c) => ({ publicCode: c.publicCode, lat: publicCoordinate(c.location.latE6), lon: publicCoordinate(c.location.lonE6), state: c.state, repaired: c.state === 'MONITORING' || (c.state === 'CLOSED' && c.closureReason === 'MONITORING_COMPLETE'), stateLabel: V5_STATE_LABELS[c.state!].en, photoId: c.evidence.find((e) => e.kind === 'OVERVIEW' || e.kind === 'TRACE_POINT')?.id ?? null, damageClass: c.damageClass, hazard: c.hazard, ladderLevel: ladderStatus(c, now).level })) });
  });

  // ---- Report (citizen and staff) -----------------------------------------------------------
  // Prior positions of the same pseudonymous reporter. Only earlier device-GPS reports are positions;
  // a map pin elsewhere is not travel.
  const locationHistoryFor = (actorRef: string, excludeCaseId: string | null) => store.list()
    .filter((old) => old.id !== excludeCaseId && old.createdBy.ref === actorRef && (old.locationIntegrity?.source ?? 'device_gps') === 'device_gps')
    .map((old) => ({ lat: old.location.latE6 / 1e6, lon: old.location.lonE6 / 1e6, accuracyM: old.location.accuracyM, receivedAt: old.createdAt }))
    .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt)).slice(-5);
  const captureSessionOf = (body: Record<string, unknown>) => typeof body.captureSessionId === 'string' && /^[0-9a-f-]{36}$/i.test(body.captureSessionId) ? body.captureSessionId : null;
  const p1SampleStatus = (status: 'NONE' | 'PROVIDED' | 'IGNORED_INVALID') => status === 'PROVIDED' ? 'AVAILABLE' as const : status === 'NONE' ? 'UNAVAILABLE' as const : 'IGNORED_INVALID' as const;

  /**
   * Pre-submit P1 check. Runs the same engine on the same capture session as the submission, so the
   * citizen's warning comes from the backend, not from the browser. The full assessment is kept
   * server-side and bound to the report when the citizen confirms; the citizen gets status + topics.
   * Shadow-only: the result never blocks a report.
   */
  router.post('/api/v5/location-integrity/preflight', preflightIpLimit, writeLimit, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Start a session first.');
    if (!['CITIZEN', 'FIELD_INSPECTOR', 'COORDINATOR'].includes(actor.role)) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot send a report.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lat = body.lat as number, lon = body.lon as number, accuracyM = body.accuracyM as number;
    if (!validateCoordinates(lat, lon)) return sendFail(res, 400, 'VALIDATION', 'Coordinates are invalid. Refresh your location and try again.');
    if (typeof accuracyM !== 'number' || !Number.isFinite(accuracyM) || accuracyM < 0) return sendFail(res, 400, 'VALIDATION', 'Location accuracy is invalid.');
    const locationSource = ['device_gps', 'map_pin', 'manual'].includes(body.locationSource as string) ? body.locationSource as 'device_gps' | 'map_pin' | 'manual' : null;
    if (!locationSource) return sendFail(res, 400, 'VALIDATION', 'Location source is missing.');
    const locationCapturedAt = typeof body.locationCapturedAt === 'string' && Number.isFinite(Date.parse(body.locationCapturedAt)) ? body.locationCapturedAt : null;
    const { locationSamples, gpsSamplesStatus } = parseGpsSampleBody(body);
    const actorRef = store.chain.actorRef(actor.kind, actor.personId ?? actor.accountId);
    const input: PreflightInput = { captureSessionId: captureSessionOf(body), lat, lon, accuracyM, locationSource, locationCapturedAt, samples: locationSamples?.samples ?? [] };
    // Counted before it runs: over the limit the check is refused without a result, so it cannot be
    // used to tune a crafted location feed. The report itself can still be sent and is assessed.
    const admission = await locationPreflights.admit(actorRef, input);
    if (!admission.allowed) return sendFail(res, 429, 'PREFLIGHT_LIMIT', 'Too many location checks for this report. You can still send it; the server checks the location when it arrives.');
    const now = new Date().toISOString();
    const history = locationHistoryFor(actorRef, null);
    const roadDistanceM = registry.nearestRoadDistanceM(lat, lon);
    const risk = assessLocationRisk({ samples: input.samples, receivedAt: now, reportedPoint: [lat, lon], history, roadDistanceM, exifDistanceM: null });
    const previous = await locationPreflights.latestFor(actorRef, input.captureSessionId);
    const assessment = buildP1Assessment({
      stage: 'PREFLIGHT', assessmentId: `LIP1-${randomUUID()}`, assessmentVersion: (previous?.assessmentVersion ?? 0) + 1, previousAssessmentId: previous?.assessmentId ?? null,
      assessedAt: now, captureSessionId: input.captureSessionId, locationSource, accuracyM, capturedAt: locationCapturedAt,
      gpsSamplesStatus: p1SampleStatus(gpsSamplesStatus), sampleCount: input.samples.length, historyCount: history.length, roadDistanceM,
      exif: 'NOT_CHECKED_BEFORE_UPLOAD', risk, fingerprintStatus: 'NOT_CHECKED_AT_PREFLIGHT', nativeStatus: null, nativeEnabled: ANDROID_LOCATION_INTEGRITY_ENABLED
    });
    await locationPreflights.save(actorRef, input, assessment);
    res.json({ success: true, data: { assessment: citizenP1View(assessment) } });
  }));

  router.post('/api/v5/cases', caseSubmissionLimit, caseIdempotency, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Start a session first.');
    if (!['CITIZEN', 'FIELD_INSPECTOR', 'COORDINATOR'].includes(actor.role)) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot send a report.');
    const body = req.body ?? {};
    const mode = body.mode === 'TRACE' ? 'TRACE' : 'SINGLE';
    const lat = body.lat;
    const lon = body.lon;
    if (!validateCoordinates(lat, lon)) return sendFail(res, 400, 'VALIDATION', 'Coordinates are invalid. Refresh your location and try again.');
    const accuracyM = body.accuracyM;
    if (typeof accuracyM !== 'number' || !Number.isFinite(accuracyM) || accuracyM < 0) return sendFail(res, 400, 'VALIDATION', 'Location accuracy is invalid.');
    const confirmation = body.locationConfirmation;
    const confirmedAt = typeof confirmation?.at === 'string' ? Date.parse(confirmation.at) : Number.NaN;
    if (confirmation?.confirmed !== true || !Number.isFinite(confirmedAt) || confirmedAt > Date.now() + 60_000 || Date.now() - confirmedAt > 10 * 60_000) return sendFail(res, 400, 'LOCATION_CONFIRMATION_REQUIRED', 'Confirm that the submitted location is your actual location before sending.');
    const locationSource = ['device_gps', 'map_pin', 'manual'].includes(body.locationSource) ? body.locationSource as 'device_gps' | 'map_pin' | 'manual' : null;
    if (!locationSource) return sendFail(res, 400, 'VALIDATION', 'Location source is missing.');
    // Policy A: a citizen report needs a valid, fresh device GPS fix. Enforced here, before any
    // evidence is claimed or any assessment is stored, independently of the form. Staff roles keep
    // their existing paths. A refusal is an eligibility rule, never a risk point or a mock signal.
    if (actor.role === 'CITIZEN') {
      const gps = checkGpsRequirement({ locationSource: body.locationSource, lat, lon, accuracyM, capturedAt: body.locationCapturedAt }, Date.now());
      if (!gps.ok && gps.rule) return sendFail(res, 400, 'LOCATION_GPS_REQUIRED', GPS_REQUIREMENT_API_MESSAGE[gps.rule], gps.rule);
    }
    const locationCapturedAt = typeof body.locationCapturedAt === 'string' && Number.isFinite(Date.parse(body.locationCapturedAt)) ? body.locationCapturedAt : null;
    const { locationSamples, gpsSamplesStatus } = parseGpsSampleBody(body);

    // Fingerprint links bind the client event to both this idempotency key and capture session.
    const fingerprintIdempotencyKey = req.get('Idempotency-Key') ?? null;
    const fingerprintSessionId = typeof body.captureSessionId === 'string' && /^[0-9a-f-]{36}$/i.test(body.captureSessionId) ? body.captureSessionId : null;
    const fingerprintLinkedId = fingerprintIdempotencyKey && fingerprintSessionId
      ? createHash('sha256').update(`pavement-pinn:fingerprint-link:v1:${fingerprintIdempotencyKey}:${fingerprintSessionId}`).digest('hex')
      : null;
    // Client supplies only Fingerprint's opaque event reference. Smart Signals are fetched and validated by the server.
    const externalIntelligence: FingerprintAssessment = await fingerprint.verify(
      body.fingerprintEventId,
      fingerprintLinkedId
    );

    const decision = registry.decide(lat, lon, accuracyM, body.toll === 'yes' || body.toll === 'no' ? body.toll : null);
    const now = typeof body.__idempotencyAt === 'string' ? body.__idempotencyAt : new Date().toISOString();
    const c0 = store.newCase({
      createdAt: now,
      createdBy: { kind: actor.kind === 'DEVICE' ? 'DEVICE' : 'STAFF', ref: store.chain.actorRef(actor.kind, actor.personId ?? actor.accountId), personId: actor.personId },
      mode,
      location: { latE6: Math.round(lat * 1e6), lonE6: Math.round(lon * 1e6), accuracyM },
      captureTrust: 'LIVE_NONCE',
      locationSamples,
      submissionCorrelationId: typeof body.__idempotencyCorrelationId === 'string' ? body.__idempotencyCorrelationId : null
    }, decision.area.region ? REGION_PREFIX[decision.area.region] : 'IDN', typeof body.__idempotencyCorrelationId === 'string' ? body.__idempotencyCorrelationId : undefined);

    const claimed = capture.claim(body.evidenceIds, actor.accountId, c0.id);
    if (isCaptureFailure(claimed)) return sendFail(res, httpStatus(claimed.code), claimed.code, claimed.message);
    if (claimed.refs.length === 0) return sendFail(res, 400, 'VALIDATION', 'A report needs at least one photo.');

    let trace: V5Case['trace'] = null;
    if (mode === 'TRACE') {
      const points = Array.isArray(body.tracePoints) ? body.tracePoints : [];
      const analysis = analyseTrace(points, claimed.refs.length);
      if (!analysis.longEnough) return sendFail(res, 400, 'VALIDATION', `Walk at least 10 m. So far ${analysis.lengthM} m.`);
      trace = { lengthM: analysis.lengthM, quality: analysis.quality, points: analysis.points };
    }

    const note = typeof body.note === 'string' ? body.note.slice(0, 500) : null;
    if (note && bannedWordsIn(note).length > 0) return sendFail(res, 400, 'VALIDATION', 'Please describe the damage in neutral words.');

    // Optional guesses: shown publicly as damageClass and logged, so only a taxonomy code / size band;
    // anything else is stored as "not given" rather than refusing the report.
    const classGuess = typeof body.classGuess === 'string' && /^[A-Z][A-Z_]{2,39}$/.test(body.classGuess) ? body.classGuess : null;
    const sizeBand = typeof body.sizeBand === 'string' && ['S', 'M', 'L', 'T1', 'T2', 'T3'].includes(body.sizeBand) ? body.sizeBand : null;
    const submit = store.apply({ ...c0, note }, { action: 'SUBMIT', evidence: claimed.refs, classGuess, sizeBand, trace }, actor, now, 0);
    if ('ok' in submit) return sendFail(res, httpStatus(submit.code), submit.code, submit.message, submit.rule);

    // SYSTEM screening: detection result and routing. It ends in TRIAGE, never in ACCEPTED (SYS-3).
    const begin = store.apply(submit.case, { action: 'BEGIN_SCREENING' }, SYSTEM_ACTOR, now, submit.case.version);
    if ('ok' in begin) return sendFail(res, 500, begin.code, begin.message);
    const records = claimed.records;
    const bestDetection = records.flatMap((r) => r.ai.detections).sort((a, b) => b.confidence - a.confidence)[0] ?? null;
    const aiRan = records.some((r) => r.ai.status === 'REAL');
    const screening: V5Case['screening'] = { status: aiRan ? 'REAL' : 'MODEL_UNAVAILABLE', modelId: records.find((r) => r.ai.modelId)?.ai.modelId ?? null, label: bestDetection?.taxonomyCode ?? null, score: bestDetection?.confidence ?? null };
    const duplicateCases = store.list().filter((o) => o.id !== begin.case.id && o.state && V5_STATE_LABELS[o.state].open && distanceM(o, begin.case) <= 25);
    const duplicates = duplicateCases.map((o) => o.publicCode);
    const integrityCapturedAt = locationCapturedAt ?? (typeof records[0]?.clientTime === 'string' ? records[0].clientTime : null);
    // A map pin or typed location has no GPS accuracy (the client sends 999); judging it as poor GPS
    // would score missing data as suspicious. DEVICE_GPS_SIGNAL_UNAVAILABLE records the gap instead.
    const riskInput = { latitude: lat, longitude: lon, accuracyM: locationSource === 'device_gps' ? accuracyM : 0, locationTimestamp: integrityCapturedAt, receivedAt: Date.now(), hasRealDamageDetection: aiRan && bestDetection !== null, bestDetectionConfidence: bestDetection?.confidence ?? null, duplicateCaseCount: duplicateCases.length, duplicateEvidence: records.some((r) => r.checks.duplicate?.startsWith('MATCH_')) };
    const qualityRisk = assessCitizenRisk(riskInput);
    const locationIntegrity = normalizePwaLocationIntegrity({ source: locationSource, capturedAt: integrityCapturedAt, receivedAt: now, accuracyM, confirmation: { confirmed: true, at: new Date(confirmedAt).toISOString() }, riskSignals: qualityRisk.signals });
    const risk = assessCitizenRisk({ ...riskInput, locationIntegrityStatus: locationIntegrity.status });
    const done = store.apply(begin.case, { action: duplicates.length ? 'AUTO_MERGE_SUGGEST' : 'SCREENING_DONE', screening, routing: describeRouting(decision), duplicates }, SYSTEM_ACTOR, now, begin.case.version);
    if ('ok' in done) return sendFail(res, 500, done.code, done.message);
    // No operator in the middle: the report lands in the responsible workspace, or stays public.
    const agency = workspaces.routeAgency(decision);
    const card = handledBy(decision, agency?.id ?? null);
    const receivedAt = store.record(done.case, { agencyId: agency?.id ?? null, handledBy: card, underTechnicalReview: done.case.underTechnicalReview || risk.action !== 'NORMAL_PROCESSING' }, 'routing.inbox', { agency_id: agency?.id ?? null, connected: !!agency, confidence: decision.confidence }, SYSTEM_ACTOR, now);
    const initialAssessment = { assessmentId: `ASSESS-${randomUUID()}`, at: now, score: risk.score, level: risk.level, signals: risk.signals, explanation: risk.signals.map((s) => s.replaceAll('_', ' ').toLowerCase()), evidenceIds: claimed.refs.map((e) => e.id), version: 1, policyId: risk.policyId, policyVersion: risk.policyVersion, policyStatus: risk.policyStatus, scoreBreakdown: risk.scoreBreakdown, routingDecision: risk.action, reason: 'Initial submission assessment', locationIntegrity };
    const initialStatus = risk.action === 'NORMAL_PROCESSING' ? 'NORMAL' : risk.action === 'REQUEST_EVIDENCE' ? 'AWAITING_EVIDENCE' : 'REVIEW';
    const flagged = store.record(receivedAt, { underTechnicalReview: risk.action !== 'NORMAL_PROCESSING', fraudReview: { level: risk.level, score: risk.score, signals: risk.signals, action: risk.action, status: initialStatus, requestedEvidenceReason: initialStatus === 'AWAITING_EVIDENCE' ? 'Mohon kirim foto tambahan yang memperlihatkan kerusakan dan kondisi jalan di sekitarnya.' : null, explanation: initialAssessment.explanation, history: [] }, riskAssessments: [initialAssessment] }, 'case.risk_assessed', { ...initialAssessment, recommended_action: risk.action }, SYSTEM_ACTOR, now);
    const withIntegrity = store.record(flagged, { locationIntegrity }, 'location.claim_recorded', { assessment_id: initialAssessment.assessmentId, assessment_version: initialAssessment.version, citizen_confirmed: true, confirmation_at: locationIntegrity.confirmation.at, coordinate_source: locationSource, client_claimed_capture_at: locationIntegrity.capturedAt, accuracy_m: Math.round(accuracyM), gps_samples_status: gpsSamplesStatus, integrity_status: locationIntegrity.status, adapter_source: locationIntegrity.adapterSource, signal_method: locationIntegrity.signalMethod, signal_trust_level: locationIntegrity.signalTrustLevel, detector_version: locationIntegrity.detectorVersion, reason_codes: locationIntegrity.reasonCodes, warning_level: locationIntegrity.warningLevel, statement: 'Citizen confirmation and coordinates recorded; physical location not verified.' }, actor, now);
    // P1 location checks are kept separate from hazard severity and the existing review action.
    // Prior reports are grouped only by the server's pseudonymous actor reference.
    // Only earlier device-GPS reports are positions; a map pin elsewhere is not travel.
    const locationHistory = locationHistoryFor(withIntegrity.createdBy.ref, withIntegrity.id);
    let exifDistanceM: number | null = null;
    let exifOriginalRead = false;
    for (const evidence of claimed.refs) {
      try {
        const original = capture.originalBytes(evidence.id);
        if (!original) continue;
        exifOriginalRead = true;
        const exif = photoGpsPosition(`data:image/jpeg;base64,${original.toString('base64')}`);
        if (exif && validateCoordinates(exif[0], exif[1])) {
          exifDistanceM = locationDistanceMeters([lat, lon], exif);
          break;
        }
      } catch { /* unavailable/decryption or malformed metadata is neutral in shadow mode */ }
    }
    const roadDistanceM = registry.nearestRoadDistanceM(lat, lon);
    const locationRiskAssessment = assessLocationRisk({
      samples: locationSamples?.samples ?? [], receivedAt: now, reportedPoint: [lat, lon], history: locationHistory,
      roadDistanceM, exifDistanceM
    });
    const browserDeviceSignalsAudit = Object.fromEntries(Object.entries(externalIntelligence.signals).map(([name, item]) => [name, {
      observed_value: item.observedValue,
      status: item.status,
      confidence_bps: item.confidence === null ? null : Math.round(item.confidence * 10_000),
      evidence_source: item.evidenceSource,
      observed_at: item.observedAt,
      reason: item.reason,
      limitation: item.limitation
    }]));
    const shadowed = store.record(withIntegrity, { locationRiskAssessment, browserDeviceIntelligence: externalIntelligence }, 'location.shadow_assessed', {
      mode: locationRiskAssessment.mode, score: locationRiskAssessment.score,
      reasons: locationRiskAssessment.reasons.map((reason) => ({
        code: reason.code, signalBps: Math.round(reason.signal * 10_000), confidenceBps: Math.round(reason.confidence * 10_000),
        points: reason.points, basis: reason.basis, limitation: reason.limitation
      })), limitation: locationRiskAssessment.limitation,
      browser_device_provider_status: externalIntelligence.status,
      browser_device_signals: browserDeviceSignalsAudit
    }, SYSTEM_ACTOR, now);
    if (externalIntelligence.verified && fingerprintLinkedId) await fingerprint.commit(body.fingerprintEventId, fingerprintLinkedId, shadowed.id);

    // Normalized P1 assessment for this submission, bound to the preflight the citizen confirmed.
    // Binding happens only now, after every refusal path, so a failed attempt never consumes it.
    // A missing or mismatched binding is recorded for reviewers; it never refuses the report.
    const p1Input: PreflightInput = { captureSessionId: captureSessionOf(body), lat, lon, accuracyM, locationSource, locationCapturedAt, samples: locationSamples?.samples ?? [] };
    let binding: PreflightBinding;
    try {
      binding = await locationPreflights.bind(shadowed.createdBy.ref, { assessmentId: confirmation?.assessmentId, assessmentVersion: confirmation?.assessmentVersion }, p1Input);
    } catch {
      binding = { outcome: 'BINDING_STORE_UNAVAILABLE', preflight: null, locationChangedM: null };
    }
    // P3 + P4: a native Android claim is assessed only through the server-side token verifier. A PWA
    // never has this layer (UNSUPPORTED); a client-sent verdict or provenance field is ignored.
    const platform: 'PWA' | 'ANDROID_NATIVE' = body.nativeLocationClaim !== undefined ? 'ANDROID_NATIVE' : 'PWA';
    let native: NativeLocationAssessment | null = null;
    let playIntegrityVerdict: PlayIntegrityVerdict | null = null;
    let gnss: GnssAssessment = unavailableGnss('UNSUPPORTED', 'A browser PWA cannot read raw GNSS measurements.');
    if (platform === 'ANDROID_NATIVE') {
      const verifier = nativeIntakeEnabled && playIntegrity ? {
        verify: async (claim: Parameters<PlayIntegrityVerifier['verify']>[0], session: string) => {
          const result = await playIntegrity.verify(claim, session);
          playIntegrityVerdict = playIntegrity.lastVerdict(session);
          return result;
        }
      } : null;
      try {
        native = await assessNativeLocationClaim(body.nativeLocationClaim, p1Input.captureSessionId ?? '', verifier);
      } catch {
        native = null;
      }
      const claimVerified = native?.status === 'VERIFIED_NATIVE_SIGNAL' || native?.status === 'MOCK_INDICATED';
      if (body.gnssMeasurements === undefined) gnss = analyzeGnss(null);
      else {
        // GNSS counts as verified only when its digest is inside the token-bound claim AND its epochs
        // belong to the claimed fix in time: recorded measurements from another moment are not evidence.
        const claim = body.nativeLocationClaim as { gnssSha256?: unknown; capturedAt?: unknown } | null;
        const bound = claimVerified && claim?.gnssSha256 === gnssPayloadSha256(body.gnssMeasurements);
        const parsed = parseGnssMeasurementSet(body.gnssMeasurements, 'ANDROID_NATIVE_UNVERIFIED');
        const offsetMs = parsed ? gnssClaimTimeOffsetMs(parsed, claim?.capturedAt) : null;
        const timely = offsetMs !== null && Math.abs(offsetMs) <= GNSS_CLAIM_TIME_TOLERANCE_MS;
        if (!parsed) gnss = unavailableGnss('UNAVAILABLE', 'The GNSS measurement set did not match the schema and was ignored.');
        else {
          gnss = analyzeGnss({ ...parsed, provenance: bound && timely ? 'ANDROID_NATIVE_VERIFIED' : 'ANDROID_NATIVE_UNVERIFIED' });
          if (bound && !timely) gnss = { ...gnss, limitations: [`GNSS epochs are ${offsetMs === null ? 'without a usable time' : `${Math.round(offsetMs / 1000)} s away from the claimed fix`}; treated as unverified.`, ...gnss.limitations] };
        }
      }
    }
    const p1Current: P1Assessment = buildP1Assessment({
      stage: 'SUBMISSION', assessmentId: `LIP1-${randomUUID()}`, assessmentVersion: binding.preflight ? binding.preflight.assessmentVersion + 1 : 1,
      previousAssessmentId: binding.preflight?.assessmentId ?? null, assessedAt: now, captureSessionId: p1Input.captureSessionId, locationSource, accuracyM,
      capturedAt: integrityCapturedAt, gpsSamplesStatus: p1SampleStatus(gpsSamplesStatus), sampleCount: p1Input.samples.length, historyCount: locationHistory.length,
      roadDistanceM, exif: exifDistanceM !== null ? 'COMPARED' : exifOriginalRead ? 'NOT_PRESENT' : 'UNAVAILABLE', risk: locationRiskAssessment,
      fingerprintStatus: externalIntelligence.status, nativeStatus: native?.status ?? null, nativeEnabled: nativeIntakeEnabled,
      crossLayer: crossLayerIndicators({ fingerprint: externalIntelligence, playIntegrity: playIntegrityVerdict, gnss })
    });
    // Submission-path deviations (pre-submit checks skipped or repeated, confirmation reuse, missing
    // trail): reviewer-only, never the citizen status. A store failure leaves the ledger unknown.
    const preflightLedger = await locationPreflights.ledgerFor(shadowed.createdBy.ref, p1Input.captureSessionId).catch(() => null);
    const protocol = assessSubmissionProtocol({ platform, locationSource, gpsSamplesStatus, bindingOutcome: binding.outcome, locationChangedM: binding.locationChangedM, ledger: binding.outcome === 'BINDING_STORE_UNAVAILABLE' ? null : preflightLedger });
    const fusion = fuseLocationEvidence({ platform, p1: p1Current, fingerprint: externalIntelligence, native, playIntegrity: playIntegrityVerdict, gnss, protocol, assessedAt: now });
    const acknowledgedStatus = P1_DETECTION_STATUSES.includes(confirmation?.acknowledgedStatus) ? confirmation.acknowledgedStatus as P1DetectionStatus : null;
    const p1Record: V5LocationIntegrityP1Record = {
      platform,
      fusion,
      protocol,
      native: native ? { status: native.status, confidenceBps: native.confidence === null ? null : Math.round(native.confidence * 10_000), reason: native.reason, limitation: native.limitation, assessedAt: native.assessedAt, intakeEnabled: nativeIntakeEnabled } : null,
      playIntegrity: playIntegrityVerdict,
      gnss,
      current: p1Current,
      preflight: binding.preflight,
      binding: {
        outcome: binding.outcome,
        preflightAssessmentId: binding.preflight?.assessmentId ?? null,
        preflightStatus: binding.preflight?.detectionStatus ?? null,
        locationChangedM: binding.locationChangedM,
        statusChangedAtSubmission: binding.preflight ? binding.preflight.detectionStatus !== p1Current.detectionStatus : null
      },
      confirmation: {
        confirmed: true,
        at: new Date(confirmedAt).toISOString(),
        acknowledgedAssessmentId: typeof confirmation?.assessmentId === 'string' && /^LIP1-[0-9a-f-]{36}$/.test(confirmation.assessmentId) ? confirmation.assessmentId : null,
        acknowledgedAssessmentVersion: Number.isInteger(confirmation?.assessmentVersion) && confirmation.assessmentVersion > 0 && confirmation.assessmentVersion < 1_000 ? confirmation.assessmentVersion : null,
        acknowledgedStatus
      }
    };
    const p1Recorded = store.record(shadowed, { locationIntegrityP1: p1Record }, 'location.integrity_p1_assessed', {
      assessment: p1Current, preflight_assessment: binding.preflight, binding: p1Record.binding, confirmation: p1Record.confirmation,
      platform, fusion, protocol, native: p1Record.native, play_integrity: playIntegrityVerdict, gnss
    }, SYSTEM_ACTOR, now);
    // The submission response is citizen-facing: expose only the warning category, not internal risk score/signals.
    const responseBody = { success: true, data: { handledBy: card, caseId: p1Recorded.id, publicCode: p1Recorded.publicCode, state: p1Recorded.state, routing: decision, screening, duplicates, reviewStatus: initialStatus === 'AWAITING_EVIDENCE' ? 'AWAITING_EVIDENCE' : initialStatus === 'NORMAL' ? null : 'UNDER_REVIEW', locationWarningLevel: locationIntegrity.warningLevel, locationIntegrity: citizenLocationIntegrity(locationIntegrity, initialAssessment), locationIntegrityP1: { ...citizenP1View(p1Current), confirmedAssessmentId: p1Record.binding.preflightAssessmentId }, eventHash: done.event.event_hash } };
    store.record(p1Recorded, { idempotencyResponse: responseBody }, 'case.idempotency_response_saved', { correlation_id: p1Recorded.submissionCorrelationId }, SYSTEM_ACTOR, now);
    res.json(responseBody);
  }));

  // A contractor's guest badge (onlyCaseId) sees the work, not the review: risk scores, device and
  // browser signals, the GPS trail, location checks and the citizen's device reference stay with
  // agency staff, and so do the matching events.
  const caseForActor = (actor: V5Actor, c: V5Case) => {
    if (!actor.onlyCaseId) return c;
    const { fraudReview: _review, riskAssessments: _assessments, locationRiskAssessment: _shadow, browserDeviceIntelligence: _device, locationSamples: _samples, locationIntegrity: _integrity, locationIntegrityP1: _p1, idempotencyResponse: _response, ...work } = c;
    return { ...work, internalNotes: [], citizenConfirmations: c.citizenConfirmations.map(({ deviceRef: _deviceRef, ...confirmation }) => confirmation) };
  };
  const REVIEW_ONLY_EVENT = /^(location|location_integrity)\.|^case\.(risk_assessed|risk_reassessed|fraud_review|idempotency_response_saved)$|^evidence\.original_accessed$/;

  router.get('/api/v5/cases', (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    if (!can(actor, FULL_READ_ROLES)) return sendFail(res, 403, 'FORBIDDEN', 'Staff only.');
    const data = visible(actor).map((c) => {
      const now = caseNow(c);
      return { ...caseForActor(actor, c), stateLabel: c.state ? V5_STATE_LABELS[c.state].en : null, ladder: ladderStatus(c, now), priority: priorityOf(c, now) };
    }).sort((a, b) => b.priority.score - a.priority.score);
    res.json({ success: true, data });
  });

  // Fraud review queue: risk details are internal and only visible to operational reviewers.
  router.get('/api/v5/review/queue', (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    if (!can(actor, ['COORDINATOR', 'AGENCY_HEAD', 'SUPERVISOR'])) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot review reports.');
    const rows = visible(actor).filter((c) => c.fraudReview && !['NORMAL', 'VERIFIED', 'APPROVED', 'REJECTED'].includes(c.fraudReview.status));
    res.json({ success: true, data: rows });
  });

  router.get('/api/v5/cases/:id/review-detail', (req, res) => {
    const found = staffCase(req, res, ['COORDINATOR', 'AGENCY_HEAD', 'SUPERVISOR']);
    if (!found) return;
    const c = found.c;
    const evidence = c.evidence.map((ref) => {
      const record = capture.get(ref.id);
      return record ? { id: record.id, kind: record.kind, stage: record.stage, receivedAt: record.receivedAt, claimedCaptureTime: record.clientTime, gps: record.gps ? { accuracyM: record.gps.accuracyM, receivedPoint: { lat: record.gps.lat, lon: record.gps.lon } } : null, checks: record.checks, warnings: record.warnings, sha256Public: record.sha256Public, ai: record.ai, imageUrl: `/api/v5/evidence/${record.id}/original`, privacyImageUrl: `/api/v5/evidence/${record.id}/image` } : { id: ref.id, kind: ref.kind, unavailable: true };
    });
    const duplicates = store.list().filter((other) => other.id !== c.id && other.state && V5_STATE_LABELS[other.state].open && distanceM(other, c) <= 25).map((other) => ({ id: other.id, publicCode: other.publicCode, state: other.state, distanceM: Math.round(distanceM(other, c)) }));
    const integrityEvents = store.eventsFor(c.id, c.chainId).filter((event) => event.type.startsWith('location_integrity.'));
    const integrityWorkflow: Record<string, unknown>[] = integrityEvents.flatMap((event) => {
      const payload = event.payload as Record<string, unknown>;
      return event.type === 'location_integrity.assessment_created' || event.type === 'location_integrity.recheck_completed'
        ? [{ kind: 'ASSESSMENT', at: event.server_received_at, ...(payload.assessment as Record<string, unknown>) }]
        : event.type === 'location_integrity.response_recorded'
          ? [{ kind: 'CITIZEN_RESPONSE', at: event.server_received_at, ...payload }]
          : event.type === 'location_integrity.reviewer_action'
            ? [{ kind: 'REVIEWER_ACTION', at: event.server_received_at, ...payload }]
            : [];
    });
    // Without a citizen check dialog no assessment event exists, yet the reviewer-action endpoint
    // checks against the assessment derived from the stored report. Show that same one, marked as
    // derived, so a reviewer can act on every case (shadow-only: actions never change state).
    if (!integrityWorkflow.some((item) => item.kind === 'ASSESSMENT')) {
      const derived = integrityAssessmentFor(c);
      integrityWorkflow.unshift({ kind: 'ASSESSMENT', at: String(derived.assessedAt ?? c.createdAt), ...derived, derived: true });
    }
    res.json({ success: true, data: { caseId: c.id, publicCode: c.publicCode, createdAt: c.createdAt, state: c.state, hazard: c.hazard, location: c.location, locationIntegrity: c.locationIntegrity ?? null, locationSamples: c.locationSamples ?? null, locationRiskAssessment: c.locationRiskAssessment ?? null, locationIntegrityP1: c.locationIntegrityP1 ?? null, browserDeviceIntelligence: c.browserDeviceIntelligence ?? null, evidence, screening: c.screening, duplicates, risk: c.fraudReview ?? null, assessments: c.riskAssessments ?? [], reviewHistory: c.fraudReview?.history ?? [], integrityWorkflow } });
  });

  const integrityAssessmentFor = (c: V5Case) => {
    const events = store.eventsFor(c.id, c.chainId).filter((event) => event.type === 'location_integrity.assessment_created' || event.type === 'location_integrity.recheck_completed');
    const latest = events.at(-1);
    if (latest) return (latest.payload as Record<string, unknown>).assessment as Record<string, unknown>;
    const integrity = c.locationIntegrity;
    const reasons = integrity?.reasonCodes ?? integrity?.signals ?? [];
    const capturedAt = integrity?.capturedAt ?? null;
    const age = integrity?.locationAgeMs ?? null;
    const freshness = age === null ? 'UNAVAILABLE' : age > 120_000 || age < -60_000 ? 'STALE' : 'FRESH';
    const quality = !Number.isFinite(integrity?.accuracyM) ? 'UNAVAILABLE' : Number(integrity?.accuracyM) > 50 ? 'POOR' : 'GOOD';
    const status = quality === 'POOR' || freshness === 'STALE' ? 'SUSPICIOUS' : 'SIGNAL_UNAVAILABLE';
    const risk = c.riskAssessments?.at(-1);
    return {
      schemaVersion: 'location-integrity/v2', assessmentId: `LI-${risk?.assessmentId ?? c.id}`, assessmentVersion: risk?.version ?? 1,
      previousAssessmentId: null, status, source: 'PWA_BROWSER', capturedAt, assessedAt: integrity?.evaluatedAt ?? risk?.at ?? c.createdAt,
      reasonCodes: [...new Set([...reasons, 'NATIVE_MOCK_SIGNAL_UNAVAILABLE'])],
      limitations: ['Browser evidence is an unverified client claim.', 'No native Android mock-provider signal was received.', 'This assessment does not prove physical location.'],
      quality, freshness
    };
  };
  const ownedCitizenCase = (req: Request, res: Response): { actor: V5Actor; c: V5Case; ref: string } | null => {
    const actor = actorOf(req);
    if (!actor) { sendFail(res, 401, 'UNAUTHENTICATED', 'Your session has expired. Sign in again.'); return null; }
    if (actor.kind !== 'DEVICE') { sendFail(res, 403, 'FORBIDDEN', 'This action requires the citizen session that created the report.'); return null; }
    const c = store.get(req.params.id);
    const ref = store.chain.actorRef(actor.kind, actor.accountId);
    if (!c || c.createdBy.ref !== ref) { sendFail(res, 404, 'NOT_FOUND', 'Case not found.'); return null; }
    // No hash of the bearer token goes into the append-only log: the challenge is bound to the
    // citizen's existing HMAC actor reference, which every event already carries as actor.ref.
    return { actor, c, ref };
  };

  router.post('/api/v5/cases/:id/location-integrity/challenge', writeLimit, locationIntegrityIdempotency, (req, res) => {
    const owned = ownedCitizenCase(req, res);
    if (!owned) return;
    const purpose = req.body?.purpose;
    if (purpose !== 'INITIAL' && purpose !== 'RECHECK') return sendFail(res, 400, 'VALIDATION', 'Challenge purpose is invalid.');
    const priorAssessment = integrityAssessmentFor(owned.c);
    const assessment = purpose === 'INITIAL' && !store.eventsFor(owned.c.id, owned.c.chainId).some((event) => event.type === 'location_integrity.assessment_created')
      ? { ...priorAssessment, assessmentId: `LI-${randomUUID()}`, assessmentVersion: 1, assessedAt: new Date().toISOString() }
      : priorAssessment;
    const existingCreated = store.eventsFor(owned.c.id, owned.c.chainId).some((event) => event.type === 'location_integrity.assessment_created');
    let currentCase = owned.c;
    if (purpose === 'INITIAL' && !existingCreated) {
      currentCase = store.record(currentCase, {}, 'location_integrity.assessment_created', { assessment }, owned.actor, new Date().toISOString());
    }
    const nonce = randomBytes(32).toString('base64url');
    const challengeId = randomUUID();
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    store.record(currentCase, {}, 'location_integrity.challenge_issued', {
      challengeId, nonceHash: createHash('sha256').update(nonce).digest('hex'),
      caseId: owned.c.id, assessmentId: assessment.assessmentId, assessmentVersion: assessment.assessmentVersion,
      purpose, issuedAt: new Date().toISOString(), expiresAt
    }, owned.actor, new Date().toISOString());
    res.json({ success: true, data: { assessment, challenge: { challengeId, nonce, expiresAt } } });
  });

  router.post('/api/v5/cases/:id/location-integrity/response', writeLimit, locationIntegrityIdempotency, (req, res) => {
    const owned = ownedCitizenCase(req, res);
    if (!owned) return;
    const body = req.body ?? {};
    const actions = ['REQUEST_RECHECK', 'PROVIDE_EXPLANATION', 'CONTINUE_WITH_REVIEW', 'REQUEST_ALTERNATIVE_VERIFICATION'];
    if (!actions.includes(body.action)) return sendFail(res, 400, 'VALIDATION', 'Verification action is invalid.');
    if (typeof body.challengeId !== 'string' || typeof body.nonce !== 'string' || typeof body.assessmentId !== 'string' || !Number.isInteger(body.assessmentVersion)) return sendFail(res, 400, 'VALIDATION', 'Challenge or assessment reference is missing.');
    if (body.action === 'PROVIDE_EXPLANATION' && (typeof body.explanation !== 'string' || body.explanation.trim().length < 5 || body.explanation.length > 1000)) return sendFail(res, 400, 'VALIDATION', 'Explanation must contain 5 to 1,000 characters.');
    // Written to the append-only log: the same neutral-wording rule as every other free text.
    if (body.action === 'PROVIDE_EXPLANATION' && bannedWordsIn(body.explanation).length > 0) return sendFail(res, 400, 'VALIDATION', 'Please use neutral words: describe what you see, without judging anyone.');
    if (body.action === 'REQUEST_RECHECK' && (typeof body.accuracyM !== 'number' || !Number.isFinite(body.accuracyM) || body.accuracyM < 0 || body.accuracyM > 1_000_000 || typeof body.capturedAt !== 'string' || !Number.isFinite(Date.parse(body.capturedAt)))) return sendFail(res, 400, 'VALIDATION', 'Recheck location metadata is invalid.');
    const events = store.eventsFor(owned.c.id, owned.c.chainId);
    const challengeEvent = events.find((event) => event.type === 'location_integrity.challenge_issued' && (event.payload as Record<string, unknown>).challengeId === body.challengeId);
    if (!challengeEvent) return sendFail(res, 409, 'CHALLENGE_INVALID', 'Verification challenge is invalid or already used.');
    const challenge = challengeEvent.payload as Record<string, unknown>;
    const nonceHash = createHash('sha256').update(body.nonce).digest();
    const expectedHash = Buffer.from(String(challenge.nonceHash ?? ''), 'hex');
    const latest = integrityAssessmentFor(owned.c);
    if (expectedHash.length !== nonceHash.length || !timingSafeEqual(expectedHash, nonceHash) || challengeEvent.actor.ref !== owned.ref || challenge.caseId !== owned.c.id || challenge.assessmentId !== body.assessmentId || challenge.assessmentVersion !== body.assessmentVersion || latest.assessmentId !== body.assessmentId || latest.assessmentVersion !== body.assessmentVersion) return sendFail(res, 409, 'CHALLENGE_BINDING_MISMATCH', 'Challenge is not bound to this session and current assessment.');
    if (typeof challenge.expiresAt !== 'string' || Date.parse(challenge.expiresAt) <= Date.now()) return sendFail(res, 410, 'CHALLENGE_EXPIRED', 'Verification challenge has expired. Request a new check.');
    if (events.some((event) => (event.type === 'location_integrity.response_recorded' || event.type === 'location_integrity.recheck_completed') && (event.payload as Record<string, unknown>).challengeId === body.challengeId)) return sendFail(res, 409, 'CHALLENGE_REPLAYED', 'This verification challenge has already been used.');
    const now = new Date().toISOString();
    const responseId = randomUUID();
    if (body.action === 'REQUEST_RECHECK') {
      const capturedMs = Date.parse(body.capturedAt);
      const receivedMs = Date.now();
      const age = receivedMs - capturedMs;
      const reasons = [
        'NATIVE_MOCK_SIGNAL_UNAVAILABLE',
        ...(body.accuracyM > 50 ? ['GPS_ACCURACY_LOW'] : []),
        ...(age > 120_000 || age < -60_000 ? ['LOCATION_TIME_SUSPICIOUS'] : [])
      ];
      const quality = body.accuracyM > 50 ? 'POOR' : 'GOOD';
      const freshness = age > 120_000 || age < -60_000 ? 'STALE' : 'FRESH';
      const assessment = {
        schemaVersion: 'location-integrity/v2', assessmentId: `LI-${randomUUID()}`, assessmentVersion: Number(latest.assessmentVersion) + 1,
        previousAssessmentId: latest.assessmentId, status: quality === 'POOR' || freshness === 'STALE' ? 'SUSPICIOUS' : 'SIGNAL_UNAVAILABLE',
        source: 'PWA_BROWSER', capturedAt: new Date(capturedMs).toISOString(), assessedAt: now,
        reasonCodes: reasons, limitations: ['Recheck accuracy and time are unverified client metadata.', 'Browser location has no Android mock-provider flag.', 'A fresh result does not prove physical location.'], quality, freshness
      };
      store.record(owned.c, {}, 'location_integrity.recheck_completed', { challengeId: body.challengeId, responseId, action: body.action, assessment }, owned.actor, now);
      res.json({ success: true, data: { recorded: true, responseId, assessment, technicalEvidenceChanged: false, riskChanged: false, nextStep: assessment.status === 'SUSPICIOUS' ? 'ALTERNATIVE_VERIFICATION' : 'CONTINUE' } });
      return;
    }
    const nextStep = body.action === 'PROVIDE_EXPLANATION' ? 'HUMAN_REVIEW' : body.action === 'REQUEST_ALTERNATIVE_VERIFICATION' ? 'ALTERNATIVE_VERIFICATION' : 'CONTINUE';
    store.record(owned.c, {}, 'location_integrity.response_recorded', {
      challengeId: body.challengeId, responseId, assessmentId: latest.assessmentId, assessmentVersion: latest.assessmentVersion,
      action: body.action, ...(body.action === 'PROVIDE_EXPLANATION' ? { explanation: body.explanation.trim() } : {}),
      technicalEvidenceChanged: false, riskChanged: false, nextStep
    }, owned.actor, now);
    res.json({ success: true, data: { recorded: true, responseId, assessmentId: latest.assessmentId, assessmentVersion: latest.assessmentVersion, action: body.action, technicalEvidenceChanged: false, riskChanged: false, nextStep, message: body.action === 'PROVIDE_EXPLANATION' ? 'Penjelasan dicatat terpisah sebagai konteks; sinyal teknis dan risiko tidak berubah.' : body.action === 'REQUEST_ALTERNATIVE_VERIFICATION' ? 'Permintaan verifikasi alternatif telah dicatat.' : 'Respons Anda telah dicatat untuk ditinjau.' } });
  });

  router.post('/api/v5/cases/:id/location-integrity/reviewer-action', writeLimit, (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a reviewer session first.');
    if (!can(actor, ['COORDINATOR', 'AGENCY_HEAD', 'SUPERVISOR'])) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot review reports.');
    const c = store.get(req.params.id);
    if (!c || !caseVisibleTo(c, actor)) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    const { assessmentId, assessmentVersion, action, note } = req.body ?? {};
    const allowed = ['REQUEST_MORE_EVIDENCE', 'ACCEPT_WITH_REVIEW', 'REQUIRE_ALTERNATIVE_VERIFICATION', 'ESCALATE', 'CLOSE', 'MARK_REVIEWED', 'REQUEST_CLARIFICATION', 'FLAG_POSSIBLE_FALSE_POSITIVE', 'ADD_NOTE'];
    if (!allowed.includes(action) || typeof assessmentId !== 'string' || !Number.isInteger(assessmentVersion) || (note !== undefined && (typeof note !== 'string' || note.length > 500))) return sendFail(res, 400, 'VALIDATION', 'Reviewer action is invalid.');
    // A clarification request or a possible false positive must say why; the reason is the record.
    if ((action === 'REQUEST_CLARIFICATION' || action === 'FLAG_POSSIBLE_FALSE_POSITIVE' || action === 'ADD_NOTE') && (typeof note !== 'string' || note.trim().length < 10)) return sendFail(res, 400, 'VALIDATION', 'This action needs a reason of at least 10 characters.');
    if (typeof note === 'string' && bannedWordsIn(note).length > 0) return sendFail(res, 400, 'VALIDATION', 'Please use neutral words: describe what you see, without judging anyone.');
    // The action binds to either the normalized P1 assessment of the submission or the citizen
    // check-workflow assessment. Neither assessment is modified: the action is a separate event.
    const p1 = c.locationIntegrityP1?.current;
    const targetsP1 = !!p1 && p1.assessmentId === assessmentId;
    const latest = integrityAssessmentFor(c);
    const stale = targetsP1 ? p1!.assessmentVersion !== assessmentVersion : latest.assessmentId !== assessmentId || latest.assessmentVersion !== assessmentVersion;
    if (stale) return sendFail(res, 409, 'VERSION_CONFLICT', 'The location assessment changed. Refresh this case before acting.');
    const now = new Date().toISOString();
    store.record(c, {}, 'location_integrity.reviewer_action', { assessmentId, assessmentVersion, assessmentKind: targetsP1 ? 'P1_SUBMISSION' : 'CHECK_WORKFLOW', action, note: typeof note === 'string' ? note.trim() : '', technicalEvidenceChanged: false, riskChanged: false, originalAssessmentPreserved: true }, actor, now);
    res.json({ success: true, data: { recorded: true, assessmentId, assessmentVersion, action, at: now, message: 'Tindakan dicatat pada riwayat pemeriksaan lokasi; keputusan risiko kasus tidak diubah.' } });
  });

  router.post('/api/v5/cases/:id/review', writeLimit, (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    if (!can(actor, ['COORDINATOR', 'AGENCY_HEAD', 'SUPERVISOR'])) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot review reports.');
    const c = store.get(req.params.id);
    if (!c || !caseVisibleTo(c, actor)) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    const { action, reasonCode, reason } = req.body ?? {};
    if (typeof reasonCode !== 'string' || !/^[A-Z_]{3,40}$/.test(reasonCode) || typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 500) return sendFail(res, 400, 'VALIDATION', 'A reason code and a reason of at least 10 characters are required.');
    // A REQUEST_EVIDENCE reason is shown to the citizen on the public tracking page.
    if (bannedWordsIn(reason).length > 0) return sendFail(res, 400, 'VALIDATION', 'Please use neutral words: describe what you see, without judging anyone.');
    if (action === 'OVERRIDE' && !['APPROVE', 'REJECT'].includes(String(req.body?.decision))) return sendFail(res, 400, 'VALIDATION', 'An override must explicitly approve or reject.');
    const current = c.fraudReview ?? { level: 'MEDIUM' as const, score: 0, signals: [], action: 'MANUAL_REVIEW', status: 'REVIEW' as const, explanation: [], history: [] };
    // OM carries several duties, including AGENCY_HEAD, but is not automatically the case supervisor.
    const supervisor = actor.v6Role === 'FE' || (!actor.v6Role && can(actor, ['AGENCY_HEAD', 'SUPERVISOR']));
    if (!reviewActionAllowed(current.status, action as ReviewAction, supervisor)) return sendFail(res, 409, 'INVALID_STATE', 'This review action is not allowed from the current review status.');
    const map: Record<string, typeof current.status> = { VERIFY: 'VERIFIED', REQUEST_EVIDENCE: 'AWAITING_EVIDENCE', SUSPICIOUS: 'SUSPICIOUS', RECOMMEND_REJECTION: 'REJECT_RECOMMENDED', ESCALATE: 'ESCALATED', APPROVE: 'APPROVED', REJECT: 'REJECTED', RETURN: 'REVIEW', OVERRIDE: req.body?.decision === 'REJECT' ? 'REJECTED' : 'APPROVED' };
    const nextStatus = map[String(action)];
    if (!nextStatus) return sendFail(res, 400, 'VALIDATION', 'Unknown review action.');
    if (['APPROVE', 'REJECT', 'RETURN', 'OVERRIDE'].includes(action) && !supervisor) return sendFail(res, 403, 'FORBIDDEN', 'Supervisor decision required.');
    const now = new Date().toISOString();
    const latestAssessment = c.riskAssessments?.at(-1);
    const assessmentVersion = latestAssessment?.version ?? null;
    const assessmentId = latestAssessment?.assessmentId ?? null;
    const history = [...current.history, { at: now, actor: actor.accountId, action: String(action), reasonCode, reason: reason.trim(), previousStatus: current.status, newStatus: nextStatus, assessmentVersion, assessmentId }];
    const nextReview = { ...current, status: nextStatus, requestedEvidenceReason: action === 'REQUEST_EVIDENCE' ? reason.trim() : action === 'RETURN' ? null : current.requestedEvidenceReason, history };
    const reviewAudit = { action, reason_code: reasonCode, reason: reason.trim(), assessment_id: assessmentId, assessment_version: assessmentVersion, previous_status: current.status, new_status: nextStatus, previous_case_state: c.state, new_case_state: action === 'APPROVE' || action === 'OVERRIDE' && req.body?.decision === 'APPROVE' ? 'ACCEPTED' : action === 'REJECT' || action === 'OVERRIDE' && req.body?.decision === 'REJECT' ? 'CLOSED' : c.state };
    if (action === 'APPROVE' || action === 'OVERRIDE' && req.body?.decision === 'APPROVE') {
      const outcome = store.apply(c, { action: 'FRAUD_REVIEW_APPROVE', reason: reason.trim(), damageClass: c.damageClass ?? c.screening?.label ?? 'POTHOLE', fraudReview: nextReview, reviewAudit }, actor, now, c.version);
      if ('ok' in outcome) return sendFail(res, httpStatus(outcome.code), outcome.code, outcome.message, outcome.rule);
      return res.json({ success: true, data: { id: outcome.case.id, publicCode: outcome.case.publicCode, fraudReview: outcome.case.fraudReview } });
    } else if (action === 'REJECT' || action === 'OVERRIDE' && req.body?.decision === 'REJECT') {
      const outcome = store.apply(c, { action: 'FRAUD_REVIEW_REJECT', reason: reason.trim(), fraudReview: nextReview, reviewAudit }, actor, now, c.version);
      if ('ok' in outcome) return sendFail(res, httpStatus(outcome.code), outcome.code, outcome.message, outcome.rule);
      return res.json({ success: true, data: { id: outcome.case.id, publicCode: outcome.case.publicCode, fraudReview: outcome.case.fraudReview } });
    }
    const updated = store.record(c, { fraudReview: nextReview, underTechnicalReview: nextStatus !== 'VERIFIED' }, 'case.fraud_review', { review_audit: reviewAudit }, actor, now);
    res.json({ success: true, data: { id: updated.id, publicCode: updated.publicCode, fraudReview: nextReview } });
  });

  router.post('/api/v5/public/track/:code/additional-evidence', writeLimit, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor || actor.kind !== 'DEVICE') return sendFail(res, 401, 'UNAUTHENTICATED', 'Start a citizen session first.');
    const c = store.byPublicCode(req.params.code);
    if (!c || c.createdBy.ref !== store.chain.actorRef(actor.kind, actor.accountId)) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    if (c.fraudReview?.status !== 'AWAITING_EVIDENCE') return sendFail(res, 409, 'INVALID_STATE', 'This report is not waiting for additional evidence.');
    const ids = req.body?.evidenceIds;
    const claimed = capture.claim(ids, actor.accountId, c.id);
    if (isCaptureFailure(claimed)) return sendFail(res, httpStatus(claimed.code), claimed.code, claimed.message);
    if (!claimed.refs.length) return sendFail(res, 400, 'VALIDATION', 'Add at least one new photo.');
    const now = new Date().toISOString();
    const updatedEvidence = [...c.evidence, ...claimed.refs];
    const previous = c.fraudReview;
    const allRecords = [...c.evidence.map((e) => capture.get(e.id)).filter((e): e is NonNullable<typeof e> => !!e), ...claimed.records];
    const detection = allRecords.flatMap((e) => e.ai.detections).sort((a, b) => b.confidence - a.confidence)[0] ?? null;
    const duplicates = store.list().filter((other) => other.id !== c.id && other.state && V5_STATE_LABELS[other.state].open && distanceM(other, c) <= 25).length;
    const latestEvidence = claimed.records.at(-1);
    const latestAccuracyM = latestEvidence?.gps?.accuracyM ?? c.locationIntegrity?.accuracyM ?? c.location.accuracyM;
    const latestCapturedAt = latestEvidence?.clientTime ?? c.locationIntegrity?.capturedAt ?? null;
    const riskInput = { latitude: c.location.latE6 / 1e6, longitude: c.location.lonE6 / 1e6, accuracyM: latestAccuracyM, locationTimestamp: latestCapturedAt, receivedAt: Date.now(), hasRealDamageDetection: allRecords.some((e) => e.ai.status === 'REAL') && detection !== null, bestDetectionConfidence: detection?.confidence ?? null, duplicateCaseCount: duplicates, duplicateEvidence: claimed.records.some((e) => e.checks.duplicate?.startsWith('MATCH_')) };
    const qualityRisk = assessCitizenRisk(riskInput);
    const oldConfirmation = c.locationIntegrity?.confirmation ?? { confirmed: true, at: c.createdAt };
    const locationIntegrity = normalizePwaLocationIntegrity({ source: c.locationIntegrity?.source ?? 'device_gps', capturedAt: latestCapturedAt, receivedAt: now, accuracyM: latestAccuracyM, confirmation: oldConfirmation, riskSignals: qualityRisk.signals });
    const risk = assessCitizenRisk({ ...riskInput, locationIntegrityStatus: locationIntegrity.status });
    const assessment = { assessmentId: `ASSESS-${randomUUID()}`, at: now, score: risk.score, level: risk.level, signals: risk.signals, explanation: risk.signals.map((s) => s.replaceAll('_', ' ').toLowerCase()), evidenceIds: updatedEvidence.map((e) => e.id), version: (c.riskAssessments?.length ?? 0) + 1, policyId: risk.policyId, policyVersion: risk.policyVersion, policyStatus: risk.policyStatus, scoreBreakdown: risk.scoreBreakdown, routingDecision: risk.action, reason: 'Reassessment after citizen supplied additional evidence', locationIntegrity };
    // New evidence always returns to a human reviewer, even when the updated risk is low.
    const nextStatus = 'REVIEW' as const;
    const nextReview = { ...previous, level: risk.level, score: risk.score, signals: risk.signals, action: risk.action, explanation: assessment.explanation, status: nextStatus, requestedEvidenceReason: null, history: [...previous.history, { at: now, actor: actor.accountId, action: 'EVIDENCE_SUBMITTED_AND_REASSESSED', reasonCode: 'ADDITIONAL_EVIDENCE', reason: 'New evidence validated and risk reassessed.', previousStatus: previous.status, newStatus: nextStatus, assessmentVersion: assessment.version, assessmentId: assessment.assessmentId }] };
    const updated = store.record(c, { evidence: updatedEvidence, locationIntegrity, fraudReview: nextReview, riskAssessments: [...(c.riskAssessments ?? []), assessment], underTechnicalReview: true }, 'case.risk_reassessed', { assessment, location_integrity: locationIntegrity, evidence_ids: claimed.refs.map((e) => e.id), previous_review_status: previous.status, new_review_status: nextStatus }, actor, now, claimed.refs.map((e) => e.sha256));
    res.json({ success: true, data: { publicCode: updated.publicCode, status: updated.state, reviewStatus: nextReview.status, evidenceCount: updated.evidence.length } });
  }));

  router.get('/api/v5/me/cases', (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Start a session first.');
    const ref = store.chain.actorRef(actor.kind, actor.personId ?? actor.accountId);
    res.json({ success: true, data: store.list().filter((c) => c.createdBy.ref === ref).map((c) => publicCaseView(c, caseNow(c))) });
  });

  router.get('/api/v5/cases/:id', (req, res) => {
    const found = staffCase(req, res, FULL_READ_ROLES);
    if (!found) return;
    const now = caseNow(found.c);
    res.json({ success: true, data: { ...caseForActor(found.actor, found.c), stateLabel: found.c.state ? V5_STATE_LABELS[found.c.state].en : null, ladder: ladderStatus(found.c, now), priority: priorityOf(found.c, now), now } });
  });

  // ---- Measure: PINN and cost ---------------------------------------------------------------
  router.post('/api/v5/cases/:id/pinn', writeLimit, asyncRoute(async (req, res) => {
    const found = staffCase(req, res, PINN_ROLES);
    if (!found) return;
    const { c, actor } = found;
    const esalYear = Number(req.body?.esalYear);
    if (!Number.isFinite(esalYear) || esalYear <= 0) return sendFail(res, 400, 'VALIDATION', 'Type the traffic load in ESAL per year.');
    const status = c.routing?.roadStatus;
    const roadClass = status === 'NASIONAL' || status === 'TOL' || status === 'PROVINSI' || status === 'KOTA' ? status : 'KABUPATEN';
    const reply = await callInference('POST', '/v1/diagnose', { segment_id: c.id, road_class: roadClass, esal_year: esalYear, n: 2000, observations: { alligator: c.damageClass === 'ALLIGATOR' } }, 60_000);
    const now = new Date().toISOString();
    const baseOptions = REPAIR_OPTIONS[c.damageClass ?? ''] ?? ['HOT_MIX_FULL_DEPTH_PATCH', 'COLD_MIX_TEMPORARY'];
    let run: V5PinnRun;
    if ('unavailable' in reply || !reply.ok) {
      // FI-6.1: the plan can still go ahead, and says the range was not computed.
      run = { id: `PINN-${randomUUID().slice(0, 8)}`, status: 'PINN_UNAVAILABLE', reason: 'The physics service is not reachable.', repairOptions: baseOptions, ranAt: now, esalYear, roadClass };
    } else {
      const b = reply.body as { verdict: string; title: string; confidence: string; samples: number; remaining_life_years: { p10: number; p50: number; p90: number }; solver: { dry: { device: string; openvino: string } } };
      const toMonths = (y: number) => Math.round(y * 12 * 10) / 10;
      const options = b.verdict === 'RED' ? [...new Set([...baseOptions, 'OVERLAY'])] : baseOptions;
      run = { id: `PINN-${randomUUID().slice(0, 8)}`, status: 'COMPUTED', esalYear, roadClass, lifeMonths: { p10: toMonths(b.remaining_life_years.p10), p50: toMonths(b.remaining_life_years.p50), p90: toMonths(b.remaining_life_years.p90) }, verdict: b.verdict, title: b.title, confidence: b.confidence, samples: b.samples, solver: `pi-surrogate-v1, OpenVINO ${b.solver.dry.openvino.split('-')[0]}`, device: b.solver.dry.device, hostLabel: 'HOST_NON_INTEL', repairOptions: options, ranAt: now };
    }
    const payload = { pinn_run_id: run.id, status: run.status, esal_year: Math.round(esalYear), road_class: roadClass, life_days_p10: run.lifeMonths ? Math.round(run.lifeMonths.p10 * 30.44) : null, life_days_p50: run.lifeMonths ? Math.round(run.lifeMonths.p50 * 30.44) : null, life_days_p90: run.lifeMonths ? Math.round(run.lifeMonths.p90 * 30.44) : null };
    const next = store.record(c, { pinnRun: run }, 'pinn.run', payload, actor, now);
    res.json({ success: true, data: { run, case: next } });
  }));

  router.post('/api/v5/cases/:id/cost', writeLimit, (req, res) => {
    const found = staffCase(req, res, COST_ROLES);
    if (!found) return;
    const { c, actor } = found;
    const i = c.inspection;
    const mix: Mix = req.body?.mix === 'COLD_MIX' ? 'COLD_MIX' : 'AC_WC';
    const reported = req.body?.reportedSpendIdr === undefined || req.body?.reportedSpendIdr === null || req.body?.reportedSpendIdr === '' ? (c.declared?.reportedSpendIdr ?? null) : Number(req.body.reportedSpendIdr);
    if (reported !== null && (!Number.isFinite(reported) || reported <= 0)) return sendFail(res, 400, 'VALIDATION', 'Reported spend must be a number in rupiah.');
    const isJakarta = c.publicCode.startsWith('JKT');
    let request: CostRequest;
    if (c.mode === 'TRACE' && c.trace) {
      request = { caseId: c.id, mode: 'TRACE', mix, lengthM: c.trace.lengthM, widthM: i?.widthMm ? i.widthMm / 1000 : 3.5, depthCm: i?.depthMmTyped ? i.depthMmTyped / 10 : null, sizeStatus: 'MEASURED', sizeSource: `GPS trace, quality ${c.trace.quality}`, regionName: c.routing?.authorityName ?? 'this area', regionIsJakarta: isJakarta, reportedSpendIdr: reported };
    } else {
      if (!i?.lengthMm || !i?.widthMm) return sendFail(res, 400, 'VALIDATION', 'Record the inspection size first.');
      request = {
        caseId: c.id,
        mode: 'SINGLE',
        mix,
        lengthM: i.lengthMm / 1000,
        widthM: i.widthMm / 1000,
        depthCm: i.depthMmTyped ? i.depthMmTyped / 10 : null,
        // A typed size is the inspector's input; it was labelled AI_ESTIMATE although no AI produced it.
        sizeStatus: i.areaStatus === 'MEASURED' ? 'MEASURED' : 'INPUT',
        sizeSource: i.areaStatus === 'MEASURED' ? 'Marker card in the photo; typed by the inspector' : 'Typed by the inspector; no marker card found',
        regionName: c.routing?.authorityName ?? 'this area',
        regionIsJakarta: isJakarta,
        reportedSpendIdr: reported,
        reportedSource: 'Declared by the repair crew'
      };
    }
    const output = fairCost(request);
    const now = new Date().toISOString();
    const costId = `COST-${randomUUID().slice(0, 8)}`;
    const stored = { ...output, id: costId, ranAt: now };
    const flags = [...c.flags];
    if (output.comparison?.result === 'NEEDS_CLARIFICATION' && !flags.some((f) => f.code === 'NEEDS_CLARIFICATION_COST' && f.state === 'OPEN')) {
      flags.push(makeFlag('NEEDS_CLARIFICATION_COST', 'W-02', String(Math.abs(output.comparison.diffPct)), '', 'SYSTEM', now));
    }
    const payload = { cost_estimate_id: costId, engine_version: output.engineVersion, price_table_version: output.priceTableVersion, route: output.route, fair_low_idr: output.fairCostIdr?.low ?? null, fair_mid_idr: output.fairCostIdr?.mid ?? null, fair_high_idr: output.fairCostIdr?.high ?? null, reported_spend_idr: reported === null ? null : Math.round(reported), diff_bp: output.comparison ? Math.round(output.comparison.diffPct * 100) : null, result: output.comparison?.result ?? null, inputs_sha256: sha256Hex(canonicalize(output.inputs)) };
    const next = store.record(c, { costRun: stored, flags }, 'cost.estimated', payload, actor, now);
    res.json({ success: true, data: { cost: stored, case: next } });
  });

  // The OM confirms who owns a road the routing was unsure about, citing the decree (v6 §1).
  router.post('/api/v5/cases/:id/confirm-ownership', writeLimit, (req, res) => {
    const found = staffCase(req, res, ['COORDINATOR']);
    if (!found) return;
    const { c, actor } = found;
    const decree = req.body?.decreeRef;
    if (!hasDecree(decree)) return sendFail(res, 400, 'VALIDATION', 'SK citation required: give the decree number and date.');
    const decreeRef = `${decree.number} (${decree.date})`;
    const now = new Date().toISOString();
    const next = store.record(c, { ownershipConfirmed: { at: now, decreeRef } }, 'routing.ownership_confirmed', { decree_ref: decreeRef }, actor, now);
    res.json({ success: true, data: { case: next } });
  });

  // ---- Transitions --------------------------------------------------------------------------
  router.post('/api/v5/cases/:id/transitions', writeLimit, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    const c = store.get(req.params.id);
    if (!c) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    // Another agency's case (or, for a guest badge, any other case) looks the same as no case at
    // all; only the agency a transfer is waiting on can see it to confirm (caseVisibleTo).
    if (actor.kind !== 'DEVICE' && !caseVisibleTo(c, actor)) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    const { action, expectedVersion, evidenceIds, executorName, ...rest } = (req.body ?? {}) as Record<string, unknown>;
    if (!V5_ACTIONS.includes(action as V5Action)) return sendFail(res, 400, 'VALIDATION', 'Unknown action.');
    if (action === 'FRAUD_REVIEW_APPROVE' || action === 'FRAUD_REVIEW_REJECT') return sendFail(res, 403, 'FORBIDDEN', 'Final fraud decisions must use the authorized review workflow.');
    if (PIN_ACTIONS.includes(action as string) && !checkReauth({ workspaces, sendFail }, req, res, actor)) return;
    const cmd: V5Command = { ...rest, action: action as V5Action };

    // Fields only the server may set are dropped from the request, then computed here.
    delete cmd.evidence;
    delete cmd.markerDetected;
    delete cmd.rulerCheck;
    delete cmd.soleFieldEngineer;

    let evidenceRefs: EvidenceRef[] = [];
    if (evidenceIds !== undefined) {
      const claimed = capture.claim(evidenceIds, actor.accountId, c.id);
      if (isCaptureFailure(claimed)) return sendFail(res, httpStatus(claimed.code), claimed.code, claimed.message);
      evidenceRefs = claimed.refs;
      cmd.evidence = evidenceRefs;
    }

    // Accounts picked in the UI become people on the server, so SoD compares persons.
    const colleague = (accountId: unknown, role: string) => {
      const m = workspaces.member(String(accountId ?? ''));
      return m && m.agencyId === actor.agencyId && m.status === 'ACTIVE' && m.role === role ? m : null;
    };
    if (action === 'TRANSFER_AUTHORITY') {
      const target = workspaces.agency(String((rest.target as { agencyId?: string } | undefined)?.agencyId ?? ''));
      if (!target || target.id === actor.agencyId) return sendFail(res, 400, 'VALIDATION', 'Choose another connected agency.');
      cmd.target = { agencyId: target.id, authorityId: target.authorityIds[0], authorityName: target.name, level: target.kind };
    }
    if (action === 'ASSIGN_INSPECTION') {
      const a = colleague(cmd.inspectorAccountId, 'FE');
      if (!a) return sendFail(res, 400, 'VALIDATION', 'Choose a Field Engineer.');
      cmd.inspectorPersonId = a.personId;
    }
    // A guest code is made with the work order, and only kept if the state machine accepts it.
    let guest: { memberId: string; code: string } | null = null;
    if (action === 'ISSUE_WORK_ORDER') {
      const sup = colleague(cmd.supervisorAccountId, 'FE');
      const name = String(executorName ?? '').trim();
      if (!sup) return sendFail(res, 400, 'VALIDATION', 'Choose a Field Engineer to check the repair.');
      if (name.length < 2) return sendFail(res, 400, 'VALIDATION', 'Write who does the repair.');
      if (!actor.agencyId) return sendFail(res, 403, 'FORBIDDEN', 'Staff only.');
      const added = workspaces.addMember({ agencyId: actor.agencyId, name, title: cmd.type === 'CONTRACT' ? 'Kontraktor' : 'Regu swakelola', role: 'CONTRACTOR', caseId: c.id }, new Date().toISOString());
      guest = { memberId: added.member.id, code: added.code };
      const crew = workspaces.actorFor(added.member, new Date().toISOString());
      const feCount = new Set(workspaces.members(actor.agencyId).filter((m) => m.role === 'FE' && m.status === 'ACTIVE').map((m) => m.personId)).size;
      Object.assign(cmd, { crewAccountId: added.member.id, crewPersonId: added.member.personId, crewOrgId: crew.orgId, supervisorPersonId: sup.personId, supervisorOrgId: sup.agencyId, soleFieldEngineer: feCount === 1, category: c.plan?.category });
    }
    if (action === 'SUBMIT_INSPECTION') {
      const markers = evidenceRefs.filter((e) => e.kind === 'MARKER_NADIR').map((e) => capture.get(e.id)?.marker);
      cmd.markerDetected = markers.some((m) => m?.found === true);
      // No ruler-reading model exists yet, so the honest status is "check by eye" (FI-3.2).
      cmd.rulerCheck = 'AI_UNREADABLE';
    }
    // The crew saves stage photos one by one; these commands then use the saved checklist.
    if (rest.useSavedStages === true) {
      delete cmd.useSavedStages;
      cmd.evidence = c.evidence.filter((e) => e.kind === 'WORK_STAGE');
    }
    delete cmd.declared;
    if (action === 'PROPOSE_PLAN' || action === 'PROMOTE_TO_PERMANENT') {
      // Quantities always come from recorded measurements (FI-7.1).
      const run = c.costRun;
      if (run) {
        const areaCm2 = Math.round(run.quantity.areaCutM2.mid * 10000);
        const thicknessMm = Math.round(run.quantity.depthRepairCm * 10);
        Object.assign(cmd, { areaCm2, thicknessMm, volumeCm3: (areaCm2 * thicknessMm) / 10, costEstimateId: run.id });
      } else {
        // Only a cost run recorded on this case counts as an estimate; a client-sent id does not.
        cmd.costEstimateId = null;
      }
      cmd.pinnRunId = c.pinnRun?.status === 'COMPUTED' ? c.pinnRun.id : null;
    }

    const now = new Date().toISOString();
    const outcome = store.apply(c, cmd, actor, now, Number(expectedVersion), { mergeTargetOk: (id) => { const t = store.get(id); return !!t && !!t.state && V5_STATE_LABELS[t.state].open && (t.routing?.segmentId === c.routing?.segmentId || distanceM(t, c) <= 25); } });
    if ('ok' in outcome) {
      if (guest) workspaces.revoke(guest.memberId, now);
      return respondOutcome(res, outcome);
    }

    let next = outcome.case;
    const flags: V5Flag[] = [];
    if (guest) store.recordEntity('access.guest_code_issued', { type: 'case', id: c.id }, { member_id: guest.memberId, expires: 'on_verification' }, actor, now);
    if (action === 'VERIFY_WORK') workspaces.revokeGuests(c.id, now);
    if (action === 'TRANSFER_AUTHORITY' || action === 'CONFIRM_TRANSFER') {
      // The card the citizen sees follows the case.
      const owner = workspaces.agency(next.agencyId ?? '');
      if (owner && next.handledBy && next.handledBy.name !== owner.name) {
        next = store.record(next, { handledBy: { ...next.handledBy, connected: true, name: owner.name, fieldOffice: null, address: registry.officeContact(owner.id).address, phone: registry.officeContact(owner.id).phone, reason: `Dialihkan dengan dasar ${next.routing?.basis ?? 'SK penetapan jalan'}.` } }, 'routing.card_updated', { agency_id: owner.id }, SYSTEM_ACTOR, now);
      }
    }
    if (action === 'SUBMIT_WORK_EVIDENCE') {
      const declared = readDeclared(rest.declared);
      for (const e of next.evidence) {
        const t = Number(e.values?.temperatureC);
        if (e.stage === 'MIX_TEMP_MAT' && Number.isFinite(t) && t < SPEND_LOWER_LIMIT_C) flags.push(makeFlag('LOW_MIX_TEMPERATURE', 'W-06', String(t), '', 'SYSTEM', now));
      }
      if (declared.tonnageKg && next.plan) {
        // RC-3.1: ASSUMED density 2.3 t/m³ unless a JMF is given; more than 15% is a question, not a rejection.
        const expectedKg = (next.plan.volumeCm3 / 1e6) * 2300;
        const diff = Math.abs(declared.tonnageKg - expectedKg) / expectedKg;
        if (diff > 0.15) flags.push(makeFlag('QUANTITY_DIFFERENCE', 'W-07', String(Math.round(diff * 100)), 'Density 2.3 t/m³ ASSUMED', 'SYSTEM', now));
      }
      next = store.record(next, { declared, flags: [...next.flags, ...flags] }, 'work.declared', { area_cm2: declared.areaCm2, thickness_mm: declared.thicknessMm, tonnage_kg: declared.tonnageKg, reported_spend_idr: declared.reportedSpendIdr, flags: flags.map((f) => f.code) }, actor, now);
    }
    if (action === 'RECORD_FOLLOW_UP') next = afterFollowUp(next, rest, now);
    const badge = guest ? { code: guest.code, url: loginBadgeUrl(req, guest.code) } : null;
    res.json({ success: true, data: { case: caseForActor(actor, next), event: { seq: outcome.event.seq, event_hash: outcome.event.event_hash, type: outcome.event.type }, ...(badge ? { guestBadge: { ...badge, qr: await qrFor(badge.url) } } : {}) } });
  }));

  /** SOD-10 and failures found on follow-up reopen the case through the same state machine. */
  const afterFollowUp = (c: V5Case, cmd: Record<string, unknown>, now: string): V5Case => {
    const answers = c.citizenConfirmations.map((a) => ({ result: a.result, deviceRef: a.deviceRef, withPhoto: a.withPhoto }));
    const inspectorFound = cmd.result === 'DEFECT';
    const citizens = cmd.result === 'DAMAGED' && citizenDisputeTriggersInspection(answers) && answers.some((a) => a.withPhoto);
    if (!inspectorFound && !citizens) return c;
    const reopened = store.apply(c, { action: 'REOPEN', reason: inspectorFound ? 'An inspector recorded a defect on follow-up.' : 'Two devices reported damage again, one with a photo.' }, SYSTEM_ACTOR, now, c.version);
    if ('ok' in reopened) return c;
    let next = reopened.case;
    if (next.warrantyFlag && !next.flags.some((f) => f.code === 'EARLY_FAILURE_IN_MAINTENANCE')) {
      next = store.record(next, { flags: [...next.flags, makeFlag('EARLY_FAILURE_IN_MAINTENANCE', 'W-03', '', '', 'SYSTEM', now)] }, 'flag.created', { code: 'EARLY_FAILURE_IN_MAINTENANCE', wording_id: 'W-03' }, SYSTEM_ACTOR, now);
    }
    return next;
  };

  // Stage photo saved as it is taken, so the crew's checklist survives a closed browser.
  router.post('/api/v5/cases/:id/stage-evidence', writeLimit, (req, res) => {
    const found = staffCase(req, res, ['REPAIR_CREW', 'SUPERVISOR']);
    if (!found) return;
    const { c, actor } = found;
    const assigned = can(actor, ['REPAIR_CREW']) ? c.workOrder?.crewAccountId : c.workOrder?.supervisorAccountId;
    if (assigned !== actor.accountId) return sendFail(res, 403, 'FORBIDDEN', 'This work order is assigned to someone else.');
    const claimed = capture.claim([req.body?.evidenceId], actor.accountId, c.id);
    if (isCaptureFailure(claimed)) return sendFail(res, httpStatus(claimed.code), claimed.code, claimed.message);
    const [ref] = claimed.refs;
    const values = sanitizeValues(req.body?.values);
    const updated = { ...ref, values };
    const evidence = [...c.evidence.filter((e) => !(e.kind === 'WORK_STAGE' && e.stage === ref.stage)), updated];
    const next = store.record(c, { evidence }, 'work.stage_evidence', { stage: ref.stage, values: integerValues(values) }, actor, new Date().toISOString(), [ref.sha256]);
    res.json({ success: true, data: { case: caseForActor(actor, next) } });
  });

  // First sustained heavy rain has no sourced threshold (TODO_VERIFY), so a person records it.
  router.post('/api/v5/cases/:id/heavy-rain', writeLimit, (req, res) => {
    const found = staffCase(req, res, ['COORDINATOR']);
    if (!found) return;
    const { c, actor } = found;
    if (!c.followUps.some((f) => f.milestone === 'HEAVY_RAIN')) return sendFail(res, 409, 'INVALID_TRANSITION', 'This case has no heavy-rain follow-up.');
    const now = caseNow(c);
    const next = store.record(c, { followUps: c.followUps.map((f) => (f.milestone === 'HEAVY_RAIN' && !f.dueAt ? { ...f, dueAt: now } : f)) }, 'follow_up.scheduled', { milestone: 'HEAVY_RAIN', source: 'INPUT' }, actor, new Date().toISOString());
    res.json({ success: true, data: { case: next } });
  });

  // ---- Flags --------------------------------------------------------------------------------
  router.post('/api/v5/cases/:id/flags', writeLimit, (req, res) => {
    const found = staffCase(req, res, FLAG_ROLES);
    if (!found) return;
    const { c, actor } = found;
    const wordingId = String(req.body?.wordingId ?? '');
    if (!(wordingId in wordingLibrary.wordings)) return sendFail(res, 400, 'VALIDATION', 'Choose wording from the neutral library.');
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 400) : '';
    const banned = bannedWordsIn(note);
    if (banned.length > 0) return sendFail(res, 400, 'VALIDATION', `Please use neutral wording. Avoid: ${banned.join(', ')}. Try "needs clarification".`);
    // The code is logged and the value goes into the flag text printed in the audit report.
    const code = String(req.body?.code ?? 'AUDITOR_NOTE');
    if (!/^[A-Z_]{3,40}$/.test(code)) return sendFail(res, 400, 'VALIDATION', 'Flag code must be 3-40 capital letters or underscores.');
    const value = String(req.body?.value ?? '').slice(0, 120);
    if (bannedWordsIn(value).length > 0) return sendFail(res, 400, 'VALIDATION', 'Please use neutral words: describe what you see, without judging anyone.');
    const now = new Date().toISOString();
    const flag = makeFlag(code, wordingId, value, note, actor.role, now);
    const next = store.record(c, { flags: [...c.flags, flag] }, 'flag.created', { code: flag.code, wording_id: wordingId, target_type: 'case', note }, actor, now);
    res.json({ success: true, data: { case: next, flag } });
  });

  // ---- Event log and verification -----------------------------------------------------------
  router.get('/api/v5/cases/:id/events', (req, res) => {
    const found = staffCase(req, res, FULL_READ_ROLES);
    if (!found) return;
    const events = store.eventsFor(found.c.id, found.c.chainId);
    res.json({ success: true, data: { events: found.actor.onlyCaseId ? events.filter((e) => !REVIEW_ONLY_EVENT.test(e.type)) : events, verify: store.verify(found.c.chainId) } });
  });

  router.get('/api/v5/public/track/:code', publicReadLimit, (req, res) => {
    const c = store.byPublicCode(req.params.code);
    if (!c) return sendFail(res, 404, 'NOT_FOUND', 'No report has this code.');
    res.json({ success: true, data: publicCaseView(c, caseNow(c), store.eventsFor(c.id, c.chainId)) });
  });

  // Citizen confirmation works from the public page: a device key, no login (02 C-8).
  router.post('/api/v5/public/track/:code/confirm', writeLimit, (req, res) => {
    const actor = actorOf(req);
    if (!actor || actor.kind !== 'DEVICE') return sendFail(res, 401, 'UNAUTHENTICATED', 'Open the citizen view first.');
    const c = store.byPublicCode(req.params.code);
    if (!c) return sendFail(res, 404, 'NOT_FOUND', 'No report has this code.');
    const open = c.followUps.find((f) => !f.result && !c.citizenConfirmations.some((a) => a.milestone === f.milestone && a.deviceRef === actor.accountId));
    if (!open) return sendFail(res, 409, 'INVALID_TRANSITION', 'You already answered every follow-up for now.');
    const claimed = capture.claim(req.body?.evidenceIds ?? [], actor.accountId, c.id);
    if (isCaptureFailure(claimed)) return sendFail(res, httpStatus(claimed.code), claimed.code, claimed.message);
    const result = req.body?.result === 'DAMAGED' ? 'DAMAGED' : 'OK';
    const now = new Date().toISOString();
    const outcome = store.apply(c, { action: 'RECORD_FOLLOW_UP', milestone: open.milestone, result, evidence: claimed.refs }, actor, now, c.version);
    if ('ok' in outcome) return respondOutcome(res, outcome);
    const next = afterFollowUp(outcome.case, { result }, now);
    res.json({ success: true, data: publicCaseView(next, caseNow(next), store.eventsFor(next.id, next.chainId)) });
  });

  // C-9: only logged facts, neutral wording, never sent automatically.
  router.get('/api/v5/public/track/:code/complaint-draft', publicReadLimit, (req, res) => {
    const c = store.byPublicCode(req.params.code);
    if (!c) return sendFail(res, 404, 'NOT_FOUND', 'No report has this code.');
    const ladder = ladderStatus(c, caseNow(c));
    // An agency that is not connected cannot answer here, so the draft is ready from the start (v6 §1).
    if (ladder.level !== 'COMPLAINT' && c.agencyId) return sendFail(res, 409, 'INVALID_TRANSITION', 'A complaint draft opens after 30 days without handling.');
    const text = [
      'DRAF PENGADUAN (dibuat dari catatan peristiwa; periksa sebelum dikirim; tidak dikirim otomatis)',
      `Kode laporan: ${c.publicCode}`,
      `Lokasi: ${(c.location.latE6 / 1e6).toFixed(5)}, ${(c.location.lonE6 / 1e6).toFixed(5)}${c.routing?.segmentName ? ` (${c.routing.segmentName})` : ''}`,
      `Instansi penerima: ${c.routing?.officeName ?? '-'}`,
      `Status saat ini: ${c.state ? V5_STATE_LABELS[c.state].id : '-'}`,
      `Menunggu: ${ladder.daysWaiting} hari sejak laporan diterima`,
      '',
      'Mohon klarifikasi dan tindak lanjut atas laporan ini. Dokumen ini berisi fakta tercatat dan bukan tuduhan terhadap pihak mana pun.',
      'Kanal yang dapat digunakan: SP4N-LAPOR! atau Ombudsman RI.'
    ].filter(Boolean).join('\n');
    res.type('text/plain; charset=utf-8').setHeader('Content-Disposition', `attachment; filename="draf-pengaduan-${c.publicCode}.txt"`);
    res.send(text);
  });

  router.get('/api/v5/public/chain/:chainId/verify', publicHeavyLimit, (req, res) => {
    const chainId = req.params.chainId as ChainId;
    if (chainId !== 'prod') return sendFail(res, 404, 'NOT_FOUND', 'Unknown chain.');
    res.json({ success: true, data: store.verify(chainId) });
  });

  // ---- Documents ----------------------------------------------------------------------------
  router.post('/api/v5/documents/audit-report', writeLimit, asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Choose a role first.');
    if (!can(actor, DOCUMENT_ROLES)) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot issue this report.');
    const c = store.get(String(req.body?.caseId ?? ''));
    if (!c || !caseVisibleTo(c, actor)) return sendFail(res, 404, 'NOT_FOUND', 'Case not found.');
    if (!checkReauth({ workspaces, sendFail }, req, res, actor)) return;
    try {
      const doc = await issueReport(c, actor, originOf(req));
      res.json({ success: true, data: publicDoc(doc) });
    } catch (e) {
      sendFail(res, 503, 'DOCUMENT_FAILED', `The report could not be printed: ${(e as Error).message}`);
    }
  }));

  const originOf = (req: Request) => publicOrigin(req);

  const publicDoc = (d: IssuedDocument) => {
    const { filePath: _file, ...rest } = d;
    return { ...rest, pdfUrl: `/api/v5/documents/${d.id}/pdf`, verifyUrl: `/v/${d.id}` };
  };

  const issueReport = async (c: V5Case, actor: V5Actor, origin: string): Promise<IssuedDocument> => {
    const chainId = c.chainId;
    const verified = store.verify(chainId);
    if (!verified.ok) throw new Error('the event log failed verification');
    const caseEvents = store.eventsFor(c.id, chainId).filter((e) => e.type !== 'document.issued');
    const prior = store.documentsFor(c.id);
    const latest = prior[prior.length - 1];
    const lastCaseSeq = caseEvents[caseEvents.length - 1]?.seq ?? 0;
    // Same facts, same document: a re-issue only happens when the record changed.
    if (latest && latest.snapshot.lastCaseSeq === lastCaseSeq) return latest;

    const all = store.chain.events(chainId);
    const hashes = all.map((e) => e.event_hash);
    const checkpoint = store.addCheckpoint(chainId, hashes, new Date().toISOString());
    anchorCheckpoint(store, checkpoint);
    const version = (latest?.version ?? 0) + 1;
    const docId = `DOC-${c.publicCode}-v${version}`;
    const snapshot = { chainId, firstSeq: 1, lastSeq: hashes.length, root: checkpoint.root, period: checkpoint.period, time: checkpoint.time };
    const verifyUrl = documentVerifyUrl(origin, docId);
    const office = officeDirectory(c.routing?.officeId ?? null);
    const evidenceHashes = c.evidence.map((e) => ({ label: `${e.kind}${e.stage ? ` ${e.stage}` : ''}`, sha256Public: e.sha256, sha256Enc: capture.get(e.id)?.sha256OriginalEnc ?? null }));
    const values = buildPlaceholders({ docId, version, supersedes: latest?.id ?? null, c, events: caseEvents, evidenceHashes, snapshot, verifyUrl, authorityAddress: office.address, authorityContact: office.contact, signingKey: { keyId: store.chain.keyId, fingerprintSha256: publicKeyFingerprint(store.chain.publicKey) }, anchorStatus: anchorStatusLine(null) }, await qrFor(verifyUrl));
    const html = renderTemplate(values);
    const banned = reportProblems(html);
    if (banned.length > 0) throw new Error(`neutral wording check failed: ${banned.join(', ')}`);
    const pdf = await htmlToPdf(html, path.join(dir, 'tmp'), snapshot.time);
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const docsDir = path.join(dir, 'documents');
    fs.mkdirSync(docsDir, { recursive: true });
    const filePath = path.join(docsDir, `${docId}.pdf`);
    fs.writeFileSync(filePath, pdf);
    const doc: IssuedDocument = { id: docId, kind: 'AUDIT_REPORT', caseId: c.id, publicCode: c.publicCode, version, supersedes: latest?.id ?? null, supersededBy: null, sha256, issuedAt: snapshot.time, filePath, snapshot: { ...snapshot, lastCaseSeq } };
    store.addDocument(doc);
    store.record(c, {}, 'document.issued', { doc_id: docId, kind: 'AUDIT_REPORT', version, sha256_unsigned: sha256, snapshot_root: snapshot.root, snapshot_last_seq: snapshot.lastSeq, supersedes: latest?.id ?? null }, actor, new Date().toISOString());
    return doc;
  };

  const directory = new Map<string, Record<string, string>>();
  for (const name of ['authorities_jakarta.csv', 'authorities_national_balai.csv']) {
    for (const row of readReferenceCsv(`v5/data/${name}`)) if (row.id) directory.set(row.id, row);
  }
  const officeDirectory = (id: string | null) => {
    const row = id ? directory.get(id) ?? directory.get(id.replace(/^satpel-bm-([a-z]+)-.*/, 'sudin-bm-$1')) : null;
    return { address: row?.address || 'Alamat kantor belum terverifikasi', contact: [row?.phone, row?.email].filter(Boolean).join(' · ') || 'Kontak belum terverifikasi' };
  };

  router.get('/api/v5/documents', (req, res) => {
    const actor = actorOf(req);
    if (!actor || !can(actor, FULL_READ_ROLES) || actor.onlyCaseId) return sendFail(res, 403, 'FORBIDDEN', 'Staff only.');
    const own = new Set(visible(actor).map((c) => c.id));
    res.json({ success: true, data: store.documents().filter((d) => own.has(d.caseId)).map(publicDoc) });
  });

  router.get('/api/v5/documents/:id/pdf', (req, res) => {
    const d = store.document(req.params.id);
    if (!d || !fs.existsSync(d.filePath)) return sendFail(res, 404, 'NOT_FOUND', 'Document not found.');
    res.setHeader('Content-Disposition', `inline; filename="${d.id}.pdf"`);
    res.type('application/pdf').send(fs.readFileSync(d.filePath));
  });

  router.get('/api/v5/public/verify/:docId', publicHeavyLimit, (req, res) => {
    const d = store.document(req.params.docId);
    if (!d) return sendFail(res, 404, 'NOT_FOUND', 'No document has this ID.');
    const chain = store.verify(d.snapshot.chainId as ChainId);
    const all = store.chain.events(d.snapshot.chainId as ChainId);
    const hashes = all.slice(0, d.snapshot.lastSeq).map((e) => e.event_hash);
    const rootMatches = hashes.length === d.snapshot.lastSeq && merkleRoot(hashes) === d.snapshot.root;
    const caseEvents = all.filter((e) => e.entity.id === d.caseId && e.seq <= d.snapshot.lastSeq);
    const issued = all.find((e) => e.type === 'document.issued' && e.payload.doc_id === d.id) ?? null;
    const fileBytes = fs.existsSync(d.filePath) ? fs.readFileSync(d.filePath) : null;
    const fileMatchesLog = !!fileBytes && !!issued && createHash('sha256').update(fileBytes).digest('hex') === issued.payload.sha256_unsigned;
    const last = caseEvents[caseEvents.length - 1];
    res.json({
      success: true,
      data: {
        docId: d.id,
        kind: d.kind,
        version: d.version,
        issuedAt: d.issuedAt,
        sha256: d.sha256,
        supersededBy: store.documentsFor(d.caseId).find((o) => o.supersedes === d.id)?.id ?? null,
        publicCode: d.publicCode,
        snapshot: { chainId: d.snapshot.chainId, lastSeq: d.snapshot.lastSeq, root: d.snapshot.root, period: d.snapshot.period },
        checks: { eventLogIntact: chain.ok, firstFailure: chain.firstFailure, truncated: chain.truncated, checkpointRootMatches: rootMatches, issuedEventFound: !!issued, storedFileMatchesLog: fileMatchesLog, caseEventsCovered: caseEvents.length },
        inclusionProof: last ? { eventHash: last.event_hash, seq: last.seq, path: inclusionProof(hashes, last.seq - 1) } : null,
        checkpoint: (() => {
          const cp = store.checkpoints().find((x) => x.chainId === d.snapshot.chainId && x.root === d.snapshot.root && x.lastSeq === d.snapshot.lastSeq) ?? null;
          const report = store.verifyCheckpoints(d.snapshot.chainId as ChainId);
          const index = cp ? store.checkpoints().filter((x) => x.chainId === d.snapshot.chainId).indexOf(cp) : -1;
          return cp ? { checkpointHash: cp.checkpointHash, signedText: cp.signedText, sig: cp.sig, keyId: cp.keyId, signatureAndLinksOk: !report.failures.some((f) => f.index === index), historyOk: report.ok } : null;
        })(),
        signingKey: { keyId: store.chain.keyId, fingerprintSha256: publicKeyFingerprint(store.chain.publicKey), spkiPem: store.chain.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
        ots: (() => {
          const cp = store.checkpoints().find((x) => x.chainId === d.snapshot.chainId && x.root === d.snapshot.root && x.lastSeq === d.snapshot.lastSeq);
          const anchor = cp ? store.anchorFor(cp.checkpointHash) : null;
          const pending = anchor?.receipts.some((r) => r.status === 'PENDING');
          return { status: pending ? 'PENDING' : 'NOT_ANCHORED', note: anchorStatusLine(anchor), proofs: (anchor?.receipts ?? []).flatMap((r, i) => (r.otsBase64 && cp ? [`/api/v5/public/anchors/${cp.checkpointHash}/${i}.ots`] : [])) };
        })(),
        pdfUrl: `/api/v5/documents/${d.id}/pdf`,
        proves: 'The document has not changed since it was issued, and the records it uses were in our log at that time.',
        doesNotProve: 'That the observations are correct. Agencies verify on site.'
      }
    });
  });

  // ---- Measurements: only what scripts wrote; anything else is "not measured yet" ------------
  router.get('/api/v5/public/measurements', (_req, res) => {
    const measureDir = path.join(process.cwd(), 'measurements');
    const files = fs.existsSync(measureDir) ? fs.readdirSync(measureDir).filter((f) => f.endsWith('.json')).sort() : [];
    const data = files.map((name) => {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(measureDir, name), 'utf8'));
        return { file: name, ok: true, json: j };
      } catch {
        return { file: name, ok: false, json: null };
      }
    });
    res.json({ success: true, data });
  });

  // ---- Agency head and admin: read real records ----------------------------------------------
  router.get('/api/v5/dashboard/agency', (req, res) => {
    const actor = actorOf(req);
    if (!actor || !can(actor, ['AGENCY_HEAD', 'COORDINATOR', 'APPROVER', 'AUDITOR'])) return sendFail(res, 403, 'FORBIDDEN', 'Your role cannot see this.');
    const rows = visible(actor).map((c) => ({ c, ladder: ladderStatus(c, caseNow(c)) }));
    const byLevel = (level: string) => rows.filter((r) => r.ladder.level === level).length;
    res.json({ success: true, data: {
      totalCases: rows.length,
      open: rows.filter((r) => r.c.state && V5_STATE_LABELS[r.c.state].open).length,
      underWatch: rows.filter((r) => r.c.state === 'MONITORING').length,
      levels: { COORDINATOR: byLevel('COORDINATOR'), AGENCY_HEAD: byLevel('AGENCY_HEAD'), PUBLIC: byLevel('PUBLIC'), COMPLAINT: byLevel('COMPLAINT') },
      escalated: rows.filter((r) => r.ladder.level === 'AGENCY_HEAD' || r.ladder.level === 'PUBLIC' || r.ladder.level === 'COMPLAINT').map((r) => ({ id: r.c.id, publicCode: r.c.publicCode, stateLabel: r.c.state ? V5_STATE_LABELS[r.c.state].en : '', daysWaiting: r.ladder.daysWaiting, level: r.ladder.level, office: r.c.routing?.officeName ?? null, delay: r.c.pending?.code ?? null, version: r.c.version })),
      overlaps: store.chain.events('prod').filter((e) => e.actor.overlap_basis).length
    } });
  });

  router.get('/api/v5/admin/overview', (req, res) => {
    const actor = actorOf(req);
    if (!actor || !can(actor, ['ADMIN'])) return sendFail(res, 403, 'FORBIDDEN', 'Operations Managers only.');
    const prices = readReferenceCsv('v5/data/material_prices.csv');
    const ump = readReferenceCsv('v5/data/ump_2026.csv');
    const umk = readReferenceCsv('v5/data/umk_2026.csv');
    const countBy = (rows: Record<string, string>[], key: string) => rows.reduce<Record<string, number>>((acc, r) => { acc[r[key] || 'unknown'] = (acc[r[key] || 'unknown'] ?? 0) + 1; return acc; }, {});
    const offices = [...directory.values()];
    res.json({ success: true, data: {
      registry: { version: registry.version, available: registry.available, attribution: 'Road geometry © OpenStreetMap contributors (ODbL). Class only; legal status from decrees is TODO_VERIFY.' },
      offices: { total: offices.length, byStatus: countBy(offices, 'status'), list: offices.slice(0, 40).map((o) => ({ id: o.id, name: o.name, type: o.type, status: o.status })) },
      prices: { total: prices.length, byStatus: countBy(prices, 'status'), list: prices.filter((p) => p.price_idr).slice(0, 30).map((p) => ({ id: p.price_id, item: p.item, unit: p.unit, priceIdr: Number(p.price_idr), region: p.region_or_supply_point, status: p.status, source: p.source })) },
      wages: { ump: ump.length, umkTodo: umk.filter((u) => u.status === 'TODO_VERIFY').length },
      referenceData: referenceStatus(),
      note: 'Editing is not built yet. These tables come straight from docs/v5/data, each row with its source and status.'
    } });
  });

  return { store, capture, registry };
}

function distanceM(a: V5Case, b: V5Case): number {
  const dy = ((a.location.latE6 - b.location.latE6) / 1e6) * 111_320;
  const dx = ((a.location.lonE6 - b.location.lonE6) / 1e6) * 111_320 * Math.cos(((a.location.latE6 / 1e6) * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

export function makeFlag(code: string, wordingId: string, value: string, note: string, role: string, now: string): V5Flag {
  const entry = (wordingLibrary.wordings as Record<string, { id: string; en: string }>)[wordingId];
  return { id: `FLAG-${randomUUID().slice(0, 8)}`, code, wordingId, text: entry.id.replace('«x»', value), note, createdByRole: role, createdAt: now, state: 'OPEN' };
}

function readDeclared(raw: unknown): NonNullable<V5Case['declared']> {
  const d = (raw ?? {}) as Record<string, unknown>;
  const int = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);
  return { areaCm2: int(d.areaCm2), thicknessMm: int(d.thicknessMm), tonnageKg: int(d.tonnageKg), reportedSpendIdr: int(d.reportedSpendIdr) };
}

function sanitizeValues(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 8)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 80);
  }
  return out;
}

/** Log payloads hold integers only (07 §2.1); typed decimals are rounded for the log. */
function integerValues(values: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!values) return null;
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v) : v]));
}
