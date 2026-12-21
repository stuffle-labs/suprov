import type { CapacityEngine } from '../../capacity/engine.js';
import type { Target } from './types.js';

type HeaderLike = Headers | Record<string, string | string[] | undefined>;

/**
 * Reserves predicted capacity on a target before dispatch and settles it with actual usage afterwards.
 * Reserved tokens count against headroom checks for concurrent requests until settled or released.
 */
export interface Reservation {
  /** Called when an attempt is dispatched to a target. */
  reserve(t: Target, estTokens: number): void;
  /** The attempt failed: release the token reservation (the request slot stays counted). */
  release(t: Target): void;
  /** The operation completed on `t`: replace the reservation with actual usage. */
  settle(t: Target, tokens: number, headers?: HeaderLike): void;
  /** Releases anything still held (aborted operation). */
  dispose(): void;
}

export class CapacityReservation implements Reservation {
  private readonly held = new Map<string, { t: Target; tokens: number }>();

  constructor(private readonly capacity: CapacityEngine) {}

  private key(t: Target): string {
    return `${t.provider.id}|${t.key.id}|${t.model.id}`;
  }

  reserve(t: Target, estTokens: number): void {
    this.capacity.recordAttempt(t.provider, t.key, t.model.id);
    this.capacity.reserveTokens(t.provider, t.key, t.model.id, estTokens);
    this.held.set(this.key(t), { t, tokens: estTokens });
  }

  release(t: Target): void {
    const h = this.held.get(this.key(t));
    if (!h) return;
    this.capacity.releaseTokens(t.provider, t.key, t.model.id, h.tokens);
    this.held.delete(this.key(t));
  }

  settle(t: Target, tokens: number, headers?: HeaderLike): void {
    this.release(t);
    this.capacity.recordSuccess(t.provider, t.key, t.model.id, headers, tokens);
  }

  dispose(): void {
    for (const { t } of [...this.held.values()]) this.release(t);
  }
}
