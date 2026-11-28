import type { FileFingerprintEventStore } from './fingerprintEventStore';

export type ProviderSignalStatus = 'SUSPICIOUS' | 'NOT_DETECTED' | 'UNAVAILABLE' | 'UNSUPPORTED' | 'VERIFICATION_FAILED';
export interface ProviderSignal {
  observedValue: string | boolean | null;
  status: ProviderSignalStatus;
  confidence: number | null;
  evidenceSource: string;
  observedAt: string | null;
  reason: string;
  limitation: string;
}
export interface FingerprintAssessment {
  provider: 'FINGERPRINT';
  status: 'NOT_CONFIGURED' | 'NOT_SUBMITTED' | 'VERIFIED' | 'TIMEOUT' | 'FAILED' | 'INVALID';
  verified: boolean;
  eventReference: string | null;
  observedAt: string | null;
  signals: {
    bot: ProviderSignal;
    vpn: ProviderSignal;
    proxy: ProviderSignal;
    browserTampering: ProviderSignal;
    deviceConsistency: ProviderSignal;
    geoSpoofing: ProviderSignal;
  };
  limitation: string;
}

export interface FingerprintVerifierConfig {
  enabled: boolean;
  secretKey: string | null;
  region: 'us' | 'eu' | 'ap';
  timeoutMs: number;
  visitorRetentionDays?: number;
  configurationError?: string | null;
}
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
export interface FingerprintVerificationService {
  verify(eventId: unknown, expectedLinkedId: string | null): Promise<FingerprintAssessment>;
  commit(eventId: unknown, expectedLinkedId: string | null, caseId: string): Promise<boolean>;
}

const SOURCE = 'Fingerprint Server API v4';
const LIMITATION = 'Vendor browser/device signals are contextual evidence. They do not authenticate GNSS or prove physical location; missing signals are not treated as safe.';
const endpoints = { us: 'https://api.fpjs.io', eu: 'https://eu.api.fpjs.io', ap: 'https://ap.api.fpjs.io' } as const;

function signal(status: ProviderSignalStatus, value: string | boolean | null, confidence: number | null, reason: string, observedAt: string | null = null): ProviderSignal {
  return { observedValue: value, status, confidence, evidenceSource: SOURCE, observedAt, reason, limitation: LIMITATION };
}

function blank(status: FingerprintAssessment['status'], limitation = LIMITATION): FingerprintAssessment {
  const unavailable = (reason: string): ProviderSignal => signal(status === 'INVALID' || status === 'FAILED' || status === 'TIMEOUT' ? 'VERIFICATION_FAILED' : 'UNAVAILABLE', null, null, reason);
  return {
    provider: 'FINGERPRINT', status, verified: false, eventReference: null, observedAt: null,
    signals: {
      bot: unavailable('No verified browser signal is available.'),
      vpn: unavailable('No verified VPN signal is available.'),
      proxy: unavailable('No verified proxy signal is available.'),
      browserTampering: unavailable('No verified browser tampering signal is available.'),
      deviceConsistency: unavailable('No verified visitor consistency signal is available.'),
      geoSpoofing: signal('UNSUPPORTED', null, null, 'Fingerprint documents location-spoofing as a mobile-device signal; it is not supported as a PWA/browser GNSS verdict.')
    }, limitation
  };
}

function confidence(value: unknown): number | null {
  if (value === 'high') return 0.9;
  if (value === 'medium') return 0.65;
  if (value === 'low') return 0.4;
  return null;
}

function boolSignal(value: unknown, positiveReason: string, negativeReason: string, confidenceValue: number | null, observedAt: string): ProviderSignal {
  if (typeof value !== 'boolean') return signal('UNAVAILABLE', null, null, 'This Smart Signal was not returned or is not enabled in the Fingerprint workspace.', observedAt);
  return signal(value ? 'SUSPICIOUS' : 'NOT_DETECTED', value, confidenceValue ?? (value ? 0.5 : null), value ? positiveReason : negativeReason, observedAt);
}

