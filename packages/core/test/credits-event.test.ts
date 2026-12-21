import { describe, expect, it } from 'vitest';
import { creditsEvent } from '../src/gateway.js';

describe('credits snapshot → availability', () => {
  it('a free-tier key with $0 balance but free requests left stays available', () => {
    expect(creditsEvent({ remainingCredits: 0, remainingRequests: 20, isFreeTier: true }).kind).toBe('credits-available');
  });
  it('a free-tier key with no free requests left is depleted until the reset', () => {
    expect(creditsEvent({ remainingCredits: 0, remainingRequests: 0, isFreeTier: true, resetAt: 123 })).toMatchObject({ kind: 'credits-depleted', until: 123 });
  });
  it('a paid key with no credits is depleted; one with credits is available', () => {
    expect(creditsEvent({ remainingCredits: 0, isFreeTier: false }).kind).toBe('credits-depleted');
    expect(creditsEvent({ remainingCredits: 4.2, isFreeTier: false }).kind).toBe('credits-available');
  });
  it('a key reporting both stays usable while either allowance remains, and unknowns never deplete', () => {
    expect(creditsEvent({ remainingCredits: 0, remainingRequests: 5, isFreeTier: false }).kind).toBe('credits-available');
    expect(creditsEvent({}).kind).toBe('credits-available');
  });
});

import { RoutingPolicy } from '../src/config.js';
describe('routing aliases', () => {
  it('built-in aliases survive a saved config that only lists its own', () => {
    const p = RoutingPolicy.parse({ aliases: { mine: 'auto' } });
    expect(p.aliases).toMatchObject({ mine: 'auto', luna: 'auto:free-fast', free: 'auto:free' });
  });
  it('a saved alias may override a built-in', () => {
    expect(RoutingPolicy.parse({ aliases: { luna: 'auto:fast' } }).aliases.luna).toBe('auto:fast');
  });
});
