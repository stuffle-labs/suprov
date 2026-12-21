# suprov

**A local, OpenAI-compatible AI gateway that checks provider capacity before it makes a call.**

suprov sits between your tools and the many free and paid model providers: Groq, Gemini, OpenRouter, Cloudflare Workers AI, SambaNova, Cohere, your local Ollama, and others. Point any OpenAI-compatible client at `http://127.0.0.1:8787/v1` and use `model: "auto"`. suprov sends each request to a provider that has headroom.

Most routers find out a provider is out of quota by calling it and getting a 429. suprov keeps a running prediction of how much each key has left and sends requests only where they will fit. Fallback after a failure still exists, but only as a safety net, and each one is counted as a **prediction miss** so you can see how accurate the predictions are.

> Use your own keys, within each provider's terms. suprov is a personal gateway. Do not use it to pool, share or resell access.

Guides: [getting provider keys](docs/keys/README.md) · [run AI tools on free tiers in three minutes](docs/free-tier-stack.md) · [provider free tiers and data policy](docs/providers.md) · [architecture and extension points](docs/architecture.md) · [ComfyUI](docs/comfyui.md)

## Quick start

suprov runs on your machine only (loopback). It is not published to npm: clone it and run it.

```bash
git clone https://github.com/stuffle-labs/suprov && cd suprov
npm install          # prints the next commands
./suprov init        # pick providers, paste keys, validate them live, see the quota each key unlocks
./suprov start       # serves http://127.0.0.1:8787 and the dashboard (builds itself on first run)
```

`./suprov` runs the CLI from the clone: no global install or `npm link` needed. The same commands work as
`npm run suprov -- <command>` (and `npm start`, `npm run -s token`), or `npx suprov <command>` inside the folder. If you
want a bare `suprov` on your PATH, `npm link -w suprov` is optional; the examples below write `suprov` for short.

`init` and `start` print what a client needs:

```
Base URL:     http://127.0.0.1:8787/v1
API key:      spv_…            (the local access token, generated on first run)
Model:        auto             (or auto:fast, auto:reasoning, auto:private, auto:free)
```

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $(./suprov token | awk '/API key/{print $3}')" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

### Docker

```bash
docker compose up -d                 # publishes 127.0.0.1:8787 only
docker compose exec suprov node packages/cli/dist/index.js token
```

## Architecture

Every call — chat, streaming chat, embeddings, image generation and edits, transcription, speech, model listing
and workflow runs — goes through **one gate** (`gateway.execute(operation)`). The gate is a pipeline of
single-responsibility stages that log, enforce policy, count tokens, reserve capacity, price and account for the
call. After the gate a strategy tree picks a modality handler, a capacity-aware routing target, and a provider
protocol composed from small parts declared in the provider's YAML.

```mermaid
flowchart LR
  C[Client] --> H["/v1 handler<br/>parse → Operation"]
  H --> G
  subgraph G[Gate]
    direction TB
    a[request id · auth · audit · errors] --> b[policy · edition stages] --> c[accounting · input safety] --> d[token count · pricing · quota reservation] --> e[dispatch]
  end
  e --> M{"ModalityHandler<br/>by operation kind"}
  M --> R["Router<br/>tags · privacy · headroom · score"]
  R --> P["Protocol<br/>auth · endpoints · codecs · stream · tools · quota · errors"]
  P --> U[(Providers / ComfyUI)]
```

Details, every extension point, and how to add a provider with only YAML: [docs/architecture.md](docs/architecture.md).

## How capacity prediction works

suprov tracks a `CapacityState` for every (provider, key, model): remaining requests, tokens and credits; when the window and the day reset; and a confidence level (`reported`, `inferred` or `stale`). The state comes from four sources:

1. **Credit APIs.** suprov polls the provider's usage endpoint, for example OpenRouter's `GET /api/v1/key`. Parsers are pluggable: `registerProbeParser(id, fn)`.
2. **Response headers.** suprov reads the rate-limit headers that come back on every response:
   - `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`, including the `-day` and `-minute` suffix variants
   - `anthropic-ratelimit-*`
   - `retry-after` and `retry-after-ms`
   - Cohere trial-call headers and ModelScope headers
3. **A local ledger.** It starts from the published free-tier limits in `providers/*.yaml` and counts requests and tokens per sliding minute and hour, per day, and per month. Days reset at each provider's own midnight; for Gemini that is midnight Pacific.
   - When a 429 arrives, suprov marks the key exhausted until the reset or the `retry-after` time.
   - It also lowers its estimate of that limit to what was actually achieved.
