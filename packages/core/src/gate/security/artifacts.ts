import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Artifact } from '../../dispatch/protocol/types.js';

interface Stored extends Artifact {
  expiresAt: number;
}

/** HMAC-signed, expiring URLs for artifacts suprov serves itself (generated images, workflow outputs). */
export class UrlSigner {
  constructor(private readonly key: Buffer = randomBytes(32)) {}

  sign(id: string, exp: number): string {
    return createHmac('sha256', this.key).update(`${id}.${exp}`).digest('base64url');
  }

  verify(id: string, exp: number, sig: string, now: number): boolean {
    if (!Number.isFinite(exp) || exp < now) return false;
    const expected = Buffer.from(this.sign(id, exp));
    const got = Buffer.from(sig);
    return expected.length === got.length && timingSafeEqual(expected, got);
  }
}

/** Bounded in-memory artifact store with TTL; oldest entries are evicted when the byte budget is exceeded. */
export class ArtifactStore {
  private readonly items = new Map<string, Stored>();
  private bytes = 0;

  constructor(
    readonly signer: UrlSigner,
    private readonly opts: { ttlMs?: number; maxBytes?: number; clock?: () => number } = {},
  ) {}

  private now(): number {
    return (this.opts.clock ?? Date.now)();
  }

  put(a: Artifact): { id: string; expiresAt: number } {
    this.sweep();
    const id = randomUUID();
    const expiresAt = this.now() + (this.opts.ttlMs ?? 3_600_000);
    this.items.set(id, { ...a, expiresAt });
    this.bytes += a.data.length;
    const max = this.opts.maxBytes ?? 256 * 1024 * 1024;
    for (const [k, v] of this.items) {
      if (this.bytes <= max) break;
      this.items.delete(k);
      this.bytes -= v.data.length;
    }
    return { id, expiresAt };
  }

  /** Stores an artifact and returns a signed URL under `origin`. */
  publish(a: Artifact, origin: string): string {
    const { id, expiresAt } = this.put(a);
    const exp = Math.floor(expiresAt / 1000);
    return `${origin.replace(/\/+$/, '')}/artifacts/${id}?exp=${exp}&sig=${this.signer.sign(id, exp)}`;
  }

  /** Returns the artifact when the signature and expiry check out. */
  get(id: string, exp: number, sig: string): Artifact | undefined {
    if (!this.signer.verify(id, exp, sig, Math.floor(this.now() / 1000))) return undefined;
    const a = this.items.get(id);
    return a && a.expiresAt > this.now() ? a : undefined;
  }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.items) {
      if (v.expiresAt <= now) {
        this.items.delete(k);
        this.bytes -= v.data.length;
      }
    }
  }
}
