import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { fieldView, validateExtraField, type FieldView } from './fields.js';
import { isLocalProvider, type FreeTier, type ProviderSpec } from './schema.js';

/**
 * Key-procurement guides: hand-curated steps per provider (`providers/guides/*.yaml`) joined with the catalogue.
 * Every URL a guide shows comes from the catalogue (`signupUrl`, `keysUrl`); curated text may not carry URLs, so
 * a guide can never send someone to a page the catalogue does not list.
 */

export const KEY_GOALS = [
  { id: 'free-chat', label: 'Free chat', blurb: 'Recurring free tiers and trial credit for chat models' },
  { id: 'cheap-paid', label: 'Cheap paid', blurb: 'Low-cost pay-as-you-go keys, spent only when free capacity is gone' },
  { id: 'images', label: 'Images', blurb: 'Image generation and editing' },
  { id: 'speech', label: 'Speech', blurb: 'Transcription (speech-to-text) and text-to-speech' },
  { id: 'video', label: 'Video', blurb: 'Video generation' },
  { id: 'local', label: 'Local', blurb: 'Runtimes on your own machine: no key, no quota, fully private' },
] as const;
export const KeyGoal = z.enum(KEY_GOALS.map((g) => g.id) as [KeyGoalId, ...KeyGoalId[]]);
export type KeyGoalId = (typeof KEY_GOALS)[number]['id'];

const NO_URL = /\bhttps?:\/\/|\bwww\./i;
const text = z.string().min(1).max(600).refine((s) => !NO_URL.test(s), { message: 'curated guide text must not contain URLs; links come from the catalogue (signupUrl / keysUrl)' });

/** Where a person finds a catalogue extra field. Its format rules (pattern, example) live on the catalogue field. */
export const KeyGuideField = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
  where: text,
});

export const KeyGuideEntry = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  goals: z.array(KeyGoal).min(1),
  /** Minutes a first-timer needs from sign-up to a pasted key. */
  minutes: z.number().int().min(1).max(120),
  /** Free capacity on a 0–10 scale; defaults from the catalogue's free tier. */
  capacity: z.number().min(0).max(10).optional(),
  signup: text.optional(),
  steps: z.array(text).min(1),
  leastPrivilege: z.array(text).default([]),
  fields: z.array(KeyGuideField).default([]),
  training: text.optional(),
  card: text.optional(),
  freeTerms: text.optional(),
  /** `file`: the secret is a multi-line credential (e.g. a service-account JSON) read from a local file path. */
  secretInput: z.enum(['paste', 'file']).default('paste'),
  secretHint: text.optional(),
});
export type KeyGuideEntry = z.infer<typeof KeyGuideEntry>;

const GuideFile = z.object({ guides: z.array(KeyGuideEntry) });

export interface KeyGuideIssue {
  file: string;
  message: string;
}

/** The guides directory shipped next to the provider catalogue. */
export function guidesDirOf(providersDir: string): string {
  return join(providersDir, 'guides');
}

