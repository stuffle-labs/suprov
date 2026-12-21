import { z } from 'zod';

export const ApiStyle = z.enum([
  'openai',
  'gemini',
  'vertex-apikey',
  'openai-video',
  'anthropic',
  'cohere',
  'cloudflare',
  'bedrock',
  'vertex',
  'azure-openai',
  'watsonx',
  'deepgram',
  'assemblyai',
  'replicate',
  'fal',
  'comfyui',
  'native',
]);
export type ApiStyle = z.infer<typeof ApiStyle>;

export const FreeTier = z.enum(['daily', 'weekly', 'monthly', 'trial', 'self-host', 'none']);
export type FreeTier = z.infer<typeof FreeTier>;

export const ProviderStatus = z.enum(['verified', 'partial', 'unverified', 'experimental', 'retired']);
export type ProviderStatus = z.infer<typeof ProviderStatus>;

export const TriState = z.union([z.boolean(), z.literal('unknown')]);
export type TriState = z.infer<typeof TriState>;

/**
 * A field pattern: anchored, length-bounded and free of nested quantifiers, so checking a value stays linear-time.
 * Patterns are catalogue data (operator-reviewed); they are only ever tested against a value, never executed.
 */
export const FieldPattern = z
  .string()
  .max(160)
  .refine((s) => s.startsWith('^') && s.endsWith('$'), { message: 'field patterns must be anchored (^…$)' })
  .refine((s) => !/\([^)]*[+*][^)]*\)[+*{]/.test(s), { message: 'nested quantifiers are not allowed in field patterns' })
  .refine((s) => {
    try {
      new RegExp(s);
      return true;
    } catch {
      return false;
    }
  }, { message: 'invalid regular expression' });

export const AuthField = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
  /** Human label for forms (defaults to the name). */
  label: z.string().max(80).optional(),
  description: z.string().optional(),
  required: z.boolean().default(true),
  /** Value used when the key does not set the field (e.g. a location defaulting to `global`). */
  default: z.string().optional(),
  /** What a valid value looks like (see FieldPattern). */
  pattern: FieldPattern.optional(),
  /** Shown when the value does not match `pattern`, e.g. "a GCP project id: 6–30 lowercase letters, digits or hyphens". */
  patternHint: z.string().max(200).optional(),
  /** A made-up example value for the placeholder. */
  example: z.string().max(120).optional(),
  /** Allowed values (a choice list instead of free text). */
  options: z.array(z.string().min(1).max(80)).max(50).optional(),
});
export type AuthField = z.infer<typeof AuthField>;

export const AuthDescriptor = z.object({
  /** bearer → `Authorization: Bearer <key>`; header → `<header>: [scheme ]<key>`; query → `?<param>=<key>`; none. */
  type: z.enum(['bearer', 'header', 'query', 'none']),
  header: z.string().optional(),
  scheme: z.string().optional(),
  queryParam: z.string().optional(),
  /** Anonymous use is allowed (key optional). */
  optional: z.boolean().optional(),
  staticHeaders: z.record(z.string(), z.string()).optional(),
  /** Extra per-key fields substituted into `{placeholders}` in baseUrl, e.g. accountId. */
  extraFields: z.array(AuthField).optional(),
  description: z.string().optional(),
  notes: z.string().optional(),
});
export type AuthDescriptor = z.infer<typeof AuthDescriptor>;

const nonneg = z.number().nonnegative();

