import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type Resolver = (host: string) => Promise<string[]>;

export const dnsResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

const V4_PRIVATE: Array<[number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 CGNAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local (cloud metadata)
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15 benchmarking
  [0xe0000000, 3], // multicast + reserved
];

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
}

const v4Private = (n: number) => V4_PRIVATE.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));

/** Eight 16-bit groups of an IPv6 address (a trailing dotted quad is folded in), or undefined if malformed. */
function v6Groups(ip: string): number[] | undefined {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (quad) {
    if (isIP(quad[1]) !== 4) return undefined;
    const n = v4ToInt(quad[1]);
    s = s.slice(0, -quad[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const part = (h: string) => (h ? h.split(':').map((g) => parseInt(g, 16)) : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return undefined;
  const g = [...head, ...Array(fill).fill(0), ...tail];
  return g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : undefined;
}

const v4Of = (hi: number, lo: number) => ((hi << 16) | lo) >>> 0;
const zeros = (g: number[], from: number, to: number) => g.slice(from, to).every((x) => x === 0);

/**
 * IPv6 ranges that embed an IPv4 address (checked against the IPv4 table) or are never public. Data, not
 * branches: each row is a prefix test plus what the address means.
 */
const V6_RULES: Array<{ when: (g: number[]) => boolean; private: (g: number[]) => boolean }> = [
  { when: (g) => zeros(g, 0, 5) && g[5] === 0xffff, private: (g) => v4Private(v4Of(g[6], g[7])) }, // ::ffff:a.b.c.d (mapped)
  { when: (g) => zeros(g, 0, 4) && g[4] === 0xffff && g[5] === 0, private: (g) => v4Private(v4Of(g[6], g[7])) }, // ::ffff:0:a.b.c.d (translated)
  { when: (g) => zeros(g, 0, 6), private: (g) => v4Private(v4Of(g[6], g[7])) }, // ::a.b.c.d (compatible), ::, ::1
  { when: (g) => g[0] === 0x64 && g[1] === 0xff9b && zeros(g, 2, 6), private: (g) => v4Private(v4Of(g[6], g[7])) }, // 64:ff9b::/96 NAT64
  { when: (g) => g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1, private: () => true }, // 64:ff9b:1::/48 local NAT64
  { when: (g) => g[0] === 0x2002, private: (g) => v4Private(v4Of(g[1], g[2])) }, // 2002::/16 6to4
  { when: (g) => g[0] === 0x2001 && g[1] === 0, private: () => true }, // 2001::/32 Teredo (embedded address is obfuscated)
  { when: (g) => g[0] === 0x2001 && g[1] === 0xdb8, private: () => true }, // documentation
  { when: (g) => (g[0] & 0xfe00) === 0xfc00, private: () => true }, // fc00::/7 unique local
  { when: (g) => (g[0] & 0xffc0) === 0xfe80, private: () => true }, // fe80::/10 link-local
  { when: (g) => (g[0] & 0xffc0) === 0xfec0, private: () => true }, // fec0::/10 site-local (deprecated)
  { when: (g) => (g[0] & 0xff00) === 0xff00, private: () => true }, // multicast
];

export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip.replace(/%.*$/, ''));
  if (family === 4) return v4Private(v4ToInt(ip));
  if (family !== 6) return true;
  const g = v6Groups(ip);
  if (!g) return true;
  const rule = V6_RULES.find((r) => r.when(g));
  return rule ? rule.private(g) : false;
}

export interface UrlVerdict {
  ok: boolean;
  reason?: string;
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/**
 * Checks a caller-supplied URL: only http(s), no credentials in the URL, and the host must not be or
 * resolve to a private, loopback, link-local or metadata address.
 */
export async function checkUrl(raw: string, resolve: Resolver = dnsResolver): Promise<UrlVerdict> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid URL' };
  }
  if (!ALLOWED_SCHEMES.has(u.protocol)) return { ok: false, reason: `scheme ${u.protocol} not allowed` };
  if (u.username || u.password) return { ok: false, reason: 'credentials in URL not allowed' };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return { ok: false, reason: 'private host' };
  let addrs: string[];
  try {
    addrs = isIP(host) ? [host] : await resolve(host);
  } catch {
    return { ok: false, reason: 'URL host does not resolve' };
  }
  return addrs.some(isPrivateAddress) ? { ok: false, reason: 'URL resolves to a private address' } : { ok: true };
}