export function parseKeyGuides(yamlText: string, file = '<inline>'): KeyGuideEntry[] {
  const res = GuideFile.safeParse(YAML.parse(yamlText));
  if (!res.success) throw new Error(`${file}: ${res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  return res.data.guides;
}

/** Loads curated guides from each directory in order; later directories override earlier ones by id. */
export function loadKeyGuides(dirs: string[]): { guides: Map<string, KeyGuideEntry>; issues: KeyGuideIssue[] } {
  const guides = new Map<string, KeyGuideEntry>();
  const issues: KeyGuideIssue[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const seen = new Set<string>();
    for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      const file = join(dir, f);
      try {
        for (const g of parseKeyGuides(readFileSync(file, 'utf8'), file)) {
          if (seen.has(g.id)) issues.push({ file, message: `duplicate guide ${g.id}` });
          seen.add(g.id);
          guides.set(g.id, g);
        }
      } catch (err) {
        issues.push({ file, message: (err as Error).message.replace(`${file}: `, "") });
      }
    }
  }
  return { guides, issues };
}

/** The catalogue field (format rules, label) plus the guide's help on where to find it. */
export interface KeyGuideFieldView extends FieldView {
  where?: string;
}

export interface KeyGuideBadge {
  id: 'no-card' | 'card' | 'no-training' | 'training' | 'commercial' | 'non-commercial';
  label: string;
  good: boolean;
}

/** A provider's guide as shown by the CLI wizard, the dashboard and the generated docs. */
export interface KeyGuideView {
  id: string;
  displayName: string;
  freeTier: FreeTier;
  local: boolean;
  /** From the catalogue only. */
  signupUrl?: string;
  keysUrl?: string;
  keyOptional: boolean;
  goals: KeyGoalId[];
  minutes: number;
  capacity: number;
  /** Free capacity per minute of effort (the ranking key). */
  score: number;
  signup?: string;
  steps: string[];
  leastPrivilege: string[];
  fields: KeyGuideFieldView[];
  training?: string;
  card?: string;
  freeTerms?: string;
  secretInput: 'paste' | 'file';
  secretHint?: string;
  badges: KeyGuideBadge[];
  /** Policy flags as cited by the catalogue (`unknown` unless a source is listed). */
  policy: ProviderSpec['policy'];
  /** Cited numeric limits, e.g. "30 req/min" (empty when the catalogue cites none). */
  limits: string[];
  limitsNote?: string;
  status: ProviderSpec['status'];
  curated: boolean;
}

const LIMIT_LABELS: Array<[keyof ProviderSpec['limits'], (n: number) => string]> = [
  ['rpm', (n) => `${n} req/min`],
  ['rpd', (n) => `${n} req/day`],
  ['tpm', (n) => `${n} tok/min`],
  ['tpd', (n) => `${n} tok/day`],
  ['neuronsPerDay', (n) => `${n} neurons/day`],
  ['weeklyTokens', (n) => `${n} tok/week`],
  ['monthlyRequests', (n) => `${n} req/month`],
  ['monthlyTokens', (n) => `${n} tok/month`],
  ['monthlyCreditsUsd', (n) => `$${n}/month credit`],
  ['trialCreditsUsd', (n) => `$${n} trial credit`],
  ['trialTokens', (n) => `${n} trial tokens`],
  ['paidPlanMonthlyCreditsUsd', (n) => `$${n}/month on the paid plan`],
];

export function limitLines(l: ProviderSpec['limits']): string[] {
  return LIMIT_LABELS.flatMap(([k, f]) => (typeof l[k] === 'number' ? [f(l[k] as number)] : []));
}

const TIER_CAPACITY: Record<FreeTier, number> = { daily: 9, weekly: 7, monthly: 6, trial: 3, 'self-host': 5, none: 1 };

export function policyBadges(policy: ProviderSpec['policy']): KeyGuideBadge[] {
  const out: KeyGuideBadge[] = [];
  if (policy.cardRequired === false) out.push({ id: 'no-card', label: 'no card', good: true });
  if (policy.cardRequired === true) out.push({ id: 'card', label: 'card required', good: false });
  if (policy.trainsOnFreeData === false) out.push({ id: 'no-training', label: 'no training', good: true });
  if (policy.trainsOnFreeData === true) out.push({ id: 'training', label: 'trains on free data', good: false });
  if (policy.commercialUseAllowedOnFree === true) out.push({ id: 'commercial', label: 'commercial OK', good: true });
  if (policy.commercialUseAllowedOnFree === false) out.push({ id: 'non-commercial', label: 'non-commercial', good: false });
  return out;
}

/** The generic guide used for a catalogued provider that has no curated entry (still catalogue-only URLs). */
function fallbackEntry(spec: ProviderSpec): KeyGuideEntry {
  const local = isLocalProvider(spec);
  return {
    id: spec.id,
    goals: local ? ['local'] : spec.freeTier === 'none' ? ['cheap-paid'] : ['free-chat'],
    minutes: local ? 10 : 5,
    steps: local ? ['Install and start the runtime; suprov discovers it on its default port.'] : ['Sign in on the keys page.', 'Create an API key and copy it once.'],
    leastPrivilege: [],
    fields: [],
    secretInput: 'paste',
  };
}

export function buildKeyGuide(spec: ProviderSpec, curated?: KeyGuideEntry): KeyGuideView {
  const g = curated ?? fallbackEntry(spec);
  const where = new Map(g.fields.map((f) => [f.name, f]));
  const capacity = g.capacity ?? TIER_CAPACITY[spec.freeTier];
  return {
    id: spec.id,
    displayName: spec.displayName,
    freeTier: spec.freeTier,
    local: isLocalProvider(spec),
    signupUrl: spec.signupUrl,
    keysUrl: spec.keysUrl,
    keyOptional: spec.auth.type === 'none' || !!spec.auth.optional,
    goals: g.goals,
    minutes: g.minutes,
    capacity,
    score: Math.round((capacity / g.minutes) * 100) / 100,
    signup: g.signup,
    steps: g.steps,
    leastPrivilege: g.leastPrivilege,
    fields: (spec.auth.extraFields ?? []).map((f) => ({ ...fieldView(f), where: where.get(f.name)?.where })),
    training: g.training,
    card: g.card,
    freeTerms: g.freeTerms,
    secretInput: g.secretInput,
    secretHint: g.secretHint,
    badges: policyBadges(spec.policy),
    policy: spec.policy,
    limits: limitLines(spec.limits),
    limitsNote: spec.limits.note,
    status: spec.status,
    curated: !!curated,
  };
}

/** Every catalogued provider's guide, best free capacity per minute of effort first. */
export function buildKeyGuides(providers: Iterable<ProviderSpec>, curated: Map<string, KeyGuideEntry>): KeyGuideView[] {
  return [...providers]
    .filter((p) => p.status !== 'retired')
    .map((p) => buildKeyGuide(p, curated.get(p.id)))
    .sort((a, b) => b.score - a.score || a.minutes - b.minutes || a.displayName.localeCompare(b.displayName));
}

/** Checks a value against a guide field: the catalogue's field rules (one schema for every surface). */
export function validateGuideField(f: KeyGuideFieldView, value: string): string | undefined {
  return validateExtraField(f, value);
}

/** Checks a pasted secret's shape without inspecting its content beyond length and whitespace. */
export function validatePastedSecret(value: string, optional: boolean): string | undefined {
  const v = value.trim();
  if (!v) return optional ? undefined : 'paste the key (or choose skip)';
  if (v.length < 8) return 'that is too short to be an API key';
  if (v.length > 8192) return 'that is too long to be an API key';
  if (/\s/.test(v)) return 'the key contains spaces or line breaks; copy just the key';
  return undefined;
}
