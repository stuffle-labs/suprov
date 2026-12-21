import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

export interface Sealed {
  ciphertext: string;
  iv: string;
  tag: string;
}

export function seal(plaintext: string, key: Buffer, aad = 'suprov:v1'): Sealed {
  if (key.length !== 32) throw new Error('master key must be 32 bytes');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return { ciphertext: ct.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

export function open(s: Sealed, key: Buffer, aad = 'suprov:v1'): string {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, 'base64'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(s.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(s.ciphertext, 'base64')), d.final()]).toString('utf8');
}

/** `sk-…abcd` style mask. Never reveals more than a short prefix and the last 4 characters. */
export function maskSecret(secret: string | undefined): string {
  if (!secret) return '';
  const tail = secret.length > 8 ? secret.slice(-4) : '';
  const m = /^([A-Za-z]{2,6}[-_])/.exec(secret);
  const prefix = m && secret.length > 12 ? m[1].replace(/[-_]$/, '') + '-' : '';
  return `${prefix}…${tail}`;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function randomToken(prefix = 'spv_'): string {
  return prefix + randomBytes(24).toString('base64url');
}
