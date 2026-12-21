import type { Limits, ProviderSpec } from '../catalogue/schema.js';
import { isLocalProvider } from '../catalogue/schema.js';
import { hintsFor } from '../models/describe.js';
import type { Store } from '../store/store.js';
import type { ProviderKey } from '../types.js';
import { systemClock, type Clock } from '../util/time.js';
import { harvestHeaders, type ReportedWindow } from './headers.js';
import { Ledger, type LedgerSnapshot } from './ledger.js';
import type { CapacityState, Confidence, CreditsSnapshot, HeadroomCheck } from './types.js';

type HeaderLike = Headers | Record<string, string | string[] | undefined>;

interface Reported extends ReportedWindow {
  at: number;
  /** Ledger sequence at report time; local requests after it are subtracted from `remaining`. */
  seq: number;
}

type LearnedLimits = Partial<Record<'rpm' | 'rph' | 'rpd' | 'tpm' | 'tpd', number>>;

interface ScopeData {
  ledger: Ledger;
  reported: Map<string, Reported>;
  exhaustedUntil?: number;
  exhaustedReason?: string;
  learned: LearnedLimits;
  learnedAt?: number;
  consecutive429: number;
  lastUpdated?: number;
}

interface KeyCredits extends CreditsSnapshot {
  at: number;
  /** Set when a 402 / insufficient-credits response was observed. */
  depletedUntil?: number;
}

interface Constraint {
  name: string;
  kind: 'requests' | 'tokens' | 'credits';
  limit?: number;
  remaining: number;
  resetAt?: number;
  reported: boolean;
}

const REPORTED_FRESH_MS = 15 * 60_000;
const LEARNED_TTL_MS = 7 * 86_400_000;
/** Queue-depth snapshots (free slots) go stale fast; after this the ledger decides again. */
const QUEUE_FRESH_MS = 60_000;

export interface CapacityEngineOptions {
  clock?: Clock;
  store?: Store;
  /** Debounce for persisting dirty state. */
  persistDebounceMs?: number;
  /** Model ids a key offers (live discovery); used for per-model limit scopes. */
  modelsOf?: (p: ProviderSpec, key: ProviderKey) => string[];
}

/**
 * Predicts remaining capacity per (provider, key, model) from three sources, in order of trust:
 * provider-reported headers/credit APIs, then a local ledger seeded from catalogue limits,
 * corrected by observed 429s.
 */
export class CapacityEngine {
  private readonly scopes = new Map<string, ScopeData>();
  private readonly credits_ = new Map<string, KeyCredits>();
  private readonly limitOverrides = new Map<string, LearnedLimits>();
  /** Tokens reserved by in-flight operations, per scope; they count against token headroom until settled. */
  private readonly inflight = new Map<string, number>();
  private readonly clock: Clock;
  private readonly store?: Store;
  private dirty = new Set<string>();
  private persistTimer?: NodeJS.Timeout;
  private readonly persistDebounceMs: number;
  private readonly modelsOf: (p: ProviderSpec, key: ProviderKey) => string[];

  constructor(
    private readonly providers: () => Map<string, ProviderSpec>,
    opts: CapacityEngineOptions = {},
  ) {
    this.clock = opts.clock ?? systemClock;
    this.store = opts.store;
    this.persistDebounceMs = opts.persistDebounceMs ?? 5_000;
    this.modelsOf = opts.modelsOf ?? (() => []);
  }

  // ───────────────────────────── scopes ─────────────────────────────

  scopeKey(p: ProviderSpec, keyId: string, model: string): string {
    return `${p.id}|${keyId}|${p.limitScope === 'model' ? model : '*'}`;
  }

  private keyScope(providerId: string, keyId: string): string {
    return `${providerId}|${keyId}`;
  }

  private scope(p: ProviderSpec, keyId: string, model: string): ScopeData {
    const k = this.scopeKey(p, keyId, model);
    let s = this.scopes.get(k);
    if (!s) {
      s = {
        ledger: new Ledger(p.resetTimezone, p.limits.monthlyWindow ?? 'calendar'),
        reported: new Map(),
        learned: {},
        consecutive429: 0,
      };
      this.scopes.set(k, s);
    }
    return s;
  }

