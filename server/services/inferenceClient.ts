/**
 * Client for the Python inference service (Dokumen Induk v3 D-23): Express forwards
 * engine requests to INFERENCE_URL. When the service is down the caller gets an explicit
 * INFERENCE_UNAVAILABLE error — never a locally invented result.
 */
export const DEFAULT_INFERENCE_URL = "http://127.0.0.1:8100";
// MLET field grids take seconds (one solver call per radius); a loaded host needs headroom.
const TIMEOUT_MS = 90_000;

export class InferenceOverloadedError extends Error { constructor() { super('Inference capacity is full. Retry shortly.'); } }
export class InferenceSemaphore {
  active = 0;
  rejected = 0;
  private queued = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly maxActive = Math.max(1, Number(process.env.INFERENCE_MAX_CONCURRENCY) || 2), private readonly maxQueue = Math.max(0, Number(process.env.INFERENCE_MAX_QUEUE) || 8)) {}
  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxActive) {
      if (this.queued >= this.maxQueue) { this.rejected++; throw new InferenceOverloadedError(); }
      this.queued++;
      try { await new Promise<void>((resolve) => this.waiters.push(resolve)); } finally { this.queued--; }
    } else this.active++;
    try { return await operation(); } finally {
      const next = this.waiters.shift();
      if (next) next(); else this.active--;
    }
  }
}
export const inferenceSemaphore = new InferenceSemaphore();

export function inferenceUrl(): string {
  return (process.env.INFERENCE_URL || DEFAULT_INFERENCE_URL).replace(/\/+$/, "");
}

export type InferenceReply =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; body: unknown }
  | { ok: false; status: 503; unavailable: true; message: string };

async function rawInference(method: "GET" | "POST", path: string, payload?: unknown, timeoutMs: number = TIMEOUT_MS): Promise<InferenceReply> {
  try {
    const res = await fetch(`${inferenceUrl()}${path}`, {
      method,
      headers: payload === undefined ? undefined : { "Content-Type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  } catch (error: any) {
    return { ok: false, status: 503, unavailable: true, message: error?.name === "TimeoutError" ? "Inference service timed out." : "Inference service is not reachable." };
  }
}

export function callInference(method: "GET" | "POST", path: string, payload?: unknown, timeoutMs: number = TIMEOUT_MS): Promise<InferenceReply> {
  return inferenceSemaphore.run(() => rawInference(method, path, payload, timeoutMs)).catch((error) => error instanceof InferenceOverloadedError ? { ok: false, status: 503, unavailable: true, message: error.message } : Promise.reject(error));
}

/** Binary POST (image or video bytes) to the inference service. */
async function rawInferenceBytes(path: string, bytes: Buffer, contentType: string, timeoutMs = 60_000): Promise<InferenceReply> {
  try {
    const res = await fetch(`${inferenceUrl()}${path}`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  } catch (error: any) {
    return { ok: false, status: 503, unavailable: true, message: error?.name === "TimeoutError" ? "Inference service timed out." : "Inference service is not reachable." };
  }
}

export function callInferenceBytes(path: string, bytes: Buffer, contentType: string, timeoutMs = 60_000): Promise<InferenceReply> {
  return inferenceSemaphore.run(() => rawInferenceBytes(path, bytes, contentType, timeoutMs)).catch((error) => error instanceof InferenceOverloadedError ? { ok: false, status: 503, unavailable: true, message: error.message } : Promise.reject(error));
}
