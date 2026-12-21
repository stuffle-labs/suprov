# Architecture

suprov has one rule: **every call goes through a single gate**. The gate does the cross-cutting work once —
logging, policy, token counting, capacity reservation, pricing, accounting, audit — and then hands the call to a
**strategy tree** that picks a modality handler, a routing target and a provider protocol. Behaviour varies by
*capability* and *configuration*; nothing in the core branches on a provider's identity.

```mermaid
flowchart TD
  HTTP["HTTP /v1 handlers<br/>parse → Operation → gw.execute → render"] --> GATE
  subgraph GATE["Gate (gate/)"]
    direction TB
    S1[RequestIdStage] --> S2[AuthContextStage] --> S3[AuditLogStage] --> S4[ErrorNormalizationStage]
    S4 --> S5[PolicyStage] --> S5b["edition stages<br/>(EditionHooksStage, AbuseGuard…)"] --> S6[AccountingStage]
    S6 --> S7[InputSafetyStage] --> S8[TokenCountStage] --> S9[PricingStage] --> S10[QuotaReservationStage] --> S11[DispatchStage]
  end
  S11 --> L1
  subgraph L1["Level 1 — ModalityHandler (Map&lt;OperationKind, handler&gt;)"]
    H1[Chat] & H2[ChatStream] & H3[Embeddings] & H4[ImageGeneration] & H5[ImageEdit] & H6[Transcription] & H7[Speech] & H8[Workflow]
  end
  L1 --> L2
  subgraph L2["Level 2 — Router (dispatch/routing)"]
    R1[CandidateSource] --> R2["ProviderMatchers + CapabilityMatchers<br/>(tags, privacy, context window)"] --> R3["Scorer = Σ weighted ScoreFactors"] --> R4["execute: fallback loop + reservation"]
  end
  L2 --> L3
  subgraph L3["Level 3 — Protocol (dispatch/protocol), built by ProtocolFactory from YAML"]
    P1[AuthStrategy] & P2[EndpointResolver] & P3["OperationCodecs<br/>(request/response mappers)"] & P4[StreamDecoder] & P5[ToolCallCodec] & P6[QuotaSignalReader] & P7[ErrorClassifier]
  end
  L3 --> UP[(Upstream providers, ComfyUI, …)]
```

## The gate

`Operation` (`gate/operation.ts`) is the typed envelope every entry point builds:

```ts
{ id, kind, principal, claims, requestedModel, payload, requirements: { tags, privacy, sessionId }, context: { client, signal, origin, uploads, urls, bytes } }
```

`kind` is one of `chat`, `chat-stream`, `embeddings`, `image-generation`, `image-edit`, `audio-transcription`,
`speech`, `models`, `workflow`, `workflow-status`. HTTP handlers (`server/v1.ts`) are three lines each: build the
operation (`server/operations.ts`), `gw.execute(op)`, render (`server/render.ts`). An architecture test
(`test/architecture.test.ts`) fails the build if a route module imports the router, a protocol or a handler, or
calls anything but `gw.execute`. Programmatic callers use `buildOperation(kind, payload)`.

`Gate.execute` runs an onion of `GateStage { name; run(ctx, next) }`. Outer stages see the final state of inner
ones, so audit and accounting record refusals as well as successes. For streams and background workflow runs,
`execute` resolves as soon as dispatch has a response; post-stages keep running and settle when
`result.completion` resolves (tokens come from streamed usage, or are estimated from streamed text).

| Stage | Responsibility |
|---|---|
| `RequestIdStage` | Starts the decision trace. |
| `AuthContextStage` | Requires the principal attached by HTTP auth. |
| `AuditLogStage` | One redacted structured log line + `Telemetry` event with the full trace. |
| `ErrorNormalizationStage` | Every failure becomes a `GateError`; records status and latency. |
| `PolicyStage` | Privacy floor, deployment-required tags, model allowlist. |
| edition stages | `EditionPlugin.gateStages()`; legacy `onRequest`/`onResponse` are adapted by `EditionHooksStage`. |
| `AccountingStage` | Usage, cost, attempts and prediction misses to the `Store`. |
| `InputSafetyStage` | Per-modality size caps, magic-byte upload sniffing, SSRF checks, workflow allowlist. |
| `TokenCountStage` | `TokenCounter` per operation kind (tokens; images × megapixels; audio seconds; characters). |
| `PricingStage` | `cost.estimated` after routing, `cost.actual` after completion (`PricingStrategy` per unit). |
| `QuotaReservationStage` | Reserves predicted tokens on each attempt, settles with measured usage, releases on failure. |
| `DispatchStage` | `handlers.get(kind).handle(ctx)`. |