  private effectiveLimits(p: ProviderSpec, keyId: string, model: string, s: ScopeData, now: number): Limits {
    const lim: Limits = { ...p.limits, ...Object.assign({}, ...hintsFor(p, model).map((h) => h.limits ?? {})) };
    const ov = this.limitOverrides.get(this.keyScope(p.id, keyId));
    if (ov) Object.assign(lim, ov);
    if (s.learnedAt && now - s.learnedAt > LEARNED_TTL_MS) s.learned = {};
    for (const [k, v] of Object.entries(s.learned) as Array<[keyof LearnedLimits, number]>) {
      const cur = lim[k];
      lim[k] = cur === undefined ? v : Math.min(cur, v);
    }
    return lim;
  }

  // ───────────────────────────── recording ─────────────────────────────

  /** Call when a request is dispatched to a target (counts toward request limits even if it fails). */
  recordAttempt(p: ProviderSpec, key: ProviderKey, model: string): void {
    const now = this.clock();
    this.scope(p, key.id, model).ledger.recordRequest(now, 0);
    this.markDirty(this.scopeKey(p, key.id, model));
  }

  /** Reserves predicted tokens on a scope for an in-flight operation (see CapacityReservation). */
  reserveTokens(p: ProviderSpec, key: ProviderKey, model: string, tokens: number): void {
    const k = this.scopeKey(p, key.id, model);
    this.inflight.set(k, (this.inflight.get(k) ?? 0) + Math.max(0, tokens));
  }

  releaseTokens(p: ProviderSpec, key: ProviderKey, model: string, tokens: number): void {
    const k = this.scopeKey(p, key.id, model);
    const left = (this.inflight.get(k) ?? 0) - Math.max(0, tokens);
    if (left > 0) this.inflight.set(k, left);
    else this.inflight.delete(k);
  }

  /** Call after a successful response with its headers and token usage. */
  recordSuccess(p: ProviderSpec, key: ProviderKey, model: string, headers: HeaderLike | undefined, tokens: number): void {
    const now = this.clock();
    const s = this.scope(p, key.id, model);
    s.ledger.addTokens(now, tokens);
    s.consecutive429 = 0;
    if (s.exhaustedUntil && s.exhaustedUntil <= now) s.exhaustedUntil = undefined;
    if (headers) this.applyHeaders(s, headers, now);
    s.lastUpdated = now;
    this.markDirty(this.scopeKey(p, key.id, model));
  }

  /** Harvests headers without counting a request (e.g. from a micro-probe). */
  observeHeaders(p: ProviderSpec, key: ProviderKey, model: string, headers: HeaderLike): void {
    const now = this.clock();
    const s = this.scope(p, key.id, model);
    this.applyHeaders(s, headers, now);
    s.lastUpdated = now;
    this.markDirty(this.scopeKey(p, key.id, model));
  }

  private applyHeaders(s: ScopeData, headers: HeaderLike, now: number): void {
    const snap = harvestHeaders(headers, now);
    // The response being harvested belongs to the latest attempt, so it is already reflected.
    for (const w of snap.windows) s.reported.set(`${w.metric}:${w.window}`, { ...w, at: now, seq: s.ledger.sequence });
  }

