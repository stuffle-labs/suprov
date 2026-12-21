export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const SECRET_KEY_RE = /^(authorization|api[-_]?key|x-api-key|x-goog-api-key|secret|token|access[-_]?token|password|key)$/i;
const SECRET_VALUE_RES: RegExp[] = [
  /\b(Bearer|Token)\s+[A-Za-z0-9._~+/=-]{6,}/g,
  /\b(sk|pk|rk|sp|gsk|nvapi|hf|r8|jina|cpk|csk|xai|AIza)[-_][A-Za-z0-9._-]{8,}/g,
  /([?&](key|api_key|token)=)[^&\s]+/gi,
];

/** Redacts anything that looks like a credential from a string. */
export function redactString(s: string): string {
  let out = s;
  for (const re of SECRET_VALUE_RES) {
    out = out.replace(re, (m, p1: string) => {
      if (/^[?&]/.test(p1 ?? '')) return `${p1}[REDACTED]`;
      if (p1 === 'Bearer' || p1 === 'Token') return `${p1} [REDACTED]`;
      return '[REDACTED]';
    });
  }
  return out;
}

/** Deep-redacts objects for logging: secret-named keys are masked and string values scrubbed. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[…]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export function createLogger(level: LogLevel = (process.env.SUPROV_LOG_LEVEL as LogLevel) ?? 'info'): Logger {
  const min = ORDER[level] ?? ORDER.info;
  const emit = (lvl: Exclude<LogLevel, 'silent'>, msg: string, data?: Record<string, unknown>) => {
    if (ORDER[lvl] < min) return;
    const line = JSON.stringify({ t: new Date().toISOString(), lvl, msg: redactString(msg), ...(data ? (redact(data) as object) : {}) });
    (lvl === 'error' || lvl === 'warn' ? process.stderr : process.stdout).write(line + '\n');
  };
  return {
    debug: (m, d) => emit('debug', m, d),
    info: (m, d) => emit('info', m, d),
    warn: (m, d) => emit('warn', m, d),
    error: (m, d) => emit('error', m, d),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
