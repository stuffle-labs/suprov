import type { AuthField, ProviderSpec } from './schema.js';

/** A field as both dashboards render it: everything the catalogue declares, defaults filled in. */
export interface FieldView {
  name: string;
  label: string;
  description?: string;
  required: boolean;
  default?: string;
  pattern?: string;
  patternHint?: string;
  example?: string;
  options?: string[];
}

export const MAX_FIELD_LENGTH = 512;

export function fieldView(f: AuthField): FieldView {
  return {
    name: f.name,
    label: f.label ?? f.name,
    description: f.description,
    // A field with a default is never required from the person adding the key.
    required: f.required && f.default === undefined,
    default: f.default,
    pattern: f.pattern,
    patternHint: f.patternHint,
    example: f['example'],
    options: f.options,
  };
}

/** Problem rules (data, not branches): the first that applies wins. */
const RULES: Array<{ when: (f: FieldView, v: string) => boolean; message: (f: FieldView) => string }> = [
  { when: (f, v) => !v && f.required, message: (f) => `${f.label} is required${f.description ? `: ${f.description}` : ''}` },
  { when: (_f, v) => v.length > MAX_FIELD_LENGTH, message: (f) => `${f.label} is longer than ${MAX_FIELD_LENGTH} characters` },
  { when: (f, v) => !!v && !!f.options?.length && !f.options.includes(v), message: (f) => `${f.label} must be one of ${f.options!.join(', ')}` },
  { when: (f, v) => !!v && !!f.pattern && !new RegExp(f.pattern).test(v), message: (f) => `${f.label} doesn’t look right${f.patternHint ? `: ${f.patternHint}` : ''}${f['example'] ? ` (like ${f['example']})` : ''}` },
];

/** Why a value is not acceptable for this field, or undefined when it is. Empty optional values are fine. */
export function validateExtraField(f: FieldView, raw: string | undefined): string | undefined {
  const v = (raw ?? '').trim();
  return RULES.find((r) => r.when(f, v))?.message(f);
}

/** Every field problem for a key's fields, by field name. */
export function fieldProblems(p: ProviderSpec, fields: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of p.auth.extraFields ?? []) {
    const problem = validateExtraField(fieldView(f), fields?.[f.name]);
    if (problem) out[f.name] = problem;
  }
  return out;
}