4. **An optional micro-probe.** This calls the provider's models list. It is off by default.

A background poller keeps the state fresh. It never runs on the request path, and it adapts its interval to how much headroom a key has left:

| Headroom | Interval |
|---|---|
| Above 50% | every 15 minutes |
| Below 10% | every 2 minutes |
| Exhausted | right after the known reset |

The poller adds jitter and caps how many probes run at once. All state is stored in SQLite, so a restart does not lose it.

## Routing

For each request, suprov:

1. Estimates the tokens: characters ÷ 4, plus `max_tokens`.
2. Builds a candidate set filtered by:
   - capability tags: what the operation needs (`image-out`, `transcription`, …), what the request uses (tools, images) and `x-suprov-require`; context window
   - privacy policy
   - providers you have disabled
   - predicted headroom of at least the estimate × the safety margin
3. Scores the candidates on headroom, latency p50, error rate, cost (free tiers first), your priority, quality tier and local-first. You can change the weights.
4. Keeps a session on the same target when the request sets `x-suprov-session` or OpenAI's `user` field.

| Model | Meaning |
|---|---|
| `auto` | best available chat model with headroom |
| `auto:fast` | favours small, low-latency models |
| `auto:reasoning` | reasoning-capable models only |
| `auto:private` | local runtimes and providers that state they do not train on your data |
| `auto:free` | recurring free tiers, local runtimes and operator free-use models (`routing.freeUse`) within their daily budget |
| `auto:free-fast` | the same, favouring small fast models (alias `luna`) |
| `auto:embed` | embeddings |
| `auto:vision` | chat models that accept images |
| `auto:image` | image generation (any model tagged `image-out`, including ComfyUI templates) |
| `auto:transcribe` | speech-to-text |
| `auto:tts` | text-to-speech |
| `provider/model` | pin a specific target: `<provider-id>/<model-id>`, using an id from `GET /v1/models` |

Virtual models are a declarative table (required/excluded tags, privacy floor, weight multipliers); add your own
with `virtualModels` in `config.json`. Any request can also demand capabilities with a header, e.g.
`x-suprov-require: tools,vision`. Every model carries capability tags from a controlled vocabulary (modalities such
as `image-out`, features such as `tools`, traits such as `local`), shown by `GET /v1/models` (filter with
`?tags=image-out`).

Aliases send familiar names to a class. For example, `gpt-4o-mini` goes to `auto:fast` and `text-embedding-3-small` goes to `auto:embed`. Edit the aliases with `PUT /admin/api/routing`.

Responses carry the headers `x-suprov-provider`, `x-suprov-model` and `x-suprov-attempts`. Set `exposeRoutingHeaders: false` to hide them.

## Endpoints

All OpenAI-compatible, all through the gate:

| Method | Path | |
|---|---|---|
| GET | `/v1/models` | virtual + routable models with tags (`?tags=`) |
| POST | `/v1/chat/completions` | chat, streaming, tools, vision |
| POST | `/v1/embeddings` | embeddings |
| POST | `/v1/images/generations` | image generation (`b64_json` or signed `url`) |
| POST | `/v1/images/edits` | image edits / img2img (multipart) |
| POST | `/v1/audio/transcriptions` | speech-to-text (multipart) |
| POST | `/v1/audio/speech` | text-to-speech |
| POST | `/v1/workflows/run` | run a workflow template (e.g. ComfyUI video); `wait: false` returns a run id |
| GET | `/v1/workflows/runs/:id` | run status and signed artifact URLs |
| POST | `/v1/videos` | start a video job (OpenAI videos API: `prompt`, `size`, `seconds`, `fps`, `seed`, `negative_prompt`; `auto:video`) |
| GET | `/v1/videos/:id` | job status; a finished clip is served as a signed `content_url` |
| POST | `/v1/videos/:id/cancel` | cancel a running job |

## Providers

`providers/` holds one YAML file per provider: 61 in total, covering free daily and monthly tiers, trial credit, paid and bring-your-own-key providers, and local runtimes. Each file records:

- base URL, API style and auth (including extra fields such as a Cloudflare `accountId`)
- optional `protocol:` overrides and declarative `quirks:` (dropped fields, URL templates, …)
- free-tier type, and numeric limits only where a provider page states them (`source` + `verifiedAt`)
- optional `modelHints`: metadata from provider docs (capability `tags`, `pricing` per token, image, second,
  character, request or credit, limits), matched by id or glob. Hints only enrich models that live discovery
  returned. They never create models.