The composition root is `gate/composition.ts` (`composeGate`); it is the only place stages are listed.

## Extension points

Every extension point is a registry (`Map`) keyed by a configuration value. Adding behaviour means registering
an object; no existing code gains a branch.

| Extension point | Interface | Registry / selection |
|---|---|---|
| Gate stage | `GateStage` | `EditionPlugin.gateStages()` → `gate.insert(stage, { after })` |
| Token counting | `TokenCounter`, `Tokenizer` | `defaultTokenCounters(tokenizer)`: `Map<OperationKind, TokenCounter>` |
| Pricing | `PricingStrategy` | `PricingEngine` by `pricing.unit` (or the unit implied by the price fields) |
| Modality | `ModalityHandler` | `modalityHandlers()`: `Map<OperationKind, ModalityHandler>` |
| Routing filters | `ProviderMatcher`, `CapabilityMatcher` | `RouterDeps.providerMatchers / capabilityMatchers` (ordered lists) |
| Scoring | `ScoreFactor` | `Scorer(factors)`, weighted by `routing.weights[factor.weight]` |
| Virtual models | `VirtualModelDef` (data) | built-in table + `virtualModels` in config |
| Auth | `AuthStrategy` | `AuthRegistry` by `auth.type` / `protocol.auth` |
| Endpoints | `EndpointResolver` | preset URL templates + `quirks.urls` |
| Wire format | `OperationCodec<op>` | `CodecRegistry` by id; preset `operations` + `protocol.operations` |
| Stream framing | `StreamDecoder` | `StreamDecoderRegistry` (`sse`, `ndjson`, `bedrock-eventstream`) |
| Tool calling | `ToolCallCodec` | `ToolCodecRegistry` (`openai`, `anthropic`, `gemini`, `cohere`, `bedrock`) |
| Quota signals | `QuotaSignalReader` | `QuotaReaderRegistry` (`ratelimit-headers`, `google-rpc`, `comfy-queue`) |
| Errors | `ErrorClassifier` | `ErrorClassifierRegistry` (`http-status`, `aws`) |
| Async jobs | `JobProfile` (data + small functions) | wrapped by the single `AsyncJobCodec` polling loop |
| Workflows | `WorkflowEngine` | engine-backed codecs (`comfyui-workflow`, `comfyui-image`, …) |
| Request quirks | YAML `quirks:` | `composeDecorators(quirks)` (drop / rename / inject fields) |

### Capability tags

Every model has tags from a controlled vocabulary (`catalogue/schema.ts`): modalities (`text-in`, `image-out`,
`audio-in`, `video-out`, `embedding-out`, …), features (`tools`, `vision`, `reasoning`, `img2img`,
`transcription`, `tts`, …) and traits (`fast`, `cheap`, `free`, `local`, `private`, `open-weights`).
`modelTags(model, provider)` (`catalogue/tags.ts`) is the single source: declared `tags`, or tags derived from the
legacy `capabilities` flags, plus traits from catalogue facts. Routing matches on tags only:

- each operation demands tags (`OPERATION_TAGS`: image generation needs `image-out`, transcription needs
  `transcription`, …);
- chat requests add `tools` / `vision` when the request uses them;
- callers add `x-suprov-require: tools,vision`;
- virtual models (`auto:image`, `auto:vision`, `auto:transcribe`, `auto:tts`, …) are rows in a table with
  `require`, `exclude`, `privacy`, `freeOnly`, weight multipliers.

**What "free" means** is one predicate, `isFreeModel(provider, model)` (`catalogue/free.ts`), used by routing
(`freeOnly`, `allowPaid`, `denyPaid`), scoring, the `free` tag and pricing. A model is free when a hint says
`free: true`; otherwise when the provider's tier recurs (`daily`, `weekly`, `monthly`, `self-host`), the provider
does not set `freeModels: hinted`, and no known price is above zero. Aggregators whose free pool is a subset
(OpenRouter, Kilo: `*:free`) set `freeModels: hinted`, so every other model they list is paid.

## Model discovery (no static model lists)

The catalogue describes providers only. A provider's models are whatever its API lists for each key:

