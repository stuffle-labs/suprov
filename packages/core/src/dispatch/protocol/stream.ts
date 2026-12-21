import { crc32 } from 'node:zlib';
import { parseSse } from '../../util/sse.js';
import { UpstreamError } from './types.js';

/** One framed upstream stream event, before semantic mapping. `data` is parsed JSON when possible. */
export interface StreamEvent {
  event?: string;
  data: unknown;
  raw?: string;
}

/** Splits an upstream byte stream into events. Semantic mapping to chat chunks is a separate part. */
export interface StreamDecoder {
  readonly id: string;
  readonly accept: string;
  decode(body: ReadableStream<Uint8Array>): AsyncIterable<StreamEvent>;
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** text/event-stream (OpenAI, Anthropic, Cohere, Gemini `alt=sse`, watsonx). */
export class SseDecoder implements StreamDecoder {
  readonly id = 'sse';
  readonly accept = 'text/event-stream';
  async *decode(body: ReadableStream<Uint8Array>): AsyncIterable<StreamEvent> {
    for await (const ev of parseSse(body)) yield { event: ev.event, data: ev.data === '[DONE]' ? '[DONE]' : tryJson(ev.data), raw: ev.data };
  }
}

/** Newline-delimited JSON (Ollama native, some job APIs). */
export class NdjsonDecoder implements StreamDecoder {
  readonly id = 'ndjson';
  readonly accept = 'application/x-ndjson';
  async *decode(body: ReadableStream<Uint8Array>): AsyncIterable<StreamEvent> {
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) yield { data: tryJson(line), raw: line };
      }
    }
    const rest = (buf + dec.decode()).trim();
    if (rest) yield { data: tryJson(rest), raw: rest };
  }
}

/** A decoded `application/vnd.amazon.eventstream` message. */
export interface EventStreamMessage {
  headers: Record<string, string | number | boolean>;
  payload: Uint8Array;
}

/**
 * Decodes AWS event-stream binary framing: prelude (total length, headers length, prelude CRC), headers,
 * payload, message CRC. Both CRCs are verified.
 */
export function* decodeEventStreamFrames(buf: Uint8Array): Generator<EventStreamMessage, number> {
  let off = 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (buf.length - off >= 16) {
    const total = view.getUint32(off);
    if (total < 16 || total > 16 * 1024 * 1024) throw new UpstreamError(`event-stream: bad frame length ${total}`, 'server');
    if (buf.length - off < total) break;
    const headersLen = view.getUint32(off + 4);
    if (crc32(buf.subarray(off, off + 8)) !== view.getUint32(off + 8)) throw new UpstreamError('event-stream: prelude CRC mismatch', 'server');
    if (crc32(buf.subarray(off, off + total - 4)) !== view.getUint32(off + total - 4)) throw new UpstreamError('event-stream: message CRC mismatch', 'server');
    const headers: EventStreamMessage['headers'] = {};
    let h = off + 12;
    const hEnd = h + headersLen;
    while (h < hEnd) {
      const nameLen = buf[h];
      const name = new TextDecoder().decode(buf.subarray(h + 1, h + 1 + nameLen));
      h += 1 + nameLen;
      const type = buf[h++];
      const read = HEADER_READERS[type];
      if (!read) throw new UpstreamError(`event-stream: unsupported header type ${type}`, 'server');
      const [value, size] = read(view, buf, h);
      headers[name] = value;
      h += size;
    }
    yield { headers, payload: buf.subarray(hEnd, off + total - 4) };
    off += total;
  }
  return off;
}

type HeaderReader = (v: DataView, b: Uint8Array, at: number) => [string | number | boolean, number];
const HEADER_READERS: Record<number, HeaderReader> = {
  0: () => [true, 0],
  1: () => [false, 0],
  2: (v, _b, at) => [v.getInt8(at), 1],
  3: (v, _b, at) => [v.getInt16(at), 2],
  4: (v, _b, at) => [v.getInt32(at), 4],
  5: (v, _b, at) => [Number(v.getBigInt64(at)), 8],
  6: (v, b, at) => {
    const n = v.getUint16(at);
    return [Buffer.from(b.subarray(at + 2, at + 2 + n)).toString('base64'), 2 + n];
  },
  7: (v, b, at) => {
    const n = v.getUint16(at);
    return [new TextDecoder().decode(b.subarray(at + 2, at + 2 + n)), 2 + n];
  },
  8: (v, _b, at) => [Number(v.getBigInt64(at)), 8],
  9: (_v, b, at) => [Buffer.from(b.subarray(at, at + 16)).toString('hex'), 16],
};

/** Encodes one event-stream message (string headers only); the inverse of the decoder above. */
export function encodeEventStreamFrame(headers: Record<string, string>, payload: Uint8Array | string): Uint8Array {
  const enc = new TextEncoder();
  const p = typeof payload === 'string' ? enc.encode(payload) : payload;
  const hParts: number[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const kb = enc.encode(k);
    const vb = enc.encode(v);
    hParts.push(kb.length, ...kb, 7, (vb.length >> 8) & 0xff, vb.length & 0xff, ...vb);
  }
  const total = 12 + hParts.length + p.length + 4;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, total);
  v.setUint32(4, hParts.length);
  v.setUint32(8, crc32(out.subarray(0, 8)));
  out.set(hParts, 12);
  out.set(p, 12 + hParts.length);
  v.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

/** AWS event-stream (Bedrock ConverseStream). Exceptions arrive as `:message-type: exception` frames. */
export class BedrockEventStreamDecoder implements StreamDecoder {
  readonly id = 'bedrock-eventstream';
  readonly accept = 'application/vnd.amazon.eventstream';
  async *decode(body: ReadableStream<Uint8Array>): AsyncIterable<StreamEvent> {
    let buf: Uint8Array = new Uint8Array(0);
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf);
      merged.set(chunk, buf.length);
      buf = merged;
      const frames = decodeEventStreamFrames(buf);
      let n = frames.next();
      while (!n.done) {
        const msg = n.value;
        const text = new TextDecoder().decode(msg.payload);
        const type = String(msg.headers[':message-type'] ?? 'event');
        const name = String(msg.headers[':event-type'] ?? msg.headers[':exception-type'] ?? '');
        if (type === 'exception' || type === 'error') {
          const kind = /throttl/i.test(name) ? 'rate_limit' : 'server';
          throw new UpstreamError(`bedrock stream ${name}: ${text.slice(0, 200)}`, kind);
        }
        yield { event: name, data: tryJson(text), raw: text };
        n = frames.next();
      }
      buf = buf.slice(n.value);
    }
  }
}

export class StreamDecoderRegistry {
  private readonly byId = new Map<string, StreamDecoder>();
  constructor() {
    for (const d of [new SseDecoder(), new NdjsonDecoder(), new BedrockEventStreamDecoder()]) this.register(d);
  }
  register(d: StreamDecoder): void {
    this.byId.set(d.id, d);
  }
  get(id: string): StreamDecoder | undefined {
    return this.byId.get(id);
  }
}
