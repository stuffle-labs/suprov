import { createSign } from 'node:crypto';

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id?: string;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export function parseServiceAccount(json: string): ServiceAccount {
  let sa: Partial<ServiceAccount>;
  try {
    sa = JSON.parse(json) as Partial<ServiceAccount>;
  } catch {
    throw new Error('service account credential is not valid JSON');
  }
  if (!sa.client_email || !sa.private_key) throw new Error('service account JSON needs client_email and private_key');
  return sa as ServiceAccount;
}

/** RS256 JWT assertion for the OAuth 2.0 JWT bearer grant (RFC 7523), as Google service accounts use. */
export function serviceAccountAssertion(sa: ServiceAccount, opts: { now: number; scope?: string; audience?: string; lifetimeSec?: number }): string {
  const iat = Math.floor(opts.now / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: sa.client_email,
    scope: opts.scope ?? GOOGLE_CLOUD_SCOPE,
    aud: opts.audience ?? sa.token_uri ?? GOOGLE_TOKEN_URL,
    iat,
    exp: iat + (opts.lifetimeSec ?? 3600),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = createSign('RSA-SHA256').update(input).sign(sa.private_key);
  return `${input}.${b64url(sig)}`;
}
