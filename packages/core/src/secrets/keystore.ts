import { randomUUID } from 'node:crypto';
import type { Store, StoredKeyRecord } from '../store/store.js';
import type { KeyValidation, MaskedKey, ProviderKey } from '../types.js';
import { maskSecret, open, seal } from './crypto.js';

export interface AddKeyInput {
  providerId: string;
  label?: string;
  secret?: string;
  fields?: Record<string, string>;
  baseUrl?: string;
}

/**
 * Where provider credentials come from. The public edition uses the encrypted local KeyStore;
 * other editions can supply e.g. a secrets-manager-backed source.
 */
export interface KeySource {
  list(): Promise<ProviderKey[]>;
  listMasked(): Promise<MaskedKey[]>;
  add?(input: AddKeyInput): Promise<MaskedKey>;
  remove?(id: string): Promise<boolean>;
  setValidation?(id: string, v: KeyValidation): Promise<void>;
}

export class EncryptedKeyStore implements KeySource {
  private cache?: ProviderKey[];

  constructor(
    private readonly store: Store,
    private readonly masterKey: Buffer,
  ) {}

  private aad(rec: Pick<StoredKeyRecord, 'id' | 'providerId'>): string {
    return `suprov:key:${rec.providerId}:${rec.id}`;
  }

  async list(): Promise<ProviderKey[]> {
    if (this.cache) return this.cache;
    const recs = await this.store.listKeys();
    this.cache = recs.map((r) => ({
      id: r.id,
      providerId: r.providerId,
      label: r.label,
      secret: r.ciphertext ? open(r, this.masterKey, this.aad(r)) : undefined,
      fields: r.fields,
      baseUrl: r.baseUrl,
      createdAt: r.createdAt,
    }));
    return this.cache;
  }

  async listMasked(): Promise<MaskedKey[]> {
    return (await this.store.listKeys()).map((r) => toMasked(r));
  }

  async add(input: AddKeyInput): Promise<MaskedKey> {
    const id = randomUUID();
    const base = { id, providerId: input.providerId };
    const sealed = input.secret ? seal(input.secret, this.masterKey, this.aad(base)) : { ciphertext: '', iv: '', tag: '' };
    const rec: StoredKeyRecord = {
      ...base,
      label: input.label?.trim() || `${input.providerId}-${id.slice(0, 4)}`,
      ...sealed,
      hint: maskSecret(input.secret),
      fields: input.fields ?? {},
      baseUrl: input.baseUrl,
      createdAt: Date.now(),
    };
    await this.store.putKey(rec);
    this.cache = undefined;
    return toMasked(rec);
  }

  async remove(id: string): Promise<boolean> {
    this.cache = undefined;
    return this.store.deleteKey(id);
  }

  async setValidation(id: string, v: KeyValidation): Promise<void> {
    const rec = await this.store.getKey(id);
    if (!rec) return;
    await this.store.putKey({ ...rec, lastValidation: v });
  }
}

function toMasked(r: StoredKeyRecord): MaskedKey {
  return {
    id: r.id,
    providerId: r.providerId,
    label: r.label,
    masked: r.hint,
    fields: r.fields,
    createdAt: r.createdAt,
    lastValidation: r.lastValidation as KeyValidation | undefined,
  };
}
