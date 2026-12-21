/** Normalised error every gate failure is turned into; the HTTP layer renders it as an OpenAI error. */
export class GateError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'invalid_request',
    /** Seconds until the caller may retry (sent as `retry-after`). */
    readonly retryAfterSec?: number,
    readonly type?: string,
  ) {
    super(message);
    this.name = 'GateError';
  }
}

/** Minimal shape of upstream/route errors this module maps without importing them (avoids cycles). */
interface StatusLike {
  status?: number;
  code?: string;
  kind?: string;
  retryable?: boolean;
  message?: string;
}

/** Pure mapping of any thrown value to a GateError (no logging). */
export function toGateError(err: unknown): GateError {
  if (err instanceof GateError) return err;
  const e = (err ?? {}) as StatusLike;
  if (typeof e.kind === 'string' && typeof e.message === 'string') {
    return new GateError(e.message, e.status || 502, e.retryable === false ? 'upstream_rejected' : 'upstream_failed');
  }
  return new GateError('internal error', 500, 'internal_error', undefined, 'api_error');
}
