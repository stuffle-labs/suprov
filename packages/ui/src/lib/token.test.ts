import { beforeEach, describe, expect, it } from 'vitest';
import { consumeTokenFragment, getToken, TOKEN_KEY } from './token';

describe('token fragment', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('stores a #token= fragment in sessionStorage and strips it from the URL', () => {
    window.history.replaceState(null, '', '/providers?x=1#token=spv_abcdef123456');
    expect(consumeTokenFragment()).toBe('spv_abcdef123456');
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('spv_abcdef123456');
    expect(localStorage.length).toBe(0);
    expect(window.location.hash).toBe('');
    expect(window.location.pathname + window.location.search).toBe('/providers?x=1');
  });

  it('keeps other fragment params and decodes the token', () => {
    window.history.replaceState(null, '', '/#tab=keys&token=spv%2Babc_123456');
    expect(consumeTokenFragment()).toBe('spv+abc_123456');
    expect(window.location.hash).toBe('#tab=keys');
  });

  it('ignores URLs without a token fragment', () => {
    window.history.replaceState(null, '', '/routing#section');
    expect(consumeTokenFragment()).toBeUndefined();
    expect(window.location.hash).toBe('#section');
    expect(getToken()).toBeUndefined();
  });

  it('strips but rejects an implausible token', () => {
    window.history.replaceState(null, '', '/#token=a%20b');
    expect(consumeTokenFragment()).toBeUndefined();
    expect(window.location.hash).toBe('');
    expect(getToken()).toBeUndefined();
  });
});
