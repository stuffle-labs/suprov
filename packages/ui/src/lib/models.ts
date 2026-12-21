import type { ProviderView } from './types';

export interface ModelSummary {
  /** Short value (e.g. the model count or a dash). */
  value: string;
  /** Human sentence explaining where the models come from. */
  text: string;
}

const plural = (n: number) => `${n} model${n === 1 ? '' : 's'}`;

/**
 * What the dashboard says about a provider's models. Models only exist once live discovery ran for a key,
 * so the first matching rule wins: no key → invite one; nothing discovered → show why; else the count.
 */
const RULES: Array<{ when: (p: ProviderView) => boolean; summary: (p: ProviderView) => ModelSummary }> = [
  { when: (p) => !p.configured, summary: () => ({ value: '—', text: 'Add a key to discover models' }) },
  {
    when: (p) => p.listing === 'catalogue' && p.modelCount === 0,
    summary: () => ({ value: '—', text: "Listing is a catalogue — add your deployment names to the key's model ids" }),
  },
  {
    when: (p) => p.discovery === 'none' && p.modelCount === 0,
    summary: () => ({ value: '—', text: 'No model listing — add model ids to the key' }),
  },
  {
    when: (p) => p.modelCount === 0,
    summary: (p) => {
      const err = p.modelDiscovery.find((d) => d.error)?.error;
      return { value: '—', text: err ? `Not yet discovered: ${err}` : 'Not yet discovered' };
    },
  },
  { when: () => true, summary: (p) => ({ value: String(p.modelCount), text: plural(p.modelCount) }) },
];

export function modelSummary(p: ProviderView): ModelSummary {
  return RULES.find((r) => r.when(p))!.summary(p);
}
