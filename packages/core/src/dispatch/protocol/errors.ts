import { UpstreamError, type ErrorClassifier, type FailureKind } from './types.js';

const STATUS_KINDS: Array<[(s: number) => boolean, FailureKind]> = [
  [(s) => s === 429, 'rate_limit'],
  [(s) => s === 402, 'quota'],
  [(s) => s === 401 || s === 403, 'auth'],
  [(s) => s === 408, 'timeout'],
  [(s) => s === 404, 'not_supported'],
  [(s) => s >= 500, 'server'],
];

export function classifyStatus(status: number): FailureKind {
  return STATUS_KINDS.find(([test]) => test(status))?.[1] ?? 'client';
}

/** Prepaid credit / balance exhaustion, whatever status carries it (402, or 429/400/403 on some APIs). */
export const CREDITS_DEPLETED = /credits?\b[^.]{0,40}\b(depleted|exhausted|exceeded|insufficient|run out)|(insufficient|no|out of)[ _](credits?|balance|funds)|prepayment|insufficient_quota|billing[^.]{0,30}(hard limit|exhausted|required)/i;

/** Error-body text → failure kind, checked before the status on 4xx answers (a table, not branches). */
const MESSAGE_KINDS: Array<[RegExp, FailureKind]> = [[CREDITS_DEPLETED, 'quota']];

function bodyText(body: unknown): string {
  if (typeof body === 'string') return body.slice(0, 2000);
  try {
    return JSON.stringify(body ?? '').slice(0, 2000);
  } catch {
    return '';
  }
}

/** Status plus error-body hints: a 4xx whose body says the credits are depleted is `quota`, not a client error. */
export function classifyResponse(status: number, body: unknown): FailureKind {
  if (status >= 400 && status < 500) {
    const text = bodyText(body);
    const hit = MESSAGE_KINDS.find(([re]) => re.test(text));
    if (hit) return hit[1];
  }
  return classifyStatus(status);
}

/** Default: HTTP status, refined by well-known error-body messages. */
export class HttpStatusClassifier implements ErrorClassifier {
  readonly id = 'http-status';
  classify(status: number, body?: unknown): FailureKind {
    return classifyResponse(status, body);
  }
}

/** AWS services name the error in `x-amzn-errortype` / `__type`; throttling can arrive as 400. */
export class AwsErrorClassifier implements ErrorClassifier {
  readonly id = 'aws';
  private static readonly TYPES: Record<string, FailureKind> = {
    ThrottlingException: 'rate_limit',
    ServiceQuotaExceededException: 'quota',
    ModelNotReadyException: 'server',
    ServiceUnavailableException: 'server',
    AccessDeniedException: 'auth',
    UnrecognizedClientException: 'auth',
    ResourceNotFoundException: 'not_supported',
    ValidationException: 'client',
  };
  classify(status: number, body: unknown, headers: Headers): FailureKind {
    const raw = headers.get('x-amzn-errortype') ?? String((body as { __type?: string } | undefined)?.__type ?? '');
    const type = raw.split(':')[0].split('#').pop() ?? '';
    return AwsErrorClassifier.TYPES[type] ?? classifyResponse(status, body);
  }
}

export class ErrorClassifierRegistry {
  private readonly byId = new Map<string, ErrorClassifier>();
  constructor() {
    for (const c of [new HttpStatusClassifier(), new AwsErrorClassifier()]) this.register(c);
  }
  register(c: ErrorClassifier): void {
    this.byId.set(c.id, c);
  }
  get(id: string): ErrorClassifier | undefined {
    return this.byId.get(id);
  }
}

export function extractMessage(body: unknown): string {
  if (typeof body === 'string') return body.slice(0, 300);
  const b = (Array.isArray(body) ? body[0] : body) as Record<string, unknown> | undefined;
  const err = b?.error as Record<string, unknown> | string | undefined;
  if (typeof err === 'string') return err.slice(0, 300);
  const m = err?.message ?? b?.message ?? b?.detail ?? b?.Message;
  return typeof m === 'string' ? m.slice(0, 300) : JSON.stringify(body ?? '').slice(0, 300);
}

export { UpstreamError };
