import { describe, expect, it } from 'vitest';
import { composeDecorators } from '../src/dispatch/protocol/decorators.js';
import { PROTOCOL_PRESETS } from '../src/dispatch/protocol/presets.js';
import type { ProtocolContext } from '../src/dispatch/protocol/types.js';

const azure = composeDecorators(PROTOCOL_PRESETS['azure-openai']!.quirks!);
const ctx = {} as ProtocolContext;

describe('azure-openai request quirks', () => {
  it('sends max_completion_tokens instead of max_tokens, which current deployments reject', () => {
    expect(azure({ model: 'm', max_tokens: 20 }, ctx)).toEqual({ model: 'm', max_completion_tokens: 20 });
  });
  it('keeps an explicit max_completion_tokens when both are sent', () => {
    expect(azure({ model: 'm', max_tokens: 20, max_completion_tokens: 50 }, ctx)).toEqual({ model: 'm', max_completion_tokens: 50 });
  });
});
