import { ComfyWorkflowEngine, WorkflowImageCodec, WorkflowImageEditCodec, WorkflowRunCodec } from '../workflow/comfy.js';
import type { AnyCodec } from './protocol.js';
import { AnthropicChatCodec, AnthropicChatStreamCodec } from './codecs/anthropic.js';
import { AsyncJobCodec, assemblyaiTranscriptionProfile, falQueueImageProfile, replicateImageProfile } from './codecs/async-job.js';
import { DeepgramListenCodec, DeepgramSpeakCodec, RawAudioTranscriptionCodec } from './codecs/audio.js';
import { BedrockConverseCodec, BedrockConverseStreamCodec, BedrockEmbeddingsCodec } from './codecs/bedrock.js';
import { PromptToImageCodec, cloudflareImageShape, hfImageShape } from './codecs/binary-images.js';
import { CohereChatCodec, CohereChatStreamCodec, CohereEmbeddingsCodec } from './codecs/cohere.js';
import { GeminiChatCodec, GeminiChatStreamCodec, ImagenCodec, VertexEmbeddingsCodec } from './codecs/gemini.js';
import {
  OpenAIChatCodec,
  OpenAIChatStreamCodec,
  OpenAIEmbeddingsCodec,
  OpenAIImageEditCodec,
  OpenAIImagesCodec,
  OpenAISpeechCodec,
  OpenAITranscriptionCodec,
} from './codecs/openai.js';
import { OpenAIVideoCancelCodec, OpenAIVideoCreateCodec, OpenAIVideoStatusCodec } from './codecs/video.js';
import { WatsonxEmbeddingsCodec } from './codecs/watsonx.js';
import { CURATED_LISTINGS, CuratedListingCodec, LISTING_SHAPES, ListingCodec, NoListingCodec, TIERED_LISTINGS, TieredListingCodec } from './codecs/listing.js';

/** Every operation codec by id. YAML `protocol.operations` selects from here; presets reference ids too. */
export class CodecRegistry {
  private readonly byId = new Map<string, AnyCodec>();

  constructor() {
    const comfy = new ComfyWorkflowEngine();
    const all: AnyCodec[] = [
      new OpenAIChatCodec(),
      new OpenAIChatStreamCodec(),
      new OpenAIEmbeddingsCodec(),
      new OpenAIImagesCodec(),
      new OpenAIImageEditCodec(),
      new OpenAITranscriptionCodec(),
      new OpenAISpeechCodec(),
      new OpenAIVideoCreateCodec(),
      new OpenAIVideoStatusCodec(),
      new OpenAIVideoCancelCodec(),
      ...LISTING_SHAPES.map((s) => new ListingCodec(s)),
      ...TIERED_LISTINGS.map((t) => new TieredListingCodec(t.id, t.tiers)),
      ...CURATED_LISTINGS.map((c) => new CuratedListingCodec(c.id, c.probe)),
      new NoListingCodec(),
      new AnthropicChatCodec(),
      new AnthropicChatStreamCodec(),
      new CohereChatCodec(),
      new CohereChatStreamCodec(),
      new CohereEmbeddingsCodec(),
      new GeminiChatCodec(),
      new GeminiChatStreamCodec(),
      new ImagenCodec(),
      new VertexEmbeddingsCodec(),
      new BedrockConverseCodec(),
      new BedrockConverseStreamCodec(),
      new BedrockEmbeddingsCodec(),
      new WatsonxEmbeddingsCodec(),
      new PromptToImageCodec('cloudflare-image', cloudflareImageShape),
      new PromptToImageCodec('hf-inference-image', hfImageShape),
      new AsyncJobCodec(replicateImageProfile),
      new AsyncJobCodec(falQueueImageProfile),
      new AsyncJobCodec(assemblyaiTranscriptionProfile),
      new DeepgramListenCodec(),
      new DeepgramSpeakCodec(),
      new RawAudioTranscriptionCodec('cloudflare-whisper', (b) => ({ text: b?.result?.text ?? '', duration: b?.result?.transcription_info?.duration })),
      new WorkflowRunCodec(comfy),
      new WorkflowImageCodec(comfy),
      new WorkflowImageEditCodec(comfy),
    ];
    for (const c of all) this.register(c);
  }

  register(c: AnyCodec): void {
    this.byId.set(c.id, c);
  }

  get(id: string): AnyCodec | undefined {
    return this.byId.get(id);
  }
}
