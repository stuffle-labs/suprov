import { UpstreamError, type AuthContext, type AuthStrategy, type HttpRequest } from './types.js';
import { signSigV4 } from './sigv4.js';
import { GOOGLE_TOKEN_URL, parseServiceAccount, serviceAccountAssertion } from './google-jwt.js';
import { TokenCache } from './token-cache.js';

function setQuery(req: HttpRequest, name: string, value: string): void {
  const u = new URL(req.url);
  u.searchParams.set(name, value);
  req.url = u.toString();
}

function requireField(ctx: AuthContext, name: string): string {
  const v = ctx.key.fields?.[name];
  if (!v) throw new UpstreamError(`provider ${ctx.provider.id} requires field "${name}"`, 'auth');
  return v;
}

/** `Authorization: Bearer <secret>`. */
export class BearerAuth implements AuthStrategy {
  readonly id = 'bearer';
  readonly needsSecret = true;
  apply(req: HttpRequest, ctx: AuthContext): void {
    if (ctx.key.secret) req.headers.authorization = `Bearer ${ctx.key.secret}`;
  }
}

/** `<header>: [scheme ]<secret>`; the header defaults to `options.header` then the catalogue `auth.header`. */
export class HeaderAuth implements AuthStrategy {
  readonly needsSecret = true;
  constructor(
    readonly id = 'header',
    private readonly defaultHeader?: string,
  ) {}
  apply(req: HttpRequest, ctx: AuthContext): void {
    if (!ctx.key.secret) return;
    const name = String(ctx.options.header ?? ctx.provider.auth.header ?? this.defaultHeader ?? 'authorization').toLowerCase();
    const scheme = ctx.options.scheme ?? ctx.provider.auth.scheme;
    req.headers[name] = scheme ? `${scheme} ${ctx.key.secret}` : ctx.key.secret;
  }
}

/** `?<param>=<secret>`. */
export class QueryAuth implements AuthStrategy {
  readonly id = 'query';
  readonly needsSecret = true;
  apply(req: HttpRequest, ctx: AuthContext): void {
    if (ctx.key.secret) setQuery(req, String(ctx.options.queryParam ?? ctx.provider.auth.queryParam ?? 'key'), ctx.key.secret);
  }
}

/** No credentials; a secret, if one was stored anyway, is sent as a bearer token (local runtimes behind a proxy). */
export class NoAuth implements AuthStrategy {
  readonly id = 'none';
  readonly needsSecret = false;
  apply(req: HttpRequest, ctx: AuthContext): void {
    if (ctx.key.secret) req.headers.authorization = `Bearer ${ctx.key.secret}`;
  }
}

/**
 * AWS Signature V4. Secret = secret access key; key fields `accessKeyId`, `region`, optional `sessionToken`.
 * Service defaults to `bedrock` (`options.service`). Signs the final URL, headers and body.
 */
export class AwsSigV4Auth implements AuthStrategy {
  readonly id = 'aws-sigv4';
  readonly needsSecret = true;
  apply(req: HttpRequest, ctx: AuthContext): void {
    if (req.body instanceof FormData) throw new UpstreamError('SigV4 cannot sign multipart bodies', 'client', 400);
    const headers = signSigV4(
      { method: req.method, url: req.url, headers: req.headers, body: req.body as string | Uint8Array | undefined },
      { accessKeyId: requireField(ctx, 'accessKeyId'), secretAccessKey: ctx.key.secret ?? '', sessionToken: ctx.key.fields?.sessionToken },
      { region: requireField(ctx, 'region'), service: String(ctx.options.service ?? 'bedrock'), now: new Date(ctx.now) },
    );
    Object.assign(req.headers, headers);
  }
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  /** IBM IAM returns an absolute epoch-seconds expiry. */
  expiration?: number;
}

async function postForm(f: typeof fetch, url: string, form: Record<string, string>): Promise<TokenResponse> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new UpstreamError(`token exchange failed (${res.status})`, res.status >= 500 ? 'server' : 'auth', res.status);
  return (await res.json()) as TokenResponse;
}

function expiry(t: TokenResponse, now: number): number {
  if (t.expiration) return t.expiration * 1000;
  return now + (t.expires_in ?? 3600) * 1000;
}

/** Google service account: secret = service-account JSON → JWT bearer grant → cached OAuth access token. */
export class GoogleServiceAccountAuth implements AuthStrategy {
  readonly id = 'google-service-account';
  readonly needsSecret = true;
  constructor(private readonly cache = new TokenCache()) {}
  async apply(req: HttpRequest, ctx: AuthContext): Promise<void> {
    const secret = ctx.key.secret ?? '';
    const token = await this.cache.get(TokenCache.keyFor(this.id, ctx.key.id, secret), ctx.now, async () => {
      const sa = parseServiceAccount(secret);
      const tokenUrl = String(ctx.options.tokenUrl ?? sa.token_uri ?? GOOGLE_TOKEN_URL);
      const assertion = serviceAccountAssertion(sa, { now: ctx.now, audience: tokenUrl, scope: ctx.options.scope as string | undefined });
      const t = await postForm(ctx.fetch, tokenUrl, { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
      if (!t.access_token) throw new UpstreamError('token exchange returned no access_token', 'auth');
      return { token: t.access_token, expiresAt: expiry(t, ctx.now) };
    });
    req.headers.authorization = `Bearer ${token}`;
  }
}

/** API key → bearer token exchange (IBM Cloud IAM style). `options.tokenUrl`, `options.grantType`. */
export class IamTokenExchangeAuth implements AuthStrategy {
  readonly id = 'iam-token-exchange';
  readonly needsSecret = true;
  constructor(private readonly cache = new TokenCache()) {}
  async apply(req: HttpRequest, ctx: AuthContext): Promise<void> {
    const secret = ctx.key.secret ?? '';
    const tokenUrl = String(ctx.options.tokenUrl ?? 'https://iam.cloud.ibm.com/identity/token');
    const token = await this.cache.get(TokenCache.keyFor(this.id, tokenUrl, secret), ctx.now, async () => {
      const t = await postForm(ctx.fetch, tokenUrl, { grant_type: String(ctx.options.grantType ?? 'urn:ibm:params:oauth:grant-type:apikey'), apikey: secret });
      if (!t.access_token) throw new UpstreamError('token exchange returned no access_token', 'auth');
      return { token: t.access_token, expiresAt: expiry(t, ctx.now) };
    });
    req.headers.authorization = `Bearer ${token}`;
  }
}

/** Registry of auth strategies by id. Providers select one with `auth.type` or `protocol.auth`. */
export class AuthRegistry {
  private readonly byId = new Map<string, AuthStrategy>();
  constructor() {
    for (const s of [
      new BearerAuth(),
      new HeaderAuth(),
      new HeaderAuth('azure-api-key', 'api-key'),
      new QueryAuth(),
      new NoAuth(),
      new AwsSigV4Auth(),
      new GoogleServiceAccountAuth(),
      new IamTokenExchangeAuth(),
    ]) this.register(s);
  }
  register(s: AuthStrategy): void {
    this.byId.set(s.id, s);
  }
  get(id: string): AuthStrategy | undefined {
    return this.byId.get(id);
  }
}
