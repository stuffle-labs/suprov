import { describe, expect, it } from 'vitest';
import { ProviderSpec, type ModelSpec, type ProviderKey } from '../src/index.js';
import { offeredModels } from '../src/models/offered.js';

const p = ProviderSpec.parse({
  id: 'acme', displayName: 'Acme', baseUrl: 'https://acme.test/v1', apiStyle: 'openai', auth: { type: 'bearer' }, freeTier: 'daily',
  policy: { trainsOnFreeData: false, cardRequired: false, commercialUseAllowedOnFree: true }, status: 'verified',
});
const key = (id: string): ProviderKey => ({ id, providerId: 'acme', label: id, fields: {} }) as ProviderKey;
const m = (id: string, over: Partial<ModelSpec> = {}): ModelSpec => ({ id, capabilities: { chat: true }, ...over }) as ModelSpec;

describe('offered models', () => {
  it('merges keys; cooling down only when every key that offers it is; price and context when known', () => {
    const models: Record<string, ModelSpec[]> = {
      a: [m('chat-1', { contextWindow: 128000, pricing: { inputPerM: 0.1, outputPerM: 0.4 } }), m('img-1', { capabilities: {}, tags: ['text-in', 'image-out'] })],
      b: [m('chat-1')],
    };
    const cool = new Set(['a|chat-1', 'a|img-1']);
    const out = offeredModels({
      provider: p,
      keys: [key('a'), key('b')],
      modelsFor: (_p, k) => models[k.id]!,
      cooldown: (_pid, kid, model) => (cool.has(`${kid}|${model}`) ? { until: Date.UTC(2030, 0, 1), reason: '404 model not deployed' } : undefined),
    });
    expect(out.map((x) => x.id)).toEqual(['chat-1', 'img-1']);
    expect(out[0]).toMatchObject({ status: 'available', keys: ['a', 'b'], contextWindow: 128000, price: { unit: 'token', inputPerM: 0.1, outputPerM: 0.4 }, capabilities: ['chat'] });
    expect(out[1]).toMatchObject({ status: 'cooling-down', until: '2030-01-01T00:00:00.000Z', reason: '404 model not deployed', capabilities: ['image'], price: null });
  });
});
