/**
 * Absolute links that leave the server (QR badges, PDF links). PUBLIC_URL, when set, is the
 * public origin; otherwise the request's forwarded/host origin is used. App routes live under
 * the SPA base path (VITE_BASE_PATH, default /PavementPinn/).
 */
import type { Request } from 'express';
import { normalizeBasePath } from '../../src/constants/deployment';

type HeaderSource = Pick<Request, 'get' | 'protocol'>;

export function publicOrigin(req: HeaderSource): string {
  const configured = process.env.PUBLIC_URL?.trim();
  const origin = configured || `${req.get('x-forwarded-proto') ?? req.protocol}://${req.get('x-forwarded-host') ?? req.get('host')}`;
  return origin.replace(/\/+$/, '');
}

/** A route of the web app, e.g. appLink(req, 'login/#kode=X'). */
export function appLink(req: HeaderSource, route: string): string {
  return `${publicOrigin(req)}${normalizeBasePath(process.env.VITE_BASE_PATH)}${route.replace(/^\/+/, '')}`;
}

export const loginBadgeUrl = (req: HeaderSource, code: string) => appLink(req, `login/#kode=${encodeURIComponent(code)}`);