- **Discovery strategy.** Each protocol has a model-listing codec (`dispatch/protocol/codecs/listing.ts`):
  `openai-models`, `cohere-models`, `cloudflare-models`, `bedrock-models`, `watsonx-models`, `deepgram-models`,
  `vertex-publisher-models`. Each one is a data-only `ListingShape` saying where the entries are, which field is
  the id, and which facts (kind, context window) the entry reports. A YAML `discovery:` overrides the protocol
  default. `discovery: none` marks APIs without a listing (the credential is still checked). A
  `TieredListingCodec` tries several endpoints in order and reports what the one that answered means
  (`foundry-deployments`: Azure AI Foundry project deployments with `chat_completion` true when the key has a
  `project` field → data-plane `/openai/deployments` → the `/models` catalogue). Only "not found"/client answers
  fall through to the next tier; an auth failure is conclusive. A `CuratedListingCodec` serves APIs whose
  listing refuses the key's credential type (`vertex-curated`: Vertex AI with an API key cannot list publisher
  models): the provider's exact-id `modelHints` are the listing, validated with a free `countTokens` call.
- **Field defaults.** An `auth.extraFields` entry may carry a `default` (Vertex `location: global`), used in URL
  templates when the key leaves the field empty.
- **When.** Discovery runs when a key is added or tested, at start-up, every `modelDiscovery.refreshHours`
  (default 6, ±10% jitter) and on `POST /admin/api/keys/:id/discover`. It never runs on the request path.
  `models/discovery.ts` persists the last result per key in the store (`models:<provider>|<key>`), so a restart
  keeps it. A failed refresh keeps the last good list. A key whose discovery never succeeded offers **no
  models**, and the dashboard shows the error.
- **Enrichment.** `models/describe.ts` builds each discovered id's spec in this order: inference from the id
  (`catalogue/infer.ts`) → facts the listing reported → the provider's `modelHints`. A hint matches an exact id
  or a glob (`*:free`, `aura-2*`) and carries pricing, limits, tags or capabilities taken from provider docs.
  **Hints never create models.** The schema rejects `models:` / `discoverModels:` so static lists cannot creep
  back.
- **Operator-configured ids.** For `discovery: none` providers (AssemblyAI, Replicate, fal, ComfyUI),
  the operator lists model ids. Either put them in the key's comma-separated `models` field (the dashboard key
  form shows it for these providers), or set `providerModels: { <providerId>: [ids] }` in `config.json`. This is
  user configuration, not catalogue data.
- **Configured ids win.** When a key (or `providerModels`) configures model ids, those ids are the key's whole
  universe on any provider; discovery still runs, but only to enrich them (context length, pricing). A provider
  whose listing is a catalogue rather than what a key can call (`listing: catalogue`, e.g. Azure AI Foundry, which
  lists hundreds of undeployed models) offers nothing until the key's `models` field names its deployments; the key
  reports `needs-models` in the admin view and `suprov doctor`. A tiered strategy's report wins: a Foundry key whose
  project deployments were listed is `discovered`, not `needs-models`.
- **Model routes.** `modelRoutes` in a provider YAML sends models matching a glob through another API style on the
  same key (`Protocol.forModel`): Claude deployments on Foundry use the Anthropic Messages API at
  `/anthropic/v1/messages` with `x-api-key`, the rest of the resource stays on `/openai/v1`.
