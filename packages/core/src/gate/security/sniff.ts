/** Magic-byte signatures. The gate trusts only these, never the caller's declared content type. */
interface Signature {
  mime: string;
  kind: 'image' | 'audio' | 'video';
  test: (b: Uint8Array) => boolean;
}

const at = (b: Uint8Array, off: number, bytes: number[]) => bytes.every((x, i) => b[off + i] === x);
const ascii = (b: Uint8Array, off: number, s: string) => at(b, off, [...s].map((c) => c.charCodeAt(0)));

const SIGNATURES: Signature[] = [
  { mime: 'image/png', kind: 'image', test: (b) => at(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { mime: 'image/jpeg', kind: 'image', test: (b) => at(b, 0, [0xff, 0xd8, 0xff]) },
  { mime: 'image/gif', kind: 'image', test: (b) => ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a') },
  { mime: 'image/webp', kind: 'image', test: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP') },
  { mime: 'audio/wav', kind: 'audio', test: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE') },
  { mime: 'audio/flac', kind: 'audio', test: (b) => ascii(b, 0, 'fLaC') },
  { mime: 'audio/ogg', kind: 'audio', test: (b) => ascii(b, 0, 'OggS') },
  { mime: 'audio/mpeg', kind: 'audio', test: (b) => ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) },
  { mime: 'audio/mp4', kind: 'audio', test: (b) => ascii(b, 4, 'ftyp') && (ascii(b, 8, 'M4A') || ascii(b, 8, 'M4B')) },
  { mime: 'video/mp4', kind: 'video', test: (b) => ascii(b, 4, 'ftyp') },
  { mime: 'video/webm', kind: 'video', test: (b) => at(b, 0, [0x1a, 0x45, 0xdf, 0xa3]) },
];

/** Media kinds acceptable for each expected upload kind (audio endpoints also take mp4/webm containers). */
const ACCEPT: Record<'image' | 'audio', ReadonlySet<Signature['kind']>> = {
  image: new Set(['image']),
  audio: new Set(['audio', 'video']),
};

export function sniff(b: Uint8Array): Signature | undefined {
  return SIGNATURES.find((s) => s.test(b));
}

export function acceptable(expect: 'image' | 'audio', b: Uint8Array): string | undefined {
  const s = sniff(b);
  return s && ACCEPT[expect].has(s.kind) ? s.mime : undefined;
}
