/**
 * Frontend API client primitives.
 *
 * On root deployments, API paths stay at `/api/...`. When Tailscale Serve mounts
 * the app below a path, the Vite base includes that prefix and API calls follow it.
 */

/** Resolve an API path (e.g. `/api/health`) to the URL the browser should request. */
export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const basePath = import.meta.env?.BASE_URL || '/';
  const normalizedBase = basePath.endsWith('/') ? basePath : `${basePath}/`;
  // Cloudflare serves at the origin root; the Tailscale launcher builds this app at
  // /PavementPinn/ and configures Serve to proxy that same prefix to Express.
  return `${normalizedBase}${normalizedPath.replace(/^\/+/, '')}`;
}

/**
 * GitHub Pages serves only the static build: there is no Express backend there.
 * Callers use this to skip network calls and fall back to offline behaviour.
 */
export function isStaticHost(): boolean {
  return typeof window !== 'undefined' && window.location.hostname.endsWith('github.io');
}
