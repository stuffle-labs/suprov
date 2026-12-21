import { createHash, createHmac } from 'node:crypto';

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SigV4Request {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

const sha256hex = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');
const hmac = (k: string | Buffer, d: string) => createHmac('sha256', k).update(d).digest();

/** RFC 3986 encoding as AWS expects (encodes everything except unreserved characters). */
function uriEncode(s: string, encodeSlash: boolean): string {
  let out = '';
  for (const ch of s) {
    if (/[A-Za-z0-9\-._~]/.test(ch) || (ch === '/' && !encodeSlash)) out += ch;
    else out += [...Buffer.from(ch, 'utf8')].map((b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
  }
  return out;
}

function amzDate(now: Date): { amz: string; day: string } {
  const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amz, day: amz.slice(0, 8) };
}

/**
 * Signs a request with AWS Signature Version 4 (header-based). Returns the headers to add.
 * `x-amz-date`, `x-amz-content-sha256` (when `signPayloadHeader`) and the session token are signed.
 */
export function signSigV4(
  req: SigV4Request,
  creds: SigV4Credentials,
  opts: { region: string; service: string; now?: Date; signPayloadHeader?: boolean },
): Record<string, string> {
  const u = new URL(req.url);
  const { amz, day } = amzDate(opts.now ?? new Date());
  const payloadHash = sha256hex(req.body ?? '');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
  headers.host = u.host;
  headers['x-amz-date'] = amz;
  if (opts.signPayloadHeader) headers['x-amz-content-sha256'] = payloadHash;
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;

  const signed = Object.keys(headers).sort();
  const canonicalHeaders = signed.map((k) => `${k}:${headers[k].trim().replace(/\s+/g, ' ')}\n`).join('');
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k, true), uriEncode(v, true)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  // The as-sent (already encoded) path is encoded once more: AWS double-encodes for every service except S3.
  const path = u.pathname.split('/').map((seg) => uriEncode(seg, true)).join('/') || '/';
  const canonical = [req.method.toUpperCase(), path, query, canonicalHeaders, signed.join(';'), payloadHash].join('\n');
  const scope = `${day}/${opts.region}/${opts.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha256hex(canonical)].join('\n');
  const kDate = hmac('AWS4' + creds.secretAccessKey, day);
  const kSigning = hmac(hmac(hmac(kDate, opts.region), opts.service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  const out: Record<string, string> = {
    'x-amz-date': amz,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
  };
  if (opts.signPayloadHeader) out['x-amz-content-sha256'] = payloadHash;
  if (creds.sessionToken) out['x-amz-security-token'] = creds.sessionToken;
  return out;
}