/** Verify a browser-supplied event reference server-side; never accepts client signal values. */
export function createFingerprintVerificationService(
  config: FingerprintVerifierConfig,
  fetcher: FetchLike = fetch,
  now: () => number = Date.now,
  eventStore: FileFingerprintEventStore | null = null
): FingerprintVerificationService {
  return {
    async verify(rawEventId, expectedLinkedId) {
      if (!config.enabled || !config.secretKey) return blank('NOT_CONFIGURED', 'Fingerprint is disabled or not configured; the citizen report continues without vendor signals.');
      if (config.configurationError) return blank('FAILED', `Fingerprint configuration is invalid: ${config.configurationError}`);
      if (rawEventId === undefined || rawEventId === null || rawEventId === '') return blank('NOT_SUBMITTED', 'The optional browser provider did not return an event reference.');
      if (typeof rawEventId !== 'string' || rawEventId.length > 128 || !/^[A-Za-z0-9._-]{6,128}$/.test(rawEventId) || !expectedLinkedId) return blank('INVALID', 'The submitted event reference or capture-session binding is invalid.');

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.max(100, Math.min(10_000, config.timeoutMs)));
      try {
        const url = `${endpoints[config.region]}/v4/events/${encodeURIComponent(rawEventId)}`;
        const response = await fetcher(url, { method: 'GET', headers: { Authorization: `Bearer ${config.secretKey}`, Accept: 'application/json' }, signal: controller.signal });
        if (!response.ok) return blank('FAILED', `Fingerprint Server API returned HTTP ${response.status}; signal verification failed.`);
        const event: unknown = await response.json();
        if (!event || typeof event !== 'object' || Array.isArray(event)) return blank('INVALID', 'Fingerprint response was not a valid event object.');
        const row = event as Record<string, unknown>;
        const timestamp = typeof row.timestamp === 'number' ? row.timestamp : Number.NaN;
        const observedMs = timestamp > 0 && timestamp < 10_000_000_000 ? timestamp * 1000 : timestamp;
        if (row.event_id !== rawEventId || row.linked_id !== expectedLinkedId || !Number.isFinite(observedMs) || observedMs > now() + 120_000 || observedMs < now() - 30 * 60_000) {
          return blank('INVALID', 'Provider event identity, capture-session link, or event freshness did not match this report.');
        }
        const observedAt = new Date(observedMs).toISOString();
        const browser = row.source === 'browser' || (row.sdk && typeof row.sdk === 'object' && (row.sdk as Record<string, unknown>).platform === 'js');
        if (!browser) return blank('INVALID', 'The provider event is not identified as a JavaScript Agent browser event.');
        if (!eventStore) return blank('FAILED', 'Durable event replay protection is not configured; provider evidence is unavailable.');
        const identity = row.identification && typeof row.identification === 'object' ? row.identification as Record<string, unknown> : null;
        const rawVisitorId = typeof identity?.visitor_id === 'string' && identity.visitor_id.length > 0 && identity.visitor_id.length <= 256 ? identity.visitor_id : null;
        const consumed = await eventStore.consume(rawEventId, expectedLinkedId, rawVisitorId);
        if (consumed.status === 'REPLAY_CONFLICT') return blank('INVALID', 'This provider event is already bound to a different idempotent submission.');
        const vpnConfidence = confidence(row.vpn_confidence);
        const proxyConfidence = confidence(row.proxy_confidence);
        const browserConfidence = confidence(row.tampering_confidence);
        const identityConfidence = identity?.confidence && typeof identity.confidence === 'object' ? (identity.confidence as Record<string, unknown>).score : null;
        const identityScore = typeof identityConfidence === 'number' && Number.isFinite(identityConfidence) && identityConfidence >= 0 && identityConfidence <= 1 ? identityConfidence : null;
        const deviceConsistency = !rawVisitorId
          ? signal('UNAVAILABLE', null, null, 'No verified visitor identifier was returned; pseudonymous cross-report continuity is unavailable.', observedAt)
          : signal('NOT_DETECTED', consumed.priorCaseCount > 0 ? 'prior_pseudonymous_match' : 'no_prior_pseudonymous_match', identityScore,
            consumed.priorCaseCount > 0
              ? `The verified visitor pseudonym matched ${consumed.priorCaseCount} prior report(s); shared devices and rotation can explain reuse, so this alone is neutral.`
              : 'No prior pseudonymous report match was found; this is neutral and not interpreted as a safe-device verdict.', observedAt);
        const bot = row.bot === 'bad'
          ? signal('SUSPICIOUS', 'bad', 0.55, 'Fingerprint classified this request as a bad bot.', observedAt)
          : row.bot === 'not_detected'
            ? signal('NOT_DETECTED', 'not_detected', null, 'Fingerprint did not detect a bot for this request.', observedAt)
            : row.bot === 'good'
              ? signal('NOT_DETECTED', 'good', null, 'Fingerprint classified this request as a known good bot, not a bad bot.', observedAt)
              : signal('UNAVAILABLE', null, null, 'Bot signal was not returned or is not enabled.', observedAt);
        const verified = blank('VERIFIED');
        return {
          ...verified,
          verified: true,
          eventReference: consumed.eventReference,
          observedAt,
          signals: {
            bot,
            vpn: boolSignal(row.vpn, 'Fingerprint detected a VPN or anonymizing service; this is contextual only and not evidence of false GPS.', 'Fingerprint did not detect a VPN for this event.', vpnConfidence, observedAt),
            proxy: boolSignal(row.proxy, 'Fingerprint detected proxy use; this is contextual only and may reflect legitimate network routing.', 'Fingerprint did not detect a proxy for this event.', proxyConfidence, observedAt),
            browserTampering: browser
              ? boolSignal(row.tampering, 'Fingerprint detected browser signature or anti-detect anomalies; this does not prove location manipulation.', 'Fingerprint did not detect browser tampering for this event.', browserConfidence, observedAt)
              : signal('UNSUPPORTED', null, null, 'This event is not identified as a browser JavaScript Agent event; browser tampering interpretation is unsupported.', observedAt),
            deviceConsistency,
            geoSpoofing: signal('UNSUPPORTED', null, null, 'Fingerprint location-spoofing signal is documented for mobile devices and is not interpreted for PWA/browser events.', observedAt)
          },
          limitation: LIMITATION
        };
      } catch (error) {
        return blank(controller.signal.aborted ? 'TIMEOUT' : 'FAILED', controller.signal.aborted
          ? 'Fingerprint verification timed out; report processing continues with limited evidence.'
          : `Fingerprint verification failed (${error instanceof Error ? error.name : 'provider error'}); report processing continues with limited evidence.`);
      } finally {
        clearTimeout(timeout);
      }
    },
    async commit(rawEventId, expectedLinkedId, caseId) {
      if (!eventStore || typeof rawEventId !== 'string' || !expectedLinkedId) return false;
      try { return await eventStore.commit(rawEventId, expectedLinkedId, caseId); }
      catch { return false; }
    }
  };
}

export function fingerprintConfigFromEnv(env: NodeJS.ProcessEnv): FingerprintVerifierConfig {
  const rawRegion = env.FINGERPRINT_REGION?.trim();
  const invalidRegion = !!rawRegion && !['us', 'eu', 'ap'].includes(rawRegion);
  const region = rawRegion === 'eu' || rawRegion === 'ap' ? rawRegion : 'us';
  const parsedTimeout = Number.parseInt(env.FINGERPRINT_TIMEOUT_MS ?? '', 10);
  const parsedRetention = Number.parseInt(env.FINGERPRINT_VISITOR_RETENTION_DAYS ?? '', 10);
  return {
    enabled: env.FINGERPRINT_ENABLED === 'true' && env.FINGERPRINT_SHADOW_MODE === 'true',
    secretKey: env.FINGERPRINT_API_KEY?.trim() || null,
    region,
    timeoutMs: Number.isFinite(parsedTimeout) ? Math.max(100, Math.min(parsedTimeout, 10_000)) : 1200,
    visitorRetentionDays: Number.isFinite(parsedRetention) ? Math.max(1, Math.min(parsedRetention, 365)) : 90,
    configurationError: invalidRegion ? 'FINGERPRINT_REGION must be us, eu, or ap.' : null
  };
}