  /**
   * Learns from a 429. Marks the scope exhausted until the best-known reset and lowers the local
   * estimate of the limit to what was actually achieved in the exhausted window.
   */
  recordRateLimited(
    p: ProviderSpec,
    key: ProviderKey,
    model: string,
    headers: HeaderLike | undefined,
    hint?: { retryAfterMs?: number; window?: 'minute' | 'day' | 'month' | 'unknown' },
  ): CapacityState {
    const now = this.clock();
    const s = this.scope(p, key.id, model);
    const snap = headers ? harvestHeaders(headers, now) : { windows: [], retryAfterMs: undefined };
    for (const w of snap.windows) s.reported.set(`${w.metric}:${w.window}`, { ...w, at: now, seq: s.ledger.sequence });
    s.consecutive429++;
    const usage = s.ledger.usage(now);
    const retryAfter = snap.retryAfterMs ?? hint?.retryAfterMs;

    let window = hint?.window && hint.window !== 'unknown' ? hint.window : undefined;
    const zeroed = snap.windows.find((w) => w.remaining === 0);
    if (!window && zeroed) window = zeroed.window === 'day' ? 'day' : zeroed.window === 'month' ? 'month' : 'minute';
    if (!window && retryAfter !== undefined) window = retryAfter > 3_600_000 ? 'day' : 'minute';
    if (!window) {
      const lim = this.effectiveLimits(p, key.id, model, s, now);
      const dayNear = lim.rpd !== undefined && usage.day.r >= lim.rpd * 0.9;
      window = dayNear || s.consecutive429 >= 3 ? 'day' : 'minute';
    }

    let until: number;
    if (retryAfter !== undefined) until = now + retryAfter;
    else if (zeroed?.resetAt && zeroed.resetAt > now) until = zeroed.resetAt;
    else if (window === 'day') until = s.ledger.nextDailyReset(now);
    else if (window === 'month') until = s.ledger.nextMonthlyReset(now);
    else until = usage.minuteFreesAt && usage.minuteFreesAt > now ? usage.minuteFreesAt : now + 60_000;

    s.exhaustedUntil = Math.max(s.exhaustedUntil ?? 0, until);
    s.exhaustedReason = `429 (${window} window)`;

    // Lower the estimate: we evidently could not exceed what we already sent in this window.
    if (!zeroed) {
      const observed = window === 'day' ? usage.day.r : usage.minute.r;
      const k = window === 'day' ? 'rpd' : 'rpm';
      if (window !== 'month' && observed > 0) {
        const lim = this.effectiveLimits(p, key.id, model, s, now);
        const cur = lim[k];
        if (cur === undefined || observed < cur) {
          s.learned[k] = Math.max(1, observed);
          s.learnedAt = now;
        }
      }
    }
    s.lastUpdated = now;
    this.markDirty(this.scopeKey(p, key.id, model));
    return this.state(p, key, model);
  }

  /** 402 / insufficient credits: the whole key is out until the next probe or daily reset. */
  recordCreditsDepleted(p: ProviderSpec, key: ProviderKey): void {
    const now = this.clock();
    const k = this.keyScope(p.id, key.id);
    const c = this.credits_.get(k) ?? { at: now };
    c.remainingCredits = 0;
    c.depletedUntil = p.freeTier === 'trial' || p.freeTier === 'none' ? Number.MAX_SAFE_INTEGER : new Ledger(p.resetTimezone).nextDailyReset(now);
    c.at = now;
    this.credits_.set(k, c);
    this.markDirty(`credits|${k}`);
  }

  applyCredits(p: ProviderSpec, key: ProviderKey, snap: CreditsSnapshot): void {
    const now = this.clock();
    const k = this.keyScope(p.id, key.id);
    const prev = this.credits_.get(k);
    const next: KeyCredits = { ...snap, at: now };
    if (prev?.depletedUntil && (snap.remainingCredits ?? 1) <= 0) next.depletedUntil = prev.depletedUntil;
    this.credits_.set(k, next);
    if (snap.limitOverrides) this.limitOverrides.set(k, { ...snap.limitOverrides });
    this.markDirty(`credits|${k}`);
  }

  /** The key's latest credits snapshot (balance, currency, when), if its provider publishes one. */
  credits(providerId: string, keyId: string): (CreditsSnapshot & { at: number; depletedUntil?: number }) | undefined {
    return this.credits_.get(this.keyScope(providerId, keyId));
  }