- **Failure memory.** A (provider, key, model) that answers 404 (model/deployment not found) leaves routing for
  `routing.notFoundCooldownSec` (default 1800, 0 disables); a success or a rediscovery of the key clears it
  (`HealthTracker` cooldown rules + the router's `cooldown` matcher). A 402, or any 4xx whose body says the
  credits/balance are depleted, is classified `quota`: the key is out until a credits probe or the next reset, and
  shows "credits depleted".
- **Workflow templates** (ComfyUI) are operator configuration and appear as models of workflow-engine providers.

The router, the capacity engine (`limitScope: model`), the admin API and the UI all read this one model universe
(`Router.modelsFor`), with the same code path for every provider.

## Availability and credit probes

Every (provider, key) runs a small state machine (`capacity/availability.ts`). Transitions are a strategy table keyed
by event; each state carries `since`, `until`, `reason` and `source` (`credits-api`, `headers`, `429-body`, `probe`,
`response`), and the table plus a 24 h timeline is persisted in the store, so a restart keeps it.

| State | Entered on | Leaves on |
|---|---|---|
| `available` | success, credits back, recovery probe | any failure below |
| `degraded` | a 5xx / timeout / network error | a success; the 3rd failure in a row opens the circuit |
| `failing` | 3 server errors in a row (circuit open) | half-open trial after `until` (30 s doubling to 15 min); a success |
| `rate-limited` | 429 whose reset (retry-after, `x-ratelimit-reset-*`, Gemini RetryInfo) is ≤ 1 h away | the reset time |
| `exhausted` | 429 with a reset > 1 h away, or a 402 with a known refill | the reset time, or a credits probe with a balance |
| `suspended-unknown` | 429/402 that says nothing about when | probes with backoff 1 m → 2 m → … 6 h; a credits balance or a successful call |
| `auth-failed` | 401 | a successful key test or recovery probe (re-probed every 6 h) |

The router skips keys that are not routable (the `availability` check runs after the capacity prediction), and the
poller wakes each such key just after its `until`, so a provider comes back without waiting for traffic. Probes run
only in the background, never on the request path. Probe types (`probe.type` in the provider YAML):

- `credits-api`: GET `probe.endpoint` (key fields fill `{placeholders}`; `probe.lookup` fetches a missing one, e.g.
  Deepgram's project id) and parse it with a registered parser (`capacity/probes.ts`: `openrouter-key`,
  `deepseek-balance`, `fal-billing`, `zenmux-payg-balance`, `deepgram-balances`, `deepinfra-me`, `hyperbolic-credits`,
  `hf-whoami`, `moonshot-balance`, `siliconflow-user-info`, `vercel-credits`). A zero balance suspends the key; a
  positive one restores it.
- `chat`: one token to `probe.model` (a glob over the key's models), for providers that send rate-limit headers on
  completions only (Groq, Cerebras).
- `headers` / `models-list`: harvest a models listing (opt-in micro-probe, `poller.microProbe`); a failing or
  auth-failed key always gets this as its recovery probe.
- `ledger`: nothing published; the ledger plus 429 parsing decide.

## How to add a provider with zero code

If the provider speaks a wire format suprov already has, a YAML file is enough. Drop it in
`~/.suprov/providers/` (or `providers/` in the repo):

```yaml
id: acme
displayName: Acme AI
baseUrl: https://api.acme.example/{region}/v1
apiStyle: openai            # picks the preset: auth, endpoints, codecs, stream decoder, tool codec
auth:
  type: header
  header: x-acme-key
  extraFields:
    - name: region
      required: true
freeTier: daily
freeModels: hinted          # only hinted `free: true` models are free (omit when every unpriced model is)
limits: { rpm: 30, rpd: 1000 }
quirks:
  dropFields: [logit_bias, parallel_tool_calls]   # fields Acme rejects
  streamUsage: false                              # no stream_options.include_usage
  urls:
    images: "{base}/generate/image"               # non-standard path for one endpoint
  extraHeaders: { x-acme-client: suprov }
protocol:
  operations:
    image-generation: hf-inference-image          # reuse another codec for one operation
# No model list: models are discovered live from GET {base}/models for each key.
# Hints only enrich discovered ids with facts from the provider's docs.
modelHints:
  - match: "*-paint*"
    tags: [text-in, image-out]
    pricing: { unit: image, perImage: 0.01 }
  - match: "*:free"
    free: true
probe: { type: headers }
policy: { trainsOnFreeData: false, cardRequired: false, commercialUseAllowedOnFree: true }
```

Available building blocks:

- `apiStyle`: `openai`, `gemini`, `anthropic`, `cohere`, `cloudflare`, `azure-openai`, `bedrock`, `vertex`,
  `watsonx`, `deepgram`, `assemblyai`, `replicate`, `fal`, `comfyui`.
- `protocol.auth`: `bearer`, `header`, `query`, `none`, `azure-api-key`, `aws-sigv4`,
  `google-service-account`, `iam-token-exchange` (with `protocol.authOptions`, e.g. `tokenUrl`, `service`).
- `protocol.stream`: `sse`, `ndjson`, `bedrock-eventstream`.
- `protocol.quota`, `protocol.errors`, `protocol.operations` (any codec id from `CodecRegistry`).
- `quirks`: `dropFields`, `renameFields`, `injectFields` (values may use `{keyField}`), `urls` (templates with
  `{base}`, `{base-N}`, `{model}`, `{model-raw}`, `{keyField}`), `query`, `extraHeaders`, `streamUsage`,
  `modelIdTransform`, `modelTemplate`.
- Credentials beyond the secret go in key fields (`auth.extraFields`), e.g. `accessKeyId`/`region` for SigV4,
  `project`/`region` for Vertex, `projectId` for watsonx. They are stored with the key and never logged.

## How to add a new protocol part

Suppose a provider streams a new framing and has its own chat body shape.

1. **Stream framing** — implement `StreamDecoder` (`decode(body) → AsyncIterable<StreamEvent>`) and register it:
   `gateway.protocols.streams.register(new MyDecoder())`. Select it with `protocol.stream: my-framing`.
2. **Wire format** — implement `OperationCodec<'chat'>` (and `'chat-stream'`). A codec receives `ProtocolParts`
   (transport, stream decoder, tool codec, decorators) and maps OpenAI ⇄ native; it never sends HTTP itself —
   `parts.transport.json(endpoint, ctx, { body })` handles auth, endpoints, timeouts and error classification.
   Use table-driven event maps (see `codecs/anthropic.ts`) instead of `switch`.
   Register: `gateway.protocols.codecs.register(new MyChatCodec())`.
3. **Tool calls** — if the tool format is new, implement `ToolCallCodec` (encode tools/calls/results, decode
   calls/results; keep parallel calls ordered) and register it in `protocols.tools`.
4. **Auth** — implement `AuthStrategy.apply(req, ctx)` (it sees the final URL, headers and body, so signing
   schemes work) and register it in `protocols.auth`.
5. **Preset (optional)** — if many providers share the format, add an `apiStyle` preset with
   `protocols.registerPreset('my-style', { endpoints, stream, tools, quota, errors, operations })` (and add the
   style to `ApiStyle` in the schema for built-ins). Otherwise point providers at the parts with `protocol:`.

Nothing in the gate, the handlers or the router changes: they ask a protocol `supports(op)` and call
`run(op, request, ctx)`.

## Agentic operations

The gateway is a pass-through for tool calls: it translates tool definitions, calls and results between wire
formats (`ToolCallCodec`) but never executes tools. The seam for server-side agent loops is the `workflow`
operation:

- `WorkflowHandler` routes `kind: 'workflow'` to any provider whose protocol supports `workflow`, and returns
  artifacts (inline or as signed URLs), synchronously or as a background run with status polling.
- A protocol's `workflow` codec delegates to a `WorkflowEngine` (`run(template, inputs, uploads, ctx, parts)`).
  ComfyUI is the first engine (`dispatch/workflow/comfy.ts`).

A future tool-execution loop would be another engine: a `ToolLoopEngine` whose templates name a model plus an
allowlisted tool set, which runs chat turns through `gateway.execute(buildOperation('chat', …))` (so each turn
is gated, priced and audited on its own) and executes tool calls in a sandbox between turns. It would be
registered as a codec (`tool-loop-workflow`) and exposed by a provider YAML with `apiStyle` / `protocol.operations`
pointing at it. The gate, handlers and router stay untouched.

## Model gate (per provider)

Each provider instance can carry a model gate: `allowlist` (only the listed model ids or globs may be called;
models the provider adds later are refused) or `denylist` (all but the listed ones). It is enforced in
`Transport.send`, the one HTTP path every upstream request takes, so nothing can bypass it: routing, `auto:*`,
aliases, fallback, stall retries, explicit `provider/model` ids, background probes, key tests or test buttons. The
router also drops gated targets from every plan. A refused call never leaves the gateway (non-retryable 403
before any network I/O). An unreadable gate fails closed. The gate is per provider: the same model through
another provider is unaffected.

- Public edition: the dashboard's provider card → Models has a switch per model and the gate mode
  (`PATCH /admin/api/providers/:id {"modelGate": …}`, stored in provider settings, logged).
- Internal edition: the gate comes only from the signed policy, `providers.modelGates.<providerId>`, edited in
  Mission Control (Models → Providers → a provider's model list) and published as an audited revision. Backoffice
  provider writes answer 405.

## Security in the gate

- **Size limits** per modality (`gate.maxBytes`, `gate.maxUploadBytes`; the HTTP body limit applies the same
  per-route caps before parsing).
- **Upload sniffing**: uploads must match an image/audio magic-byte signature; declared content types are ignored.
- **SSRF**: caller-supplied URLs must be http(s), carry no credentials and must not resolve to private,
  loopback, link-local (cloud metadata) or reserved ranges. Local/LAN upstreams are reachable only through
  configured keys.
- **Signed output URLs**: HMAC-SHA256 over id + expiry with a per-process key; constant-time verification.
- **Secret redaction**: the audit line passes through `redact()`; credentials live only in the key store
  (encrypted) or the edition's secret source and are attached by `AuthStrategy` at send time.
- **Workflow allowlist**: only configured templates run; caller graphs are refused unless
  `gate.allowCustomWorkflows`; templates accept only declared parameters.
