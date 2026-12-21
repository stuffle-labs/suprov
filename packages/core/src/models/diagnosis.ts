import type { ProviderSpec } from '../catalogue/schema.js';
import type { FailureKind, UpstreamError } from '../dispatch/protocol/types.js';

/** Which step of a key test failed (or `ok`): what the person should fix. */
export type KeyTestStage = 'ok' | 'fields' | 'auth' | 'project' | 'listing' | 'quota' | 'rate-limit' | 'network' | 'upstream';

export interface Diagnosis {
  stage: KeyTestStage;
  /** One sentence: what to do next. Never contains the key or upstream bodies. */
  hint: string;
}

/** Upstream text that means "the key is fine but the project/account behind it isn't set up" (Google, IBM, Azure…). */
const PROJECT_TEXT = /\bproject\b|SERVICE_DISABLED|has not been used in project|is disabled|API_KEY_SERVICE_BLOCKED|billing|not (been )?enabled|consumer_invalid|resource.{0,20}not found|deployment.{0,20}not found|account.{0,20}not found/i;
const AUTH_TEXT = /api[ _-]?key[^.]{0,30}(not valid|invalid|expired)|invalid[ _-](api[ _-])?key|unauthori[sz]ed|incorrect api key|authentication|API_KEY_INVALID|invalid token|token.{0,20}(expired|invalid)/i;

const surfaceNote = (p: ProviderSpec) => (p.family ? ` If this key belongs to another ${p.family.label} surface, add it there instead (this one is ${p.family.surface}).` : '');
const fieldNames = (p: ProviderSpec) => (p.auth.extraFields ?? []).map((f) => f.label ?? f.name).join(', ');

/** Failure → stage and hint (data, not branches; the first match wins). */
const kindIn = (...kinds: FailureKind[]) => (e: UpstreamError) => kinds.includes(e.kind);

const FAILURES: Array<{ when: (e: UpstreamError) => boolean; stage: KeyTestStage; hint: (p: ProviderSpec, e: UpstreamError) => string }> = [
  { when: kindIn('network', 'timeout'), stage: 'network', hint: (p) => `${p.displayName} could not be reached. Check the base URL${fieldNames(p) ? ` and ${fieldNames(p)}` : ''}, then test again.` },
  { when: kindIn('quota'), stage: 'quota', hint: (p) => `The key works but its ${p.displayName} account has no credits or quota left. Top up or wait for the reset, then press Test.` },
  { when: kindIn('rate_limit'), stage: 'rate-limit', hint: () => 'The key was accepted but is rate limited right now. suprov keeps it and retries later.' },
  {
    when: (e) => (e.status === 403 || e.status === 404 || e.status === 400) && PROJECT_TEXT.test(e.message),
    stage: 'project',
    hint: (p) => `The key was recognised, but the project or account behind it is not set up for this API (wrong project id, API not enabled, or billing off).${fieldNames(p) ? ` Check ${fieldNames(p)}.` : ''}${surfaceNote(p)}`,
  },
  { when: (e) => kindIn('auth')(e) || AUTH_TEXT.test(e.message), stage: 'auth', hint: (p) => `${p.displayName} refused the key itself. Copy it again from the provider’s keys page (no spaces), or create a new one.${surfaceNote(p)}` },
  { when: kindIn('not_supported'), stage: 'listing', hint: (p) => `The models list of ${p.displayName} is not available to this key, so suprov can’t verify it yet. Add model ids under Advanced if the API cannot list them.${surfaceNote(p)}` },
  { when: () => true, stage: 'upstream', hint: (p) => `${p.displayName} answered with an error. Check the fields and test again; if it persists, the provider may be down.` },
];

export function diagnoseFailure(p: ProviderSpec, e: UpstreamError): Diagnosis {
  const f = FAILURES.find((x) => x.when(e))!;
  return { stage: f.stage, hint: f.hint(p, e) };
}

/** A key the API accepted: `ok`, unless it lists no models the key can call. */
export function diagnoseSuccess(p: ProviderSpec, modelsFound: number, needsModels: boolean): Diagnosis {
  if (needsModels) return { stage: 'listing', hint: 'The key works, but this API lists a catalogue rather than what the key can call: add your deployment names under Advanced → Model ids.' };
  if (modelsFound === 0) return { stage: 'listing', hint: `The key works but ${p.displayName} listed no models for it.${fieldNames(p) ? ` Check ${fieldNames(p)}.` : ''}${surfaceNote(p)}` };
  return { stage: 'ok', hint: `Ready: suprov can route to ${modelsFound} model${modelsFound === 1 ? '' : 's'} with this key.` };
}
