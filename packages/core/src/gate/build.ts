import { randomUUID } from 'node:crypto';
import type { Tag } from '../catalogue/schema.js';
import type { PrivacyMode } from '../types.js';
import type { Operation, OperationKind, OperationPayloads, UploadedFile } from './operation.js';

export interface BuildOptions {
  principal?: string;
  claims?: Record<string, unknown>;
  sessionId?: string;
  privacy?: PrivacyMode;
  requireTags?: Tag[];
  uploads?: UploadedFile[];
  urls?: string[];
  origin?: string;
  signal?: AbortSignal;
  client?: string;
}

/** Builds an Operation for programmatic entry points (CLI, editions, tests). HTTP uses server/operations.ts. */
export function buildOperation<K extends OperationKind>(kind: K, payload: OperationPayloads[K], o: BuildOptions = {}): Operation<K> {
  const model = (payload as { model?: string }).model ?? '';
  return {
    id: randomUUID(),
    kind,
    principal: o.principal ?? 'local',
    claims: o.claims ?? {},
    requestedModel: model,
    payload,
    requirements: { tags: o.requireTags ?? [], privacy: o.privacy, sessionId: o.sessionId ?? (typeof (payload as { user?: unknown }).user === 'string' ? (payload as { user: string }).user : undefined) },
    context: { client: o.client ?? `${o.principal ?? 'local'}@internal`, signal: o.signal, receivedAt: Date.now(), origin: o.origin, uploads: o.uploads ?? [], urls: o.urls ?? [], bytes: JSON.stringify(payload).length },
  };
}