  /** Clears exhaustion, learned limits and a credits-depleted mark for a key (e.g. after a top-up or a key fix). */
  reset(providerId: string, keyId?: string): void {
    const prefix = `${providerId}|${keyId ?? ''}`;
    for (const [k, s] of this.scopes) {
      if (k.startsWith(prefix)) {
        s.exhaustedUntil = undefined;
        s.learned = {};
        s.consecutive429 = 0;
        this.markDirty(k);
      }
    }
    for (const [k, c] of this.credits_) {
      if (!k.startsWith(prefix) || !c.depletedUntil) continue;
      this.credits_.set(k, { ...c, depletedUntil: undefined, remainingCredits: undefined });
      this.markDirty(`credits|${k}`);
    }
  }

  // ───────────────────────────── prediction ─────────────────────────────

  private constraints(p: ProviderSpec, key: ProviderKey, model: string, now: number): { list: Constraint[]; s: ScopeData; anyReported: boolean; stale: boolean } {
    const s = this.scope(p, key.id, model);
    const lim = this.effectiveLimits(p, key.id, model, s, now);
    const u = s.ledger.usage(now);
    const dailyReset = s.ledger.nextDailyReset(now);
    const list: Constraint[] = [];
    const add = (name: string, kind: Constraint['kind'], limit: number | undefined, used: number, resetAt?: number) => {
      if (limit === undefined) return;
      list.push({ name, kind, limit, remaining: Math.max(0, limit - used), resetAt, reported: false });
    };
    add('rpm', 'requests', lim.rpm ?? (lim.rps !== undefined ? lim.rps * 60 : undefined), u.minute.r, u.minuteFreesAt);
    add('rph', 'requests', lim.rph, u.hour.r);
    add('rpd', 'requests', lim.rpd, u.day.r, dailyReset);
    add('tpm', 'tokens', lim.tpm, u.minute.t, u.minuteFreesAt);
    add('tpd', 'tokens', lim.tpd, u.day.t, dailyReset);
    // neuronsPerDay has no published token conversion (it varies per model), so it is not turned into a token budget; 429s mark exhaustion.
    add('monthlyRequests', 'requests', lim.monthlyRequests, u.month.r, s.ledger.nextMonthlyReset(now));
    add('monthlyTokens', 'tokens', lim.monthlyTokens, u.month.t, s.ledger.nextMonthlyReset(now));

    // Provider-reported windows override the matching ledger estimate.
    let anyReported = false;
    let stale = false;
    for (const w of s.reported.values()) {
      if (w.remaining === undefined) continue;
      if (w.resetAt !== undefined && w.resetAt <= now) continue; // window rolled over; ledger/limit applies
      const age = now - w.at;
      const maxAge = w.window === 'minute' || w.window === 'second' ? 60_000 : w.window === 'unknown' ? 5 * 60_000 : w.window === 'hour' ? 3_600_000 : 86_400_000;
      if (w.resetAt === undefined && age > maxAge) {
        stale = true;
        continue;
      }
      const since = s.ledger.sinceSeq(w.seq ?? Number.MAX_SAFE_INTEGER);
      const kind: Constraint['kind'] = w.metric === 'requests' ? 'requests' : 'tokens';
      const remaining = Math.max(0, w.remaining - (kind === 'requests' ? since.r : since.tok));
      const name = `reported:${w.metric}/${w.window}`;
      const ledgerName = kind === 'requests' ? ({ minute: 'rpm', hour: 'rph', day: 'rpd', month: 'monthlyRequests' } as Record<string, string>)[w.window] : ({ minute: 'tpm', day: 'tpd', month: 'monthlyTokens' } as Record<string, string>)[w.window];
      const idx = ledgerName ? list.findIndex((c) => c.name === ledgerName) : -1;
      const c: Constraint = { name, kind, limit: w.limit ?? (idx >= 0 ? list[idx].limit : undefined), remaining, resetAt: w.resetAt, reported: true };
      if (idx >= 0) list[idx] = c;
      else list.push(c);
      anyReported = true;
      if (age > REPORTED_FRESH_MS) stale = true;
    }

    const cr = this.credits_.get(this.keyScope(p.id, key.id));
    if (cr) {
      if (cr.depletedUntil && cr.depletedUntil > now) {
        list.push({ name: 'credits depleted', kind: 'credits', limit: cr.limitCredits, remaining: 0, resetAt: cr.depletedUntil === Number.MAX_SAFE_INTEGER ? undefined : cr.depletedUntil, reported: true });
      } else if (cr.remainingCredits !== undefined && !cr.isFreeTier) {
        // A free-tier account spends its free-request allowance, not its (often $0) balance.
        list.push({ name: 'credits', kind: 'credits', limit: cr.limitCredits, remaining: Math.max(0, cr.remainingCredits), reported: true });
      }
      if (cr.remainingRequests !== undefined && now - cr.at < QUEUE_FRESH_MS) {
        // Queue-style probes (e.g. a local workflow engine) report free slots directly.
        list.push({ name: 'queue', kind: 'requests', limit: cr.limitRequests, remaining: Math.max(0, cr.remainingRequests), reported: true });
      }
      anyReported = true;
      if (now - cr.at > 2 * REPORTED_FRESH_MS) stale = true;
    }
    return { list, s, anyReported, stale };
  }

