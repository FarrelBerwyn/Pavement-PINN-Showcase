import { createHmac } from 'node:crypto';

export interface FingerprintHmacKeyring {
  activeVersion: string;
  /** Active plus previous versions retained during the rotation overlap. */
  keys: Readonly<Record<string, Buffer>>;
}
export interface FingerprintReference { keyVersion: string; value: string }

export function parseFingerprintHmacKeyring(raw: string | undefined): FingerprintHmacKeyring | null {
  if (!raw) return null;
  try {
    const decoded = JSON.parse(raw) as { activeVersion?: unknown; keys?: unknown };
    if (typeof decoded.activeVersion !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(decoded.activeVersion) || !decoded.keys || typeof decoded.keys !== 'object' || Array.isArray(decoded.keys)) return null;
    const keys: Record<string, Buffer> = {};
    for (const [version, encoded] of Object.entries(decoded.keys as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9._-]{1,32}$/.test(version) || typeof encoded !== 'string') return null;
      const secret = Buffer.from(encoded.replace(/^base64:/, ''), encoded.startsWith('base64:') ? 'base64' : 'utf8');
      if (secret.length < 32) return null;
      keys[version] = secret;
    }
    if (!keys[decoded.activeVersion]) return null;
    return { activeVersion: decoded.activeVersion, keys };
  } catch { return null; }
}

/** HMAC namespaces are deliberately distinct: event, linked submission, visitor. */
export function fingerprintReferences(keyring: FingerprintHmacKeyring, purpose: 'event_id' | 'linked_id' | 'visitor_id', raw: string): FingerprintReference[] {
  const namespace = { event_id: 'event:v1', linked_id: 'linked:v1', visitor_id: 'visitor:v1' }[purpose];
  return Object.entries(keyring.keys).map(([keyVersion, key]) => ({
    keyVersion,
    value: createHmac('sha256', key).update(`${namespace}:${raw}`).digest('hex')
  }));
}

export function fingerprintReference(keyring: FingerprintHmacKeyring, purpose: 'event_id' | 'linked_id' | 'visitor_id', raw: string): FingerprintReference {
  return fingerprintReferences(keyring, purpose, raw).find((reference) => reference.keyVersion === keyring.activeVersion)!;
}
