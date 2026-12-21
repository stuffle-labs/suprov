import { ApiError, type Client } from './api';
import type { FieldView } from './types';

/** Mirrors core's KeyGuideView (GET /admin/api/key-guides). */
export type KeyGoalId = 'free-chat' | 'cheap-paid' | 'images' | 'speech' | 'video' | 'local';

export const KEY_GOALS: Array<{ id: KeyGoalId; label: string; blurb: string }> = [
  { id: 'free-chat', label: 'Free chat', blurb: 'Recurring free tiers and trial credit for chat models' },
  { id: 'cheap-paid', label: 'Cheap paid', blurb: 'Low-cost pay-as-you-go keys, spent only when free capacity is gone' },
  { id: 'images', label: 'Images', blurb: 'Image generation and editing' },
  { id: 'speech', label: 'Speech', blurb: 'Transcription and text-to-speech' },
  { id: 'video', label: 'Video', blurb: 'Video generation' },
  { id: 'local', label: 'Local', blurb: 'Runtimes on your own machine' },
];

/** The catalogue field (FieldView) plus where to find it. */
export interface KeyGuideField extends FieldView {
  where?: string;
}

export interface KeyGuide {
  id: string;
  displayName: string;
  freeTier: string;
  local: boolean;
  signupUrl?: string;
  keysUrl?: string;
  keyOptional: boolean;
  goals: KeyGoalId[];
  minutes: number;
  score: number;
  signup?: string;
  steps: string[];
  leastPrivilege: string[];
  fields: KeyGuideField[];
  training?: string;
  card?: string;
  freeTerms?: string;
  secretInput: 'paste' | 'file';
  secretHint?: string;
  badges: Array<{ id: string; label: string; good: boolean }>;
}

export async function fetchKeyGuides(client: Client): Promise<KeyGuide[]> {
  const res = await client.raw('/admin/api/key-guides');
  if (!res.ok) throw new ApiError(`key guides: ${res.status}`, res.status);
  return ((await res.json()) as { guides: KeyGuide[] }).guides;
}

/** A link the guide may render: https and one of the provider's catalogue URLs (never curated text). */
export function catalogueLink(g: Pick<KeyGuide, 'keysUrl' | 'signupUrl'>, which: 'keys' | 'signup'): string | undefined {
  const url = which === 'keys' ? g.keysUrl : g.signupUrl;
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Wizard progress kept in this browser: provider ids only, never a key. */
export interface GuideProgress {
  done: string[];
  skipped: string[];
}

const STORE = 'suprov.keyWizard';

export function loadProgress(storage: Storage | undefined = globalThis.localStorage): GuideProgress {
  try {
    const d = JSON.parse(storage?.getItem(STORE) ?? '{}') as Partial<GuideProgress>;
    const ids = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) : []);
    return { done: ids(d.done), skipped: ids(d.skipped) };
  } catch {
    return { done: [], skipped: [] };
  }
}

export function saveProgress(p: GuideProgress, storage: Storage | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(STORE, JSON.stringify({ done: p.done, skipped: p.skipped }));
  } catch {
    /* storage unavailable (private mode): progress lasts for this page only */
  }
}