  state(p: ProviderSpec, key: ProviderKey, model: string): CapacityState {
    const now = this.clock();
    const { list, s, anyReported, stale } = this.constraints(p, key, model, now);
    const exhausted = s.exhaustedUntil !== undefined && s.exhaustedUntil > now;
    let headroomRatio = isLocalProvider(p) ? 1 : list.length ? 1 : 0.6;
    let binding: string | undefined;
    let remainingRequests: number | undefined;
    let remainingTokens: number | undefined;
    let remainingCredits: number | undefined;
    let windowResetsAt: number | undefined;
    for (const c of list) {
      if (c.kind === 'requests') remainingRequests = Math.min(remainingRequests ?? Infinity, c.remaining);
      if (c.kind === 'tokens') remainingTokens = Math.min(remainingTokens ?? Infinity, c.remaining);
      if (c.kind === 'credits') remainingCredits = c.remaining;
      const ratio = c.limit && c.limit > 0 ? c.remaining / c.limit : c.remaining > 0 ? 1 : 0;
      if (ratio < headroomRatio) {
        headroomRatio = ratio;
        binding = c.name;
      }
      if (c.resetAt && c.resetAt - now <= 3_600_000 && c.remaining <= (c.limit ?? Infinity)) {
        windowResetsAt = Math.min(windowResetsAt ?? Infinity, c.resetAt);
      }
    }
    if (exhausted) {
      headroomRatio = 0;
      binding = s.exhaustedReason ?? 'exhausted';
      remainingRequests = 0;
    }
    let confidence: Confidence = anyReported ? 'reported' : 'inferred';
    if (stale && confidence === 'reported') confidence = 'stale';
    return {
      providerId: p.id,
      keyId: key.id,
      keyLabel: key.label,
      model,
      remainingRequests: remainingRequests === Infinity ? undefined : remainingRequests,
      remainingTokens: remainingTokens === Infinity ? undefined : remainingTokens,
      remainingCredits,
      windowResetsAt: windowResetsAt === Infinity ? undefined : windowResetsAt,
      dailyResetsAt: s.ledger.nextDailyReset(now),
      confidence,
      lastUpdated: s.lastUpdated,
      exhaustedUntil: exhausted ? s.exhaustedUntil : undefined,
      headroomRatio: Math.max(0, Math.min(1, headroomRatio)),
      bindingConstraint: binding,
    };
  }

