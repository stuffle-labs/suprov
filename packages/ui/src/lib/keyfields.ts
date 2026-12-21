import type { FieldView, KeyTestStage, OfferedModel, ProviderView } from './types';

/**
 * Client copy of core's field rules (catalogue/fields.ts) for instant feedback; the gateway checks again on save.
 * Patterns come from the catalogue (anchored, bounded, no nested quantifiers), so testing them stays linear-time.
 */
export function fieldProblem(f: FieldView, raw: string | undefined): string | undefined {
  const v = (raw ?? '').trim();
  if (!v) return f.required ? `${f.label} is required` : undefined;
  if (v.length > 512) return `${f.label} is longer than 512 characters`;
  if (f.options?.length && !f.options.includes(v)) return `${f.label} must be one of ${f.options.join(', ')}`;
  if (f.pattern && !new RegExp(f.pattern).test(v)) return `${f.label} doesn’t look right${f.patternHint ? `: ${f.patternHint}` : ''}`;
  return undefined;
}

/** The other catalogue entries of a provider's family (its surfaces), in order; just the provider when it has none. */
export function surfacesOf(p: ProviderView, all: readonly ProviderView[]): ProviderView[] {
  if (!p.family) return [p];
  return all.filter((x) => x.family?.id === p.family!.id).sort((a, b) => a.family!.order - b.family!.order);
}

/** Step names for a key test result. */
export const STAGE_LABEL: Record<KeyTestStage, string> = {
  ok: 'Key works',
  fields: 'Fields need fixing',
  auth: 'Key refused',
  project: 'Project or account not set up',
  listing: 'Key works, models not listed',
  quota: 'No credits or quota left',
  'rate-limit': 'Rate limited right now',
  network: 'Provider not reachable',
  upstream: 'Provider error',
};

/** The ordered checks a test makes, and which ones a stage means passed. */
export const TEST_STEPS = [
  { id: 'reach', label: 'Reach the provider', failedAt: ['network'] },
  { id: 'auth', label: 'Key accepted', failedAt: ['auth'] },
  { id: 'project', label: 'Project / account', failedAt: ['project', 'quota'] },
  { id: 'listing', label: 'Models listed', failedAt: ['listing', 'rate-limit', 'upstream'] },
] as const satisfies ReadonlyArray<{ id: string; label: string; failedAt: readonly KeyTestStage[] }>;

/** Per step: passed, failed or not reached, for a test that ended at `stage`. */
export function stepStates(stage: KeyTestStage | undefined): Array<'ok' | 'bad' | 'skip'> {
  const at = TEST_STEPS.findIndex((s) => (s.failedAt as readonly string[]).includes(stage ?? ''));
  return TEST_STEPS.map((_, i) => (at < 0 ? 'ok' : i < at ? 'ok' : i === at ? 'bad' : 'skip'));
}

export function contextText(n: number | null): string {
  if (!n) return '—';
  return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
}

export function priceText(m: OfferedModel): string {
  if (m.free) return 'Free';
  const p = m.price;
  if (!p) return 'Paid';
  if (p.inputPerM !== undefined || p.outputPerM !== undefined) return `$${p.inputPerM ?? '–'} / $${p.outputPerM ?? '–'} per 1M`;
  const [k, v] = Object.entries(p).find(([key]) => key !== 'unit') ?? [];
  const unit: Record<string, string> = { perImage: 'image', perSecond: 'second', perMChars: '1M chars', perRequest: 'request' };
  return k ? `$${v} per ${unit[k] ?? k}` : 'Paid';
}

/** Filters a model list by a query over id, display name and capabilities. */
export function filterModels(models: readonly OfferedModel[], q: string): OfferedModel[] {
  const t = q.trim().toLowerCase();
  if (!t) return [...models];
  return models.filter((m) => [m.id, m.displayName ?? '', ...m.capabilities].some((s) => s.toLowerCase().includes(t)));
}
