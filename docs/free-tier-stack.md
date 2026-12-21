# Run AI tools on free tiers: a three-minute recipe

Many model providers give you a free allowance that refills every day or every month. One free tier on its own runs out quickly. Five of them together, plus a local model, cover most day-to-day use, as long as something keeps track of which one still has room.

suprov does that tracking. It runs on your machine, holds your keys, watches each provider's remaining quota, and exposes one OpenAI-compatible endpoint. Any app with a "custom endpoint" or "OpenAI-compatible" setting can use it.

> Use your own accounts, within each provider's terms. Don't share, pool or resell access. Several free tiers log prompts for training: check [providers.md](./providers.md) and use `auto:private` for anything sensitive.

## 1. Get two or three free keys (about 2 minutes)

These need no card and refill daily or monthly. Pick any of them:

| Provider | Why | Keys |
|---|---|---|
| Groq | very fast open models; does not train on API data | https://console.groq.com/keys |
| Google AI Studio | Gemini Flash with a generous daily free quota (free-tier prompts may be used for training) | https://aistudio.google.com/apikey |
| OpenRouter | many `:free` models behind one key | https://openrouter.ai/settings/keys |
| Cloudflare Workers AI | 10,000 neurons/day; needs your account id too; no training | https://dash.cloudflare.com/profile/api-tokens |
| SambaNova, OVHcloud, Vaaya | more daily capacity to add to the mix | see [providers.md](./providers.md) |

If you already run Ollama, LM Studio or llama.cpp, suprov finds it automatically and uses it first.

## 2. Start the gateway (about 30 seconds)

```bash
git clone https://github.com/stuffle-labs/suprov && cd suprov && npm install
./suprov init     # paste the keys; each is tested live and shows the quota it unlocks
./suprov start    # http://127.0.0.1:8787, prints the dashboard link
```

Or with Docker:

```bash
docker compose up -d
```

## 3. Plug it into your app

Copy these into the app's custom endpoint settings (the dashboard's **Connect** page has copy buttons):

| Field | Value |
|---|---|
| Base URL | `http://127.0.0.1:8787/v1` |
| API key | the `spv_…` token printed by `./suprov start` (or `npm run -s token`) |
| Model | `auto` |

Model choices:

| Model | Picks |
|---|---|
| `auto` | the best model that currently has room |
| `auto:fast` | prefers low latency |
| `auto:reasoning` | prefers reasoning-capable models |
| `auto:private` | local models and providers that don't train on your data |
| `auto:free` | free tiers only, never a paid key |

## Why it doesn't stall

Typical routers call a provider, get a `429 Too Many Requests` back, and only then try the next one. suprov keeps a running estimate for every key, built from three sources:

- Credit APIs it polls in the background.
- The rate-limit headers each provider sends back.
- A local usage ledger that knows when each quota resets.

Requests go only to providers that have room for them. The dashboard's **Usage** page shows how often that estimate was wrong, as the *prediction-miss rate*.

## When the free tiers run out

Free tiers have low per-minute limits, and models come and go. When you need more, add a paid key such as OpenAI, Anthropic or your own endpoint. suprov uses it only after the free capacity is used up, or never if you choose `auto:free`. Or use your app's own built-in models.
