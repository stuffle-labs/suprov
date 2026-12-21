import { harvestHeaders, type HeaderSnapshot } from '../../capacity/headers.js';
import type { CreditsSnapshot } from '../../capacity/types.js';
import { parseDurationMs } from '../../util/time.js';
import type { QuotaHint, QuotaSignalReader } from './types.js';

/** Rate-limit header families (x-ratelimit-*, anthropic-ratelimit-*, retry-after, …). */
export class RateLimitHeaderReader implements QuotaSignalReader {
  readonly id = 'ratelimit-headers';
  fromHeaders(headers: Headers, now: number): HeaderSnapshot {
    return harvestHeaders(headers, now);
  }
}

/**
 * Parses Google API error bodies (google.rpc.Status) for RetryInfo and QuotaFailure details.
 * The body may be an object or a single-element array.
 */
export function parseGoogleQuotaError(status: number, body: unknown): QuotaHint | undefined {
  if (status !== 429 && status !== 403) return undefined;
  const root = (Array.isArray(body) ? body[0] : body) as { error?: { message?: string; details?: Array<Record<string, unknown>> } } | undefined;
  const details = root?.error?.details ?? [];
  const hint: QuotaHint = { message: root?.error?.message };
  for (const d of details) {
    const type = String(d['@type'] ?? '');
    if (type.endsWith('RetryInfo') && typeof d.retryDelay === 'string') hint.retryAfterMs = parseDurationMs(d.retryDelay);
    if (type.endsWith('QuotaFailure') && Array.isArray(d.violations)) {
      for (const v of d.violations as Array<Record<string, unknown>>) {
        const id = String(v.quotaId ?? v.quotaMetric ?? '');
        if (/PerDay/i.test(id)) hint.window = 'day';
        else if (/PerMinute/i.test(id) && hint.window !== 'day') hint.window = 'minute';
      }
    }
  }
  if (!hint.window) hint.window = hint.retryAfterMs !== undefined && hint.retryAfterMs < 120_000 ? 'minute' : 'unknown';
  return hint;
}

export class GoogleRpcQuotaReader implements QuotaSignalReader {
  readonly id = 'google-rpc';
  fromError(status: number, body: unknown): QuotaHint | undefined {
    return parseGoogleQuotaError(status, body);
  }
}

/** ComfyUI `/queue`: capacity is the configured concurrency minus running and pending prompts. */
export class ComfyQueueSignalReader implements QuotaSignalReader {
  readonly id = 'comfy-queue';
  constructor(private readonly defaultConcurrency = 4) {}
  fromProbe(body: unknown, limit = this.defaultConcurrency): CreditsSnapshot {
    const b = (body ?? {}) as { queue_running?: unknown[]; queue_pending?: unknown[] };
    const depth = (b.queue_running?.length ?? 0) + (b.queue_pending?.length ?? 0);
    return { limitRequests: limit, remainingRequests: Math.max(0, limit - depth), raw: { running: b.queue_running?.length ?? 0, pending: b.queue_pending?.length ?? 0 } };
  }
}

export class QuotaReaderRegistry {
  private readonly byId = new Map<string, QuotaSignalReader>();
  constructor() {
    for (const r of [new RateLimitHeaderReader(), new GoogleRpcQuotaReader(), new ComfyQueueSignalReader()]) this.register(r);
  }
  register(r: QuotaSignalReader): void {
    this.byId.set(r.id, r);
  }
  get(id: string): QuotaSignalReader | undefined {
    return this.byId.get(id);
  }
}