  /** "Know before you call": does this target have room for a request of `estTokens`? */
  check(p: ProviderSpec, key: ProviderKey, model: string, estTokens: number, safetyMargin = 1.2): HeadroomCheck {
    const now = this.clock();
    const state = this.state(p, key, model);
    if (state.exhaustedUntil) return { ok: false, reason: `exhausted until ${new Date(state.exhaustedUntil).toISOString()}`, state };
    const { list } = this.constraints(p, key, model, now);
    const reserved = this.inflight.get(this.scopeKey(p, key.id, model)) ?? 0;
    for (const c of list) {
      if (c.kind === 'requests' && c.remaining < 1) return { ok: false, reason: `${c.name} exhausted`, state };
      if (c.kind === 'tokens' && c.remaining - reserved < estTokens * safetyMargin) return { ok: false, reason: `${c.name} ${c.remaining - reserved} < ${Math.ceil(estTokens * safetyMargin)}${reserved ? ` (${reserved} reserved)` : ''}`, state };
      if (c.kind === 'credits' && c.remaining <= 0) return { ok: false, reason: c.name === 'credits depleted' ? 'credits depleted' : 'credits exhausted', state };
    }
    return { ok: true, state };
  }

  /** Key-level summary (worst model) used by the poller and the admin API. */
  keyHeadroom(p: ProviderSpec, key: ProviderKey): CapacityState {
    const offered = p.limitScope === 'model' ? this.modelsOf(p, key) : [];
    const models = offered.length ? offered : ['*'];
    let worst: CapacityState | undefined;
    let best: CapacityState | undefined;
    for (const m of models) {
      const st = this.state(p, key, m);
      if (!worst || st.headroomRatio < worst.headroomRatio) worst = st;
      if (!best || st.headroomRatio > best.headroomRatio) best = st;
    }
    // For per-model limits the key is useful as long as any model has room.
    return p.limitScope === 'model' ? best! : worst!;
  }

  // ───────────────────────────── persistence ─────────────────────────────

  private markDirty(scope: string): void {
    this.dirty.add(scope);
    if (!this.store || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush().catch(() => {});
    }, this.persistDebounceMs);
    this.persistTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.store || !this.dirty.size) return;
    const entries: Array<{ scope: string; data: unknown }> = [];
    for (const k of this.dirty) {
      if (k.startsWith('credits|')) {
        const id = k.slice(8);
        const c = this.credits_.get(id);
        if (c) entries.push({ scope: k, data: { ...c, raw: undefined, limitOverrides: this.limitOverrides.get(id) } });
        continue;
      }
      const s = this.scopes.get(k);
      if (!s) continue;
      entries.push({
        scope: k,
        data: {
          ledger: s.ledger.snapshot(),
          reported: [...s.reported.values()],
          exhaustedUntil: s.exhaustedUntil,
          exhaustedReason: s.exhaustedReason,
          learned: s.learned,
          learnedAt: s.learnedAt,
          consecutive429: s.consecutive429,
          lastUpdated: s.lastUpdated,
        },
      });
    }
    this.dirty.clear();
    await this.store.saveCapacity(entries);
  }

  async load(): Promise<void> {
    if (!this.store) return;
    const providers = this.providers();
    for (const { scope, data } of await this.store.loadCapacity()) {
      const d = data as Record<string, any>;
      if (scope.startsWith('credits|')) {
        const id = scope.slice(8);
        this.credits_.set(id, d as KeyCredits);
        if (d.limitOverrides) this.limitOverrides.set(id, d.limitOverrides);
        continue;
      }
      const [pid] = scope.split('|');
      const p = providers.get(pid);
      if (!p) continue;
      const ledger = new Ledger(p.resetTimezone, p.limits.monthlyWindow ?? 'calendar');
      ledger.restore(d.ledger as LedgerSnapshot);
      this.scopes.set(scope, {
        ledger,
        reported: new Map((d.reported ?? []).map((w: Reported) => [`${w.metric}:${w.window}`, w])),
        exhaustedUntil: d.exhaustedUntil,
        exhaustedReason: d.exhaustedReason,
        learned: d.learned ?? {},
        learnedAt: d.learnedAt,
        consecutive429: d.consecutive429 ?? 0,
        lastUpdated: d.lastUpdated,
      });
    }
  }

  async close(): Promise<void> {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    await this.flush();
  }
}
