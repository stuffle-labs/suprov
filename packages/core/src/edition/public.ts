import { safeEqual } from '../secrets/crypto.js';
import { EncryptedKeyStore } from '../secrets/keystore.js';
import type { RoutingPolicyPatch } from '../config.js';
import type { AuthProvider, EditionContext, EditionPlugin, PolicySource } from './types.js';

export function bearerToken(req: Request): string | undefined {
  const h = req.headers.get('authorization');
  if (!h) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim();
}

/** Local single-user auth: one random access token stored in the config file. */
export function localTokenAuth(ctx: EditionContext): AuthProvider {
  return {
    authenticate(req) {
      if (!ctx.config.requireToken) return { ok: true, principal: 'local' };
      const expected = ctx.config.accessToken;
      const got = bearerToken(req);
      if (!expected || !got || !safeEqual(got, expected)) {
        return { ok: false, status: 401, message: 'missing or invalid access token (Authorization: Bearer <token>)' };
      }
      return { ok: true, principal: 'local' };
    },
  };
}

/** Routing policy edits made through the admin API, persisted in the local store. */
export function storePolicySource(ctx: EditionContext): PolicySource {
  return {
    get: () => ctx.store.getKv<RoutingPolicyPatch>('routing'),
    put: (p) => ctx.store.setKv('routing', p),
  };
}

export const publicEdition: EditionPlugin = {
  name: 'public',
  keySource: (ctx) => new EncryptedKeyStore(ctx.store, ctx.masterKey),
  auth: localTokenAuth,
  policySource: storePolicySource,
  // No telemetry in the public edition: nothing leaves the machine except calls to providers you configure.
  telemetry: () => ({ event() {} }),
};
