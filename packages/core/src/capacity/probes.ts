import type { CreditsSnapshot } from './types.js';

/**
 * Parsers for provider credits/usage APIs. Each takes the decoded JSON body of `probe.endpoint`
 * and returns a normalised snapshot. Register additional ones with `registerProbeParser`.
 */
export type ProbeParser = (body: any, now: number) => CreditsSnapshot;

const parsers = new Map<string, ProbeParser>();

export function registerProbeParser(id: string, parser: ProbeParser): void {
  parsers.set(id, parser);
}

export function getProbeParser(id: string | undefined): ProbeParser | undefined {
  return id ? parsers.get(id) : undefined;
}

export function listProbeParsers(): string[] {
  return [...parsers.keys()];
}

const nextUtcMidnight = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

// OpenRouter GET /api/v1/key → { data: { limit, limit_remaining, limit_reset, usage, is_free_tier, effective_budget, free_model_daily_requests } }
// (openrouter.ai/docs/api-reference/limits). Free accounts get 50 :free requests/day, 1000/day after buying ≥ 10 credits;
// `free_model_daily_requests` reports the live counter when present.
registerProbeParser('openrouter-key', (body, now) => {
  const d = body?.data ?? body ?? {};
  const isFree = d.is_free_tier !== false;
  const free = d.free_model_daily_requests;
  const budgetReset = Date.parse(d.effective_budget?.resets_at ?? '');
  const freeLimit = n(free?.limit) ?? (isFree ? 50 : 1000);
  const freeRemaining = n(free?.remaining);
  return {
    remainingCredits: n(d.limit_remaining) ?? n(d.effective_budget?.remaining_usd),
    limitCredits: n(d.limit) ?? n(d.effective_budget?.limit_usd),
    usageCredits: n(d.usage),
    remainingRequests: freeRemaining,
    limitRequests: free ? freeLimit : undefined,
    // Free-model requests reset at 00:00 UTC; a credit budget at its own window.
    resetAt: freeRemaining === 0 ? nextUtcMidnight(now) : Number.isFinite(budgetReset) && budgetReset > now ? budgetReset : undefined,
    currency: 'USD',
    isFreeTier: isFree,
    limitOverrides: { rpd: freeLimit },
    raw: { limit: d.limit, limit_remaining: d.limit_remaining, usage: d.usage, usage_daily: d.usage_daily, is_free_tier: d.is_free_tier, free_model_daily_requests: free },
  };
});

// DeepSeek GET /user/balance → { is_available, balance_infos: [{ currency, total_balance }] }  (api-docs.deepseek.com/api/get-user-balance)
registerProbeParser('deepseek-balance', (body) => {
  const info = (body?.balance_infos ?? []).find((b: any) => b.currency === 'USD') ?? body?.balance_infos?.[0];
  const remaining = n(info?.total_balance);
  return { remainingCredits: body?.is_available === false ? 0 : remaining, currency: info?.currency, raw: { is_available: body?.is_available, currency: info?.currency } };
});

// Moonshot GET /v1/users/me/balance → { data: { available_balance } }  (platform.moonshot.ai/docs/api/balance)
registerProbeParser('moonshot-balance', (body) => ({ remainingCredits: n(body?.data?.available_balance), raw: body?.data }));

// SiliconFlow GET /v1/user/info → { data: { balance, totalBalance } }  (docs.siliconflow.com/en/api-reference/userinfo/get-user-info)
registerProbeParser('siliconflow-user-info', (body) => ({
  remainingCredits: n(body?.data?.totalBalance ?? body?.data?.balance),
  raw: { balance: body?.data?.balance, totalBalance: body?.data?.totalBalance },
}));

// Vercel AI Gateway GET /v1/credits → remaining balance and lifetime spend (vercel.com/docs/ai-gateway/capabilities/usage)
registerProbeParser('vercel-credits', (body) => ({ remainingCredits: n(body?.balance), usageCredits: n(body?.total_used), raw: body }));

// fal.ai GET https://api.fal.ai/v1/account/billing?expand=credits → { username, credits: { current_balance, currency } }
// (fal.ai/docs/platform-apis/v1/account/billing; the key needs billing:usage:read, e.g. the READONLY or FULL preset).
registerProbeParser('fal-billing', (body) => ({ remainingCredits: n(body?.credits?.current_balance), currency: body?.credits?.currency ?? 'USD', raw: { currency: body?.credits?.currency } }));

// ZenMux GET /api/v1/management/payg/balance → { success, data: { currency: "usd", total_credits, top_up_credits, bonus_credits } }
// (zenmux.ai/docs/api/platform/payg-balance.html; needs a Management API key).
registerProbeParser('zenmux-payg-balance', (body) => ({
  remainingCredits: n(body?.data?.total_credits),
  currency: String(body?.data?.currency ?? 'usd').toUpperCase(),
  raw: { top_up_credits: body?.data?.top_up_credits, bonus_credits: body?.data?.bonus_credits },
}));

// Deepgram GET /v1/projects/{project_id}/balances → { balances: [{ balance_id, amount, units, purchase_order_id }] }
// (developers.deepgram.com/reference/manage/billing/list). Sums the balances in the first unit seen.
registerProbeParser('deepgram-balances', (body) => {
  const list: any[] = Array.isArray(body?.balances) ? body.balances : [];
  const units = list[0]?.units;
  const same = list.filter((b) => b?.units === units);
  return { remainingCredits: same.length ? same.reduce((a, b) => a + (n(b?.amount) ?? 0), 0) : undefined, currency: units ? String(units).toUpperCase() : undefined, raw: { balances: list.length, units } };
});

// DeepInfra GET /v1/me?checklist=true → { checklist: { stripe_balance, recent } }: stripe_balance is negative when
// prepaid funds are available; spendable = -(stripe_balance + recent) USD (deepinfra.com dashboard semantics).
registerProbeParser('deepinfra-me', (body) => {
  const c = body?.checklist ?? {};
  const bal = n(c.stripe_balance);
  return { remainingCredits: bal === undefined ? undefined : Math.round(-(bal + (n(c.recent) ?? 0)) * 100) / 100, currency: 'USD', raw: { stripe_balance: c.stripe_balance, recent: c.recent } };
});


// Hugging Face GET https://huggingface.co/api/whoami-v2 → { name, isPro, canPay, periodEnd, … }: no credit balance is
// published for Inference Providers (org usage only), so this is a credential + plan probe; PRO credits reset at periodEnd.
registerProbeParser('hf-whoami', (body, now) => {
  const end = typeof body?.periodEnd === 'number' ? (body.periodEnd > 1e12 ? body.periodEnd : body.periodEnd * 1000) : Date.parse(body?.periodEnd ?? '');
  return { isFreeTier: body?.isPro !== true, resetAt: Number.isFinite(end) && end > now ? end : undefined, raw: { isPro: body?.isPro, canPay: body?.canPay } };
});

// Hyperbolic GET /billing/get_current_user_credits → { credits } in cents (the billing page's endpoint; not in the public reference).
registerProbeParser('hyperbolic-credits', (body) => {
  const cents = n(body?.credits);
  return { remainingCredits: cents === undefined ? undefined : cents / 100, currency: 'USD', raw: { credits: body?.credits } };
});
