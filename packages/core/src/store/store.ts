/**
 * Persistence seam. The public edition ships a node:sqlite implementation; other editions may
 * provide their own (e.g. Postgres). All methods are async so network-backed stores fit.
 */
export interface StoredKeyRecord {
  id: string;
  providerId: string;
  label: string;
  /** AES-256-GCM ciphertext (base64) of the secret; empty string for key-less entries. */
  ciphertext: string;
  iv: string;
  tag: string;
  /** Last 4 characters + prefix hint, kept for masking without decrypting. */
  hint: string;
  fields: Record<string, string>;
  baseUrl?: string;
  createdAt: number;
  lastValidation?: unknown;
}

export interface UsageEvent {
  ts: number;
  requestId: string;
  /** Operation kind (`chat`, `embeddings`, `image-generation`, …). */
  endpoint: string;
  requestedModel: string;
  providerId?: string;
  keyId?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  ok: boolean;
  status: number;
  attempts: number;
  predictionMisses: number;
  costUsd: number;
  referenceCostUsd: number;
  client?: string;
}

export interface UsageSummary {
  since: number;
  requests: number;
  succeeded: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  referenceCostUsd: number;
  savedUsd: number;
  attempts: number;
  predictionMisses: number;
  predictionMissRate: number;
  byProvider: Array<{ providerId: string; requests: number; tokens: number; failures: number; avgLatencyMs: number }>;
}

export interface UsageBucket {
  /** Bucket start (epoch ms). */
  t: number;
  requests: number;
  tokens: number;
  failures: number;
}

export interface ProviderSettings {
  enabled: boolean;
  priority: number;
  /** Which models of this provider may be called at all (null: no gate). Enforced at the transport. */
  modelGate: import('../dispatch/protocol/model-gate.js').ModelGateRule | null;
}

export interface Store {
  init(): Promise<void>;
  close(): Promise<void>;

  getKv<T = unknown>(key: string): Promise<T | undefined>;
  setKv(key: string, value: unknown): Promise<void>;

  listKeys(): Promise<StoredKeyRecord[]>;
  getKey(id: string): Promise<StoredKeyRecord | undefined>;
  putKey(rec: StoredKeyRecord): Promise<void>;
  deleteKey(id: string): Promise<boolean>;

  /** Capacity + ledger snapshots, keyed by scope string. */
  loadCapacity(): Promise<Array<{ scope: string; data: unknown }>>;
  saveCapacity(entries: Array<{ scope: string; data: unknown }>): Promise<void>;

  getProviderSettings(): Promise<Record<string, Partial<ProviderSettings>>>;
  putProviderSettings(providerId: string, s: Partial<ProviderSettings>): Promise<void>;

  recordUsage(e: UsageEvent): Promise<void>;
  usageSummary(since: number): Promise<UsageSummary>;
  /** Requests/tokens grouped into fixed buckets (optional; the dashboard charts it when present). */
  usageSeries?(since: number, bucketMs: number): Promise<UsageBucket[]>;
}
