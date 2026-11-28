/** Optional browser-only Fingerprint JavaScript Agent v4 adapter. No raw visitor ID is returned or retained. */
export interface FingerprintAgent {
  get(options?: { linkedId?: string; timeout?: number }): Promise<{ event_id?: unknown }>;
}
interface FingerprintModule { start(options?: { region?: 'eu' | 'ap' }): Promise<FingerprintAgent> }
export interface BrowserFingerprintConfig { enabled: boolean; publicKey: string; region?: 'eu' | 'ap' }
export type FingerprintLoader = (url: string, region?: 'eu' | 'ap') => Promise<FingerprintAgent>;

const viteEnv: Record<string, string | undefined> = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {};
const config: BrowserFingerprintConfig = {
  enabled: viteEnv.VITE_FINGERPRINT_ENABLED === 'true',
  publicKey: viteEnv.VITE_FINGERPRINT_PUBLIC_KEY?.trim() ?? '',
  region: viteEnv.VITE_FINGERPRINT_REGION === 'eu' || viteEnv.VITE_FINGERPRINT_REGION === 'ap' ? viteEnv.VITE_FINGERPRINT_REGION : undefined
};
const officialLoader: FingerprintLoader = async (url, region) => {
  const mod = await import(/* @vite-ignore */ url) as FingerprintModule;
  return mod.start({ ...(region ? { region } : {}) });
};

async function submissionLinkedId(idempotencyKey: string, captureSessionId: string): Promise<string> {
  const input = new TextEncoder().encode(`pavement-pinn:fingerprint-link:v1:${idempotencyKey}:${captureSessionId}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Factory keeps SDK loading optional and makes blocked-script/timeout behavior directly testable. */
export function createBrowserFingerprintProvider(
  settings: BrowserFingerprintConfig,
  load: FingerprintLoader = officialLoader,
  timing = { minStartDelayMs: 1000, getTimeoutMs: 2500, maxWaitMs: 3500 }
): { eventId(idempotencyKey: string, captureSessionId: string): Promise<string | null> } {
  let agentPromise: Promise<FingerprintAgent> | null = null;
  let startedAt = 0;
  const getAgent = () => {
    if (!agentPromise) {
      const url = `https://fpjscdn.net/v4/${encodeURIComponent(settings.publicKey)}`;
      agentPromise = load(url, settings.region).then((agent) => { startedAt = Date.now(); return agent; });
      agentPromise.catch(() => { agentPromise = null; });
    }
    return agentPromise;
  };
  return {
    async eventId(idempotencyKey, captureSessionId) {
      if (!settings.enabled || !settings.publicKey || !/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey) || !/^[0-9a-f-]{36}$/i.test(captureSessionId)) return null;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          (async () => {
            const agent = await getAgent();
            const delay = Math.max(0, timing.minStartDelayMs - (Date.now() - startedAt));
            if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
            startedAt = Date.now();
            const result = await agent.get({ linkedId: await submissionLinkedId(idempotencyKey, captureSessionId), timeout: timing.getTimeoutMs });
            return typeof result.event_id === 'string' && result.event_id.length <= 128 ? result.event_id : null;
          })(),
          new Promise<null>((resolve) => { timeout = setTimeout(() => resolve(null), timing.maxWaitMs); })
        ]);
      } catch { return null; }
      finally { if (timeout) clearTimeout(timeout); }
    }
  };
}

const browserProvider = createBrowserFingerprintProvider(config);
/** The citizen flow only receives the event ID. The server re-fetches and verifies it. */
export const fingerprintEventId = (idempotencyKey: string, captureSessionId: string) => browserProvider.eventId(idempotencyKey, captureSessionId);