- probe type
- data-policy flags: `trainsOnFreeData`, `cardRequired`, `commercialUseAllowedOnFree` (`unknown` unless a cited provider page states them)
- a verification `status`: `verified`, `partial`, `unverified` or `experimental`

No number is guessed: a limit, price or policy flag appears only with the provider page it comes from and the
date it was checked (a test enforces this). Everything else, and every change, is learned at runtime from
response headers, credit APIs and 429s. Prices otherwise come from what a provider's model listing reports
(OpenRouter, Vercel AI Gateway, LLM7, …). Files are validated with zod. [docs/providers.md](docs/providers.md)
is generated from them (`node scripts/gen-providers-doc.mjs`).

There are **no static model lists**. When you add a key, suprov asks the provider which models that key can use
(its model-listing API). It asks again at start-up and every 6 hours (`modelDiscovery.refreshHours`), and stores
the result, so restarts keep it. A key whose discovery has not succeeded yet offers no models; the dashboard shows
why. A few APIs (AssemblyAI, Replicate, fal, ComfyUI) cannot list their models. For those, enter the
model ids you want in the key's **Model ids** field, or set `"providerModels": { "<provider-id>": ["model-a"] }`
in `config.json`. Configured ids always win: when a key lists model ids, suprov routes only to those (on Azure
OpenAI / AI Foundry, whose listing is the whole catalogue, enter your deployment names — the key routes nothing until
you do). See [docs/architecture.md](docs/architecture.md#model-discovery-no-static-model-lists).

To add a provider or override one, drop a YAML file into `~/.suprov/providers/`. A file with the same `id` replaces the built-in one, and `status: retired` hides it.

Supported API styles (each is a composition of protocol parts; see [docs/architecture.md](docs/architecture.md)):

- **OpenAI-compatible** (chat, embeddings, images, edits, transcription, speech), with declarative YAML quirks
- **Gemini**, through the OpenAI-compatible endpoint, with native quota-error parsing and Imagen
- **Anthropic Messages**
- **Cohere v2**
- **Cloudflare Workers AI**, including image models (binary responses) and Whisper
- **Azure OpenAI**, through v1 or deployment URLs
- **AWS Bedrock** Converse / ConverseStream with SigV4 signing and event-stream decoding
- **Vertex AI**: service-account OAuth (cached) + Gemini native mapping, Imagen
- **IBM watsonx.ai**: IAM API-key token exchange (cached), `version` query, `project_id`
- **Deepgram** (transcription, TTS) and **AssemblyAI** (upload + polled transcript job)
- **Replicate** predictions and **fal**-style queues (generic async-job protocol)
- **ComfyUI**: workflow templates as models, websocket completion, queue-based capacity ([docs/comfyui.md](docs/comfyui.md))
- **Local runtimes**, auto-discovered on their default ports:

  | Runtime | Port |
  |---|---|
  | Ollama | 11434 |
  | llama.cpp | 8080 |
  | LM Studio | 1234 |
  | vLLM | 8000 |
  | ComfyUI | 8188 |

## Security model

- **Network binding:**
  - suprov binds to `127.0.0.1` by default.
  - It refuses `--host 0.0.0.0` unless the access token is enabled.
  - Host headers that are not loopback are rejected, which guards against DNS rebinding.
- **Access token:** `/v1` and `/admin` require `Authorization: Bearer <token>`. The token is random, generated on first run, and stored in `~/.suprov/config.json` with mode 0600.
- **Provider keys:**
  - Keys are encrypted at rest with AES-256-GCM, bound to their key id.
  - The master key is kept in the macOS Keychain or the Linux Secret Service, falling back to a 0600 key file.
  - Keys are masked in every API response (`sk-…abcd`) and never logged. Log output is redacted.
- **CORS:** localhost origins plus any extension origins you configure, e.g. `"corsOrigins": ["chrome-extension://<id>"]`.
- **Limits:** request bodies have a size limit (larger, configurable caps for upload endpoints), and each client has a rate limit.
- **Inputs (in the gate):** uploads must sniff as real image/audio files (magic bytes); caller-supplied URLs that resolve to private, loopback or metadata addresses are refused; workflow graphs from callers are refused unless `gate.allowCustomWorkflows` is set (ComfyUI custom nodes can run code).
- **Outputs:** generated files are served from HMAC-signed URLs that expire (`gate.artifactTtlSec`).
- **Audit:** one structured, redacted log line per call with the full decision trace.
- **No telemetry:** nothing leaves your machine except the calls to the providers you configure.

## CLI

From the clone: `./suprov <command>` or `npm run suprov -- <command>`.

```
suprov init                       interactive setup
suprov keys wizard [--goal free-chat|cheap-paid|images|speech|video|local] [--provider ID] [--restart]
                                  guided key procurement (docs/keys): steps, keys page, hidden paste, live check
suprov start [--port --host --ui-dir --no-discover]
suprov doctor                     validate keys, headroom table, local runtimes
suprov keys add <provider> [--label L] [--field accountId=...] [--key-stdin] [--base-url URL]
                  [--models-from FILE [--api-type messages]]   models field from a saved /models listing
suprov keys list | remove <id>
suprov token                      print base URL + access token
suprov providers                  list the catalogue
```

## Dashboard

`suprov start` serves the bundled dashboard at `http://127.0.0.1:8787/` and prints a one-time `#token=` link that unlocks it. The dashboard has five screens:

- **Onboarding:** keys are validated live, and you see the quota each one unlocks.
- **Providers:** live headroom gauges, reset countdowns and priority.
- **Routing:** privacy mode, scoring weights and aliases.
- **Usage:** charts, $ saved and the prediction-miss rate.
- **Connect:** client snippets and a streaming test prompt.

`--ui-dir` serves a different build, and `SUPROV_NO_UI=1` turns the dashboard off.

## Admin API

Everything below `/admin/api` uses the same bearer token.

| Method | Path | |
|---|---|---|
| GET | `/info` | edition, version, local runtimes, catalogue issues |
| GET | `/providers`, `/providers/:id` | catalogue entries with capacity, health, discovery status and (by id) the discovered models |
| PATCH | `/providers/:id` | `{ enabled, priority }` |
| GET / POST | `/keys` | list keys (masked) or add a key (validates live, returns the quota it discovered) |
| DELETE | `/keys/:id` | remove a key |
| POST | `/keys/:id/test` | re-validate a key (also re-discovers its models) |
| POST | `/keys/:id/discover` | re-discover a key's models; returns the discovery status |
| GET | `/capacity` | snapshot of every key and model |
| GET | `/usage?period=day\|week\|month\|all` | requests, tokens, estimated $ saved, prediction-miss rate, and a bucketed time `series` |
| GET / PUT | `/routing` | routing policy (privacy, safety margin, weights, aliases) |
| POST | `/discover` | re-scan local runtimes |

`GET /healthz` is unauthenticated.

## Extending: edition plugins

The core does not depend on any one distribution. `EditionPlugin` lets a deployment swap each of these:

- the key source
- caller authentication
- the routing-policy source
- the telemetry sink
- extra routes
- gate stages (`gateStages()`): insert your own `GateStage` anywhere in the pipeline, e.g. an abuse guard after `policy`
- request and response hooks (a request hook can refuse a call, or tighten its privacy mode); these are adapted into a gate stage
- the persistence store (`store()`), config defaults (`configOverrides`)
- per-caller routing disclosure (`exposeRouting`) and the `/v1/models` list (`filterModels`)

The public edition is the default. Another edition is selected with `EDITION=<name>` and loaded from the module that `SUPROV_EDITION_MODULE` points to.

```ts
import type { EditionPlugin } from '@suprov/core';
export const edition: EditionPlugin = {
  name: 'custom',
  keySource: (ctx) => myKeySource(ctx),
  auth: () => ({ authenticate: (req) => verify(req) }),
  extraRoutes: (app, gateway) => app.get('/custom/health', (c) => c.json({ ok: true })),
};
```

Persistence sits behind the `Store` interface. SQLite (`node:sqlite`) ships in this repository; an edition can return its own from `store()`.

When an edition's `exposeRouting` returns false for a caller, responses omit the `x-suprov-*` headers, echo the requested model name, drop upstream-identifying fields (`provider`, `system_fingerprint`, upstream ids) and use generic error messages. Setting `browserAccess: false` refuses every request that carries an `Origin` header.

## Development

```bash
npm install
npm run typecheck
npm test            # vitest, uses fake upstream servers only, no network
npm run build
npm run check:public
```

Requires Node 22.13 or later.

## License

MIT
