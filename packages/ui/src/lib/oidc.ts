// Minimal OpenID Connect sign-in (authorization code + PKCE, public client) for deployments that put the
// dashboard behind an identity provider. Tokens live in sessionStorage only, like the local token.
import { setToken } from './token';

export type UiAuthConfig = { mode: 'token' } | { mode: 'oidc'; issuer: string; clientId: string; scopes?: string[] };

const PENDING_KEY = 'suprov.oidc.pending';

interface Pending {
  state: string;
  verifier: string;
  nonce: string;
  returnTo: string;
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export function randomString(bytes = 32, rand: (a: Uint8Array) => Uint8Array = (a) => crypto.getRandomValues(a)): string {
  return b64url(rand(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
}

export async function loadAuthConfig(f: typeof fetch = fetch): Promise<UiAuthConfig> {
  try {
    const res = await f('/auth-config', { cache: 'no-store' });
    if (!res.ok) return { mode: 'token' };
    const cfg = (await res.json()) as UiAuthConfig;
    return cfg.mode === 'oidc' && cfg.issuer && cfg.clientId ? cfg : { mode: 'token' };
  } catch {
    return { mode: 'token' };
  }
}

async function discover(issuer: string, f: typeof fetch): Promise<Discovery> {
  const res = await f(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error('identity provider unavailable');
  return (await res.json()) as Discovery;
}

const redirectUri = () => `${location.origin}/callback`;

/** Same-origin relative path or '/'. */
export function safeReturnPath(path: string | null | undefined): string {
  if (!path || !path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u001f]/.test(path)) return '/';
  return path;
}

export async function beginSignIn(cfg: Extract<UiAuthConfig, { mode: 'oidc' }>, opts: { fresh?: boolean; fetch?: typeof fetch } = {}): Promise<void> {
  const d = await discover(cfg.issuer, opts.fetch ?? fetch);
  const pending: Pending = { state: randomString(), verifier: randomString(48), nonce: randomString(), returnTo: safeReturnPath(location.pathname + location.search) };
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  const url = new URL(d.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: redirectUri(),
    scope: (cfg.scopes ?? ['openid', 'profile', 'email']).join(' '),
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: await pkceChallenge(pending.verifier),
    code_challenge_method: 'S256',
    ...(opts.fresh ? { prompt: 'login' } : {}),
  }).toString();
  location.assign(url.toString());
}

/** Completes the redirect at /callback. Returns the path to go back to. */
export async function completeSignIn(cfg: Extract<UiAuthConfig, { mode: 'oidc' }>, f: typeof fetch = fetch): Promise<string> {
  const params = new URLSearchParams(location.search);
  const raw = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  history.replaceState(null, '', '/');
  if (params.get('error')) throw new Error(params.get('error_description') ?? params.get('error') ?? 'sign-in failed');
  const pending = raw ? (JSON.parse(raw) as Pending) : undefined;
  const code = params.get('code');
  if (!pending || !code || params.get('state') !== pending.state) throw new Error('sign-in could not be verified; try again');
  const d = await discover(cfg.issuer, f);
  const res = await f(d.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), client_id: cfg.clientId, code_verifier: pending.verifier }),
  });
  if (!res.ok) throw new Error('sign-in failed');
  const tok = (await res.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error('sign-in failed');
  setToken(tok.access_token);
  return pending.returnTo;
}

export async function signOutUrl(cfg: Extract<UiAuthConfig, { mode: 'oidc' }>, f: typeof fetch = fetch): Promise<string> {
  try {
    const d = await discover(cfg.issuer, f);
    return d.end_session_endpoint ? `${d.end_session_endpoint}?${new URLSearchParams({ client_id: cfg.clientId, post_logout_redirect_uri: location.origin })}` : location.origin;
  } catch {
    return location.origin;
  }
}
