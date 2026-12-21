import type { SpeechRequest, TranscriptionRequest } from '../../../gate/operation.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import type { ProtocolContext } from '../types.js';

/** Deepgram pre-recorded: raw audio body to `/listen?model=…`. */
export class DeepgramListenCodec implements OperationCodec<'audio-transcription'> {
  readonly id = 'deepgram-listen';
  readonly op = 'audio-transcription' as const;
  async run(req: TranscriptionRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'audio-transcription'>> {
    const vars: Record<string, string> = { language: req.language ?? '' };
    const { res, latencyMs, body } = await parts.transport.json<any>('transcriptions', ctx, {
      body: req.file.data,
      headers: { 'content-type': req.file.sniffedType ?? req.file.declaredType ?? 'application/octet-stream' },
      vars,
    });
    const alt = body.results?.channels?.[0]?.alternatives?.[0] ?? {};
    const duration = body.metadata?.duration;
    return { status: res.status, headers: res.headers, latencyMs, response: { text: alt.transcript ?? '', language: body.results?.channels?.[0]?.detected_language, duration }, durationSec: duration };
  }
}

/** Deepgram Aura TTS: `POST /speak?model=…` with `{ text }`, audio bytes back. */
export class DeepgramSpeakCodec implements OperationCodec<'speech'> {
  readonly id = 'deepgram-speak';
  readonly op = 'speech' as const;
  async run(req: SpeechRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'speech'>> {
    const { res, latencyMs } = await parts.transport.send('speech', ctx, { body: { text: req.input }, accept: 'audio/*' });
    return { status: res.status, headers: res.headers, latencyMs, audio: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'audio/mpeg' };
  }
}

/** Raw audio body in, JSON transcript out; `text` extracts the transcript (Cloudflare Workers AI whisper). */
export class RawAudioTranscriptionCodec implements OperationCodec<'audio-transcription'> {
  readonly op = 'audio-transcription' as const;
  constructor(
    readonly id: string,
    private readonly text: (body: any) => { text: string; duration?: number; language?: string },
  ) {}
  async run(req: TranscriptionRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'audio-transcription'>> {
    const { res, latencyMs, body } = await parts.transport.json<any>('transcriptions', ctx, { body: req.file.data, headers: { 'content-type': req.file.sniffedType ?? 'application/octet-stream' } });
    const r = this.text(body);
    return { status: res.status, headers: res.headers, latencyMs, response: r, durationSec: r.duration };
  }
}
