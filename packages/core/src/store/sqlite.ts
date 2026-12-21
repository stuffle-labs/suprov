import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ProviderSettings, Store, StoredKeyRecord, UsageBucket, UsageEvent, UsageSummary } from './store.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, label TEXT NOT NULL,
  ciphertext TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, hint TEXT NOT NULL,
  fields TEXT NOT NULL, base_url TEXT, created_at INTEGER NOT NULL, last_validation TEXT
);
CREATE TABLE IF NOT EXISTS capacity (scope TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS provider_settings (provider_id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage (
  ts INTEGER NOT NULL, request_id TEXT NOT NULL, endpoint TEXT NOT NULL, requested_model TEXT NOT NULL,
  provider_id TEXT, key_id TEXT, model TEXT, prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL, ok INTEGER NOT NULL, status INTEGER NOT NULL, attempts INTEGER NOT NULL,
  prediction_misses INTEGER NOT NULL, cost_usd REAL NOT NULL, reference_cost_usd REAL NOT NULL, client TEXT
);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);
`;

type Row = Record<string, unknown>;

export class SqliteStore implements Store {
  private db: DatabaseSync;

  constructor(private readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
  }

  async init(): Promise<void> {
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.db.exec(SCHEMA);
    if (this.path !== ':memory:') {
      for (const f of [this.path, `${this.path}-wal`, `${this.path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
    }
  }

  async close(): Promise<void> {
    if (this.db.isOpen) this.db.close();
  }

  async getKv<T>(key: string): Promise<T | undefined> {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as Row | undefined;
    return row ? (JSON.parse(String(row.v)) as T) : undefined;
  }

  async setKv(key: string, value: unknown): Promise<void> {
    this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, JSON.stringify(value));
  }

  private toKey(r: Row): StoredKeyRecord {
    return {
      id: String(r.id),
      providerId: String(r.provider_id),
      label: String(r.label),
      ciphertext: String(r.ciphertext),
      iv: String(r.iv),
      tag: String(r.tag),
      hint: String(r.hint),
      fields: JSON.parse(String(r.fields)),
      baseUrl: r.base_url == null ? undefined : String(r.base_url),
      createdAt: Number(r.created_at),
      lastValidation: r.last_validation == null ? undefined : JSON.parse(String(r.last_validation)),
    };
  }

  async listKeys(): Promise<StoredKeyRecord[]> {
    return (this.db.prepare('SELECT * FROM keys ORDER BY provider_id, created_at').all() as Row[]).map((r) => this.toKey(r));
  }

  async getKey(id: string): Promise<StoredKeyRecord | undefined> {
    const r = this.db.prepare('SELECT * FROM keys WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toKey(r) : undefined;
  }

  async putKey(k: StoredKeyRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO keys (id, provider_id, label, ciphertext, iv, tag, hint, fields, base_url, created_at, last_validation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id, label=excluded.label, ciphertext=excluded.ciphertext,
           iv=excluded.iv, tag=excluded.tag, hint=excluded.hint, fields=excluded.fields, base_url=excluded.base_url,
           last_validation=excluded.last_validation`,
      )
      .run(
        k.id,
        k.providerId,
        k.label,
        k.ciphertext,
        k.iv,
        k.tag,
        k.hint,
        JSON.stringify(k.fields ?? {}),
        k.baseUrl ?? null,
        k.createdAt,
        k.lastValidation === undefined ? null : JSON.stringify(k.lastValidation),
      );
  }

  async deleteKey(id: string): Promise<boolean> {
    return Number(this.db.prepare('DELETE FROM keys WHERE id = ?').run(id).changes) > 0;
  }

  async loadCapacity(): Promise<Array<{ scope: string; data: unknown }>> {
    return (this.db.prepare('SELECT scope, data FROM capacity').all() as Row[]).map((r) => ({ scope: String(r.scope), data: JSON.parse(String(r.data)) }));
  }

  async saveCapacity(entries: Array<{ scope: string; data: unknown }>): Promise<void> {
    if (!entries.length) return;
    const stmt = this.db.prepare(
      'INSERT INTO capacity (scope, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
    );
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const e of entries) stmt.run(e.scope, JSON.stringify(e.data), now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async getProviderSettings(): Promise<Record<string, Partial<ProviderSettings>>> {
    const out: Record<string, Partial<ProviderSettings>> = {};
    for (const r of this.db.prepare('SELECT provider_id, data FROM provider_settings').all() as Row[]) {
      out[String(r.provider_id)] = JSON.parse(String(r.data));
    }
    return out;
  }

  async putProviderSettings(providerId: string, s: Partial<ProviderSettings>): Promise<void> {
    const cur = (await this.getProviderSettings())[providerId] ?? {};
    this.db
      .prepare('INSERT INTO provider_settings (provider_id, data) VALUES (?, ?) ON CONFLICT(provider_id) DO UPDATE SET data = excluded.data')
      .run(providerId, JSON.stringify({ ...cur, ...s }));
  }

  async recordUsage(e: UsageEvent): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO usage (ts, request_id, endpoint, requested_model, provider_id, key_id, model, prompt_tokens, completion_tokens,
          latency_ms, ok, status, attempts, prediction_misses, cost_usd, reference_cost_usd, client)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.ts,
        e.requestId,
        e.endpoint,
        e.requestedModel,
        e.providerId ?? null,
        e.keyId ?? null,
        e.model ?? null,
        e.promptTokens,
        e.completionTokens,
        Math.round(e.latencyMs),
        e.ok ? 1 : 0,
        e.status,
        e.attempts,
        e.predictionMisses,
        e.costUsd,
        e.referenceCostUsd,
        e.client ?? null,
      );
  }

  async usageSummary(since: number): Promise<UsageSummary> {
    const t = this.db
      .prepare(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(ok),0) AS succeeded, COALESCE(SUM(prompt_tokens),0) AS pt,
          COALESCE(SUM(completion_tokens),0) AS ct, COALESCE(SUM(cost_usd),0) AS cost, COALESCE(SUM(reference_cost_usd),0) AS ref,
          COALESCE(SUM(attempts),0) AS attempts, COALESCE(SUM(prediction_misses),0) AS misses
         FROM usage WHERE ts >= ?`,
      )
      .get(since) as Row;
    const by = this.db
      .prepare(
        `SELECT provider_id, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens + completion_tokens),0) AS tokens,
          COALESCE(SUM(1 - ok),0) AS failures, COALESCE(AVG(latency_ms),0) AS lat
         FROM usage WHERE ts >= ? AND provider_id IS NOT NULL GROUP BY provider_id ORDER BY requests DESC`,
      )
      .all(since) as Row[];
    const requests = Number(t.requests);
    const succeeded = Number(t.succeeded);
    const attempts = Number(t.attempts);
    const misses = Number(t.misses);
    const cost = Number(t.cost);
    const ref = Number(t.ref);
    return {
      since,
      requests,
      succeeded,
      failed: requests - succeeded,
      promptTokens: Number(t.pt),
      completionTokens: Number(t.ct),
      costUsd: cost,
      referenceCostUsd: ref,
      savedUsd: Math.max(0, ref - cost),
      attempts,
      predictionMisses: misses,
      predictionMissRate: attempts > 0 ? misses / attempts : 0,
      byProvider: by.map((r) => ({
        providerId: String(r.provider_id),
        requests: Number(r.requests),
        tokens: Number(r.tokens),
        failures: Number(r.failures),
        avgLatencyMs: Math.round(Number(r.lat)),
      })),
    };
  }

  async usageSeries(since: number, bucketMs: number): Promise<UsageBucket[]> {
    const b = Math.max(60_000, Math.floor(bucketMs));
    const rows = this.db
      .prepare(
        `SELECT (ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS t, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens + completion_tokens),0) AS tokens,
          COALESCE(SUM(1 - ok),0) AS failures
         FROM usage WHERE ts >= ? GROUP BY t ORDER BY t`,
      )
      .all(b, b, since) as Row[];
    return rows.map((r) => ({ t: Number(r.t), requests: Number(r.requests), tokens: Number(r.tokens), failures: Number(r.failures) }));
  }
}
