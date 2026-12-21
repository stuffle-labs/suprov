import { createHash } from 'node:crypto';

interface Entry {
  token: string;
  expiresAt: number;
}

/**
 * Caches short-lived access tokens obtained by exchanging a long-lived credential. Keys are hashed so the
 * credential never sits in memory as a map key; concurrent misses share one in-flight exchange.
 */
export class TokenCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();

  constructor(private readonly skewMs = 60_000) {}

  static keyFor(...parts: string[]): string {
    return createHash('sha256').update(parts.join('\u0000')).digest('hex');
  }

  async get(cacheKey: string, now: number, fetchToken: () => Promise<Entry>): Promise<string> {
    const hit = this.entries.get(cacheKey);
    if (hit && hit.expiresAt - this.skewMs > now) return hit.token;
    let p = this.inflight.get(cacheKey);
    if (!p) {
      p = fetchToken().finally(() => this.inflight.delete(cacheKey));
      this.inflight.set(cacheKey, p);
    }
    const e = await p;
    this.entries.set(cacheKey, e);
    return e.token;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
