// The local access token lives in sessionStorage only: it disappears with the tab and is never persisted.
export const TOKEN_KEY = 'suprov.token';

/** Token-shaped: printable, no whitespace, sane length. The server is the real judge. */
export function isPlausibleToken(t: string): boolean {
  return /^[\x21-\x7e]{8,512}$/.test(t);
}

/**
 * Reads a one-time `#token=…` link fragment (printed by `suprov start`), stores it, and strips it from
 * the address bar so it does not linger in history or screenshots. Other fragment params are kept.
 * Returns the token taken from the fragment, if any.
 */
export function consumeTokenFragment(loc: Location = window.location, hist: History = window.history, store: Storage = sessionStorage): string | undefined {
  const hash = loc.hash.replace(/^#/, '');
  if (!hash) return undefined;
  const params = new URLSearchParams(hash);
  const token = params.get('token');
  if (token === null) return undefined;
  params.delete('token');
  const rest = params.toString();
  hist.replaceState(hist.state, '', loc.pathname + loc.search + (rest ? `#${rest}` : ''));
  const t = token.trim();
  if (!isPlausibleToken(t)) return undefined;
  store.setItem(TOKEN_KEY, t);
  return t;
}

export function getToken(store: Storage = sessionStorage): string | undefined {
  return store.getItem(TOKEN_KEY) ?? undefined;
}

export function setToken(token: string, store: Storage = sessionStorage): void {
  store.setItem(TOKEN_KEY, token.trim());
}

export function clearToken(store: Storage = sessionStorage): void {
  store.removeItem(TOKEN_KEY);
}
