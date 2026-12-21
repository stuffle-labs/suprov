import type { UploadedFile } from '../../../gate/operation.js';
import type { ImageData } from '../types.js';

export function blobOf(f: UploadedFile): Blob {
  return new Blob([f.data as Uint8Array<ArrayBuffer>], { type: f.sniffedType ?? f.declaredType ?? 'application/octet-stream' });
}

export function b64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64');
}

/** Parses `WxH` sizes; falls back to the given default. */
export function parseSize(size: string | undefined, fallback = 1024): { width: number; height: number } {
  const m = /^(\d{2,5})x(\d{2,5})$/.exec(size ?? '');
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: fallback, height: fallback };
}

/** Upstream binary image → OpenAI image datum. */
export function imageDatum(bytes: Uint8Array, mime = 'image/png'): ImageData {
  return { b64_json: b64(bytes), mime };
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
