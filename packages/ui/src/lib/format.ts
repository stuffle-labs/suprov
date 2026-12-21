export function compact(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (a >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return `${+n.toFixed(n % 1 ? 2 : 0)}`;
}

export function usd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '—';
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function pct(r: number | undefined, digits = 0): string {
  if (r === undefined || !Number.isFinite(r)) return '—';
  return `${(r * 100).toFixed(digits)}%`;
}

/** Countdown like "4m 12s", "2h 05m", "3d 4h". */
export function countdown(to: number | undefined, now = Date.now()): string {
  if (!to) return '—';
  let s = Math.max(0, Math.round((to - now) / 1000));
  if (s === 0) return 'now';
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export function ago(t: number | undefined, now = Date.now()): string {
  if (!t) return 'never';
  const s = Math.round((now - t) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const TIER_LABEL: Record<string, string> = {
  daily: 'Daily free',
  weekly: 'Weekly free',
  monthly: 'Monthly credit',
  trial: 'Trial credit',
  'self-host': 'Local',
  none: 'Paid / BYO key',
};

export function limitSummary(l: import('./types').Limits): string[] {
  const parts: string[] = [];
  if (l.rpm !== undefined) parts.push(`${compact(l.rpm)} req/min`);
  if (l.rpd !== undefined) parts.push(`${compact(l.rpd)} req/day`);
  if (l.tpm !== undefined) parts.push(`${compact(l.tpm)} tok/min`);
  if (l.tpd !== undefined) parts.push(`${compact(l.tpd)} tok/day`);
  if (l.neuronsPerDay !== undefined) parts.push(`${compact(l.neuronsPerDay)} neurons/day`);
  if (l.weeklyTokens !== undefined) parts.push(`${compact(l.weeklyTokens)} tok/week`);
  if (l.monthlyRequests !== undefined) parts.push(`${compact(l.monthlyRequests)} req/month`);
  if (l.monthlyTokens !== undefined) parts.push(`${compact(l.monthlyTokens)} tok/month`);
  if (l.monthlyCreditsUsd !== undefined) parts.push(`$${l.monthlyCreditsUsd}/month`);
  if (l.trialCreditsUsd !== undefined) parts.push(`$${l.trialCreditsUsd} trial`);
  if (l.trialTokens !== undefined) parts.push(`${compact(l.trialTokens)} trial tokens`);
  return parts;
}