export const Limits = z
  .object({
    rps: nonneg.optional(),
    rpm: nonneg.optional(),
    rph: nonneg.optional(),
    rpd: nonneg.optional(),
    tpm: nonneg.optional(),
    tpd: nonneg.optional(),
    monthlyRequests: nonneg.optional(),
    monthlyTokens: nonneg.optional(),
    monthlyCreditsUsd: nonneg.optional(),
    monthlyWindow: z.enum(['calendar', 'rolling-30d']).optional(),
    weeklyTokens: nonneg.optional(),
    neuronsPerDay: nonneg.optional(),
    trialCreditsUsd: nonneg.optional(),
    trialTokens: nonneg.optional(),
    trialTokensPerModel: nonneg.optional(),
    trialValidityDays: nonneg.optional(),
    paidPlanMonthlyCreditsUsd: nonneg.optional(),
    concurrency: nonneg.optional(),
    contextWindow: nonneg.optional(),
    note: z.string().optional(),
    /** Where the numbers come from (provider docs URL). Required in the shipped catalogue for any numeric limit. */
    source: z.string().url().optional(),
    /** Date (YYYY-MM-DD) the numbers were last checked against `source`. */
    verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .strict();
export type Limits = z.infer<typeof Limits>;

export const Capabilities = z
  .object({
    chat: z.boolean().optional(),
    tools: z.boolean().optional(),
    vision: z.boolean().optional(),
    embeddings: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    rerank: z.boolean().optional(),
    audio: z.boolean().optional(),
  })
  .strict();
export type Capabilities = z.infer<typeof Capabilities>;

/** Controlled capability vocabulary. Routing matches on these tags, never on provider or model identity. */
export const MODALITY_TAGS = ['text-in', 'text-out', 'image-in', 'image-out', 'audio-in', 'audio-out', 'video-in', 'video-out', 'embedding-out'] as const;
export const FEATURE_TAGS = [
  'tools', 'parallel-tools', 'json-mode', 'structured-output', 'reasoning', 'streaming', 'system-prompt', 'long-context', 'vision',
  'image-edit', 'inpainting', 'controlnet', 'img2img', 'upscale', 'transcription', 'tts', 'rerank',
] as const;
export const TRAIT_TAGS = ['fast', 'cheap', 'free', 'local', 'private', 'open-weights'] as const;
export const Tag = z.enum([...MODALITY_TAGS, ...FEATURE_TAGS, ...TRAIT_TAGS]);
export type Tag = z.infer<typeof Tag>;

/** How a model is billed. `token` is the default for text models. */
export const PricingUnit = z.enum(['token', 'image', 'second', 'character', 'request', 'credit']);
export type PricingUnit = z.infer<typeof PricingUnit>;

export const ModelPricing = z
  .object({
    unit: PricingUnit.optional(),
    /** USD per 1M input / output tokens. */
    inputPerM: nonneg.optional(),
    outputPerM: nonneg.optional(),
    perImage: nonneg.optional(),
    /** USD per second of audio/video processed or generated. */
    perSecond: nonneg.optional(),
    /** USD per 1M characters (speech synthesis). */
    perMChars: nonneg.optional(),
    perRequest: nonneg.optional(),
    creditsPerRequest: nonneg.optional(),
    usdPerCredit: nonneg.optional(),
  })
  .strict();
export type ModelPricing = z.infer<typeof ModelPricing>;

export const ModelSpec = z.object({
  id: z.string().min(1),
  displayName: z.string().optional(),
  capabilities: Capabilities.prefault({ chat: true }),
  /** Capability tags. When absent they are derived from `capabilities` (see catalogue/tags.ts). */
  tags: z.array(Tag).optional(),
  /** True when `tags` were filled in by the catalogue script from the model id rather than verified. */
  tagsInferred: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /** 1 = small/fast, 2 = mid, 3 = frontier-class. */
  qualityTier: z.number().int().min(1).max(3).optional(),
  limits: Limits.optional(),
  /** Price when used beyond the free tier (for cost accounting and "saved" reporting). */
  pricing: ModelPricing.optional(),
  free: z.boolean().optional(),
});
export type ModelSpec = z.infer<typeof ModelSpec>;

/**
 * Metadata overlay for models that live discovery returned. `match` is an exact id or a glob (`*`, `?`,
 * case-insensitive). Hints never create models: they only enrich ids a provider actually listed (or the
 * operator configured). All matching hints apply in declaration order, later ones overriding earlier ones.
 */
export const ModelHint = z
  .object({
    match: z.string().min(1),
    displayName: z.string().optional(),
    capabilities: Capabilities.optional(),
    tags: z.array(Tag).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    qualityTier: z.number().int().min(1).max(3).optional(),
    limits: Limits.optional(),
    pricing: ModelPricing.optional(),
    free: z.boolean().optional(),
    /** Where the data came from (provider docs URL). Required in the shipped catalogue for prices and limits. */
    source: z.string().url().optional(),
    /** Date (YYYY-MM-DD) the data was last checked against `source`. */
    verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .strict();
export type ModelHint = z.infer<typeof ModelHint>;
export type ModelHintInput = z.input<typeof ModelHint>;

export const ProbeSpec = z.object({
  /**
   * credits-api: GET `endpoint` and parse with `parser`; headers / models-list: harvest a models listing (micro-probe);
   * chat: a 1-token chat on `model` to read rate-limit headers that only completions carry; ledger: nothing to poll.
   */
  type: z.enum(['credits-api', 'headers', 'ledger', 'models-list', 'queue', 'chat']),
  /** May use `{field}` placeholders from the key's fields (see `lookup` for fields the API can tell). */
  endpoint: z.string().url().optional(),
  /** chat probes: the model id (exact or `*` glob over discovered ids) to send one token to. */
  model: z.string().optional(),
  /** Fills a missing endpoint placeholder from another GET, e.g. Deepgram's project id from /v1/projects. */
  lookup: z
    .object({ field: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/), endpoint: z.string().url(), path: z.string().regex(/^[A-Za-z0-9_.]+$/) })
    .strict()
    .optional(),
  headers: z.array(z.string()).optional(),
  /** Id of a registered credits/usage parser (see capacity/probes.ts). */
  parser: z.string().optional(),
  note: z.string().optional(),
});
export type ProbeSpec = z.infer<typeof ProbeSpec>;

export const PolicyFlags = z.object({
  trainsOnFreeData: TriState.default('unknown'),
  cardRequired: TriState.default('unknown'),
  commercialUseAllowedOnFree: TriState.default('unknown'),
  /** Provider page(s) stating the flags. Required in the shipped catalogue for any flag that is not `unknown`. */
  source: z.union([z.string().url(), z.array(z.string().url()).min(1)]).optional(),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type PolicyFlags = z.infer<typeof PolicyFlags>;

/**
 * Declarative deviations from a protocol's wire format, consumed by mapper decorators.
 * URL templates accept `{base}`, `{base-N}` (base with N trailing path segments removed), `{model}`
 * and `{<keyField>}` placeholders.
 */
export const Quirks = z
  .object({
    dropFields: z.array(z.string()).optional(),
    /** Request `stream_options.include_usage` on streams (default true). */
    streamUsage: z.boolean().optional(),
    /** Rename request fields, e.g. `{ model: model_id }`. */
    renameFields: z.record(z.string(), z.string()).optional(),
    /** Add request fields; string values may use `{<keyField>}` placeholders. */
    injectFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    /** Endpoint URL templates by endpoint name (chat, chat-stream, embeddings, models, images, …). */
    urls: z.record(z.string(), z.string()).optional(),
    /** Static query parameters appended to every request. */
    query: z.record(z.string(), z.string()).optional(),
    extraHeaders: z.record(z.string(), z.string()).optional(),
    /** Named transforms applied to listed model ids (see dispatch/protocol/models.ts). */
    modelIdTransform: z.string().optional(),
    /** Template for the upstream model id, e.g. `google/{model}`. */
    modelTemplate: z.string().optional(),
  })
  .strict();
export type Quirks = z.infer<typeof Quirks>;

/** Overrides the parts a protocol is composed from (see docs/architecture.md). */
export const ProtocolOverrides = z
  .object({
    auth: z.string().optional(),
    /** Options for the auth strategy, e.g. `{ tokenUrl }` for token exchange, `{ service }` for SigV4. */
    authOptions: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    stream: z.string().optional(),
    quota: z.array(z.string()).optional(),
    errors: z.string().optional(),
    /** Operation codec ids by operation, e.g. `{ image-generation: hf-inference-image }`. */
    operations: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type ProtocolOverrides = z.infer<typeof ProtocolOverrides>;

/**
 * A model-scoped wire format: models whose id matches `match` (exact id or glob) are served through another
 * API style on the same credential, e.g. Claude deployments on Azure AI Foundry answer the Anthropic Messages
 * API while the rest of the resource speaks OpenAI. Discovery always uses the provider's own protocol.
 */
export const ModelRoute = z
  .object({
    match: z.string().min(1),
    apiStyle: ApiStyle,
    quirks: Quirks.optional(),
    protocol: ProtocolOverrides.optional(),
  })
  .strict();
export type ModelRoute = z.infer<typeof ModelRoute>;

/** A ComfyUI API-format workflow template with a parameter map. */
export const WorkflowParam = z.object({ node: z.string(), field: z.string() });
export const WorkflowTemplate = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
  description: z.string().optional(),
  tags: z.array(Tag).default(['text-in', 'image-out']),
  /** Parameter name (prompt, negative_prompt, seed, width, height, steps, image, …) → node input. */
  params: z.record(z.string(), WorkflowParam).prefault({}),
  defaults: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).prefault({}),
  /** ComfyUI API-format graph. */
  workflow: z.record(z.string(), z.unknown()),
});
export type WorkflowTemplate = z.infer<typeof WorkflowTemplate>;

export const ProviderSpec = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    displayName: z.string().min(1),
    baseUrl: z.string().min(1),
    apiStyle: ApiStyle,
    auth: AuthDescriptor,
    freeTier: FreeTier,
    /**
     * Which models the free tier covers: `tier` (default) = every model without a listed price above zero;
     * `hinted` = only models a `modelHints` entry marks `free: true` (aggregators whose free pool is e.g. `*:free`).
     */
    freeModels: z.enum(['tier', 'hinted']).optional(),
    limits: Limits.prefault({}),
    /** Whether published limits apply per model (`model`) or per key/account (`key`). */
    limitScope: z.enum(['key', 'model']).default('key'),
    /** IANA zone whose midnight resets daily quotas (default UTC). */
    resetTimezone: z.string().default('UTC'),
    /** Rejected: the catalogue describes providers only; models come from live discovery. */
    models: z.undefined({ error: 'static model lists are not allowed: models are discovered live from the provider; use modelHints to enrich them' }).optional(),
    discoverModels: z.undefined({ error: 'removed: every provider discovers its models live (see `discovery`)' }).optional(),
    /**
     * How the model universe is discovered: a model-listing codec id (`openai-models`, `cohere-models`,
     * `cloudflare-models`, `bedrock-models`, `watsonx-models`, `deepgram-models`, `vertex-publisher-models`),
     * or `none` when the API has no listing (the operator configures model ids). Defaults to the protocol's.
     */
    discovery: z.string().regex(/^[a-z][a-z0-9-]*$/).optional(),
    /**
     * What the model listing means: `callable` (default) = the models the key can call; `catalogue` = every model
     * the platform knows, mostly not deployed for the key (e.g. Azure AI Foundry). A catalogue listing never feeds
     * routing: the key's `models` field (deployment names) is its universe, and the key reports `needs-models` until set.
     * A tiered discovery strategy may report which kind of listing it actually obtained; that report wins.
     */
    listing: z.enum(['callable', 'catalogue']).default('callable'),
    /** Metadata overlays for discovered models (never creates models). */
    modelHints: z.array(ModelHint).optional(),
    /** Routing priority (-10..10) when the operator has not set one, e.g. a metered provider to spend last. */
    defaultPriority: z.number().int().min(-10).max(10).optional(),
    /** Models served through another API style on the same key (first match wins). */
    modelRoutes: z.array(ModelRoute).optional(),
    local: z.object({ defaultPort: z.number().int().positive() }).optional(),
    quirks: Quirks.optional(),
    protocol: ProtocolOverrides.optional(),
    /** Workflow templates served by a workflow-engine protocol (e.g. ComfyUI). */
    workflows: z.array(WorkflowTemplate).optional(),
    probe: ProbeSpec.prefault({ type: 'ledger' }),
    policy: PolicyFlags.prefault({}),
    status: ProviderStatus.default('unverified'),
    signupUrl: z.string().optional(),
    keysUrl: z.string().optional(),
    notes: z.string().optional(),
    /**
     * Several catalogue entries for one vendor's different API surfaces (Google: AI Studio vs Vertex). Dashboards
     * group them under one name and show a surface chooser with each entry's `summary`.
     */
    family: z
      .object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
        label: z.string().min(1).max(60),
        /** This entry's surface, as the chooser names it. */
        surface: z.string().min(1).max(60),
        /** When to pick this surface, in a sentence or two. */
        summary: z.string().min(1).max(400),
        /** Display order inside the family (lower first). */
        order: z.number().int().min(0).max(99).default(0),
      })
      .strict()
      .optional(),
  })
  .superRefine((p, ctx) => {
    const placeholders = [...p.baseUrl.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]);
    const fields = new Set((p.auth.extraFields ?? []).map((f) => f.name));
    for (const ph of placeholders) {
      if (!fields.has(ph)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: `placeholder {${ph}} has no matching auth.extraFields entry` });
      }
    }
    if (!placeholders.length && !/^https?:\/\//.test(p.baseUrl)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: 'baseUrl must be http(s)' });
    }
    if (p.auth.type === 'header' && !p.auth.header) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['auth', 'header'], message: 'header auth requires auth.header' });
    }
    const matches = new Set<string>();
    for (const h of p.modelHints ?? []) {
      if (matches.has(h.match)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['modelHints'], message: `duplicate hint ${h.match}` });
      matches.add(h.match);
    }
  });
export type ProviderSpec = z.infer<typeof ProviderSpec>;
export type ProviderSpecInput = z.input<typeof ProviderSpec>;

export function isLocalProvider(p: ProviderSpec): boolean {
  return p.freeTier === 'self-host' || !!p.local;
}
