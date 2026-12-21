import type { Quirks } from '../../catalogue/schema.js';
import type { EndpointTable } from './endpoints.js';
import type { ProtocolOp } from './protocol.js';

/**
 * A protocol preset: the default composition for one `apiStyle`. Provider YAML can override any part with
 * `protocol:` and `quirks:`. Adding an API style means adding a row here (and codecs if the wire format is
 * new) — nothing else in the gateway changes.
 */
export interface ProtocolPreset {
  /** Default auth strategy; when absent the catalogue `auth.type` decides. */
  auth?: string;
  authOptions?: Record<string, string | number | boolean>;
  endpoints: EndpointTable;
  stream: string;
  tools: string;
  quota: string[];
  errors: string;
  quirks?: Quirks;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** Operation → codec id. */
  operations: Partial<Record<ProtocolOp, string>>;
  /** Shown when the preset has no inference operations. */
  unsupportedReason?: string;
}

const OPENAI_PATHS = {
  chat: '{base}/chat/completions',
  embeddings: '{base}/embeddings',
  models: '{base}/models',
  images: '{base}/images/generations',
  'images-edit': '{base}/images/edits',
  transcriptions: '{base}/audio/transcriptions',
  speech: '{base}/audio/speech',
  videos: '{base}/videos',
  video: '{base}/videos/{id}',
  'video-cancel': '{base}/videos/{id}/cancel',
  'video-content': '{base}/videos/{id}/content',
};

/** OpenAI videos API codecs; providers opt in with `protocol.operations` (no OpenAI-compatible server is assumed to have it). */
export const OPENAI_VIDEO_OPS: ProtocolPreset['operations'] = {
  'video-generation': 'openai-video-create',
  'video-status': 'openai-video-status',
  'video-cancel': 'openai-video-cancel',
};

const OPENAI_OPS: ProtocolPreset['operations'] = {
  chat: 'openai-chat',
  'chat-stream': 'openai-chat-stream',
  embeddings: 'openai-embeddings',
  models: 'openai-models',
  'image-generation': 'openai-images',
  'image-edit': 'openai-image-edit',
  'audio-transcription': 'openai-transcription',
  speech: 'openai-speech',
};

const OPENAI: ProtocolPreset = { endpoints: { paths: OPENAI_PATHS }, stream: 'sse', tools: 'openai', quota: ['ratelimit-headers'], errors: 'http-status', operations: OPENAI_OPS };

const NONE: ProtocolPreset = { endpoints: { paths: {} }, stream: 'sse', tools: 'openai', quota: ['ratelimit-headers'], errors: 'http-status', operations: {} };

export const PROTOCOL_PRESETS: Record<string, ProtocolPreset> = {
  openai: OPENAI,

  /** Google AI Studio: chat through the OpenAI-compatible endpoint; Imagen through the native `:predict`. */
  gemini: {
    ...OPENAI,
    // The API-key header is accepted by both the OpenAI-compatible and the native endpoints.
    auth: 'header',
    authOptions: { header: 'x-goog-api-key' },
    endpoints: { paths: { ...OPENAI_PATHS, images: '{base-1}/models/{model}:predict' } },
    quota: ['ratelimit-headers', 'google-rpc'],
    quirks: { dropFields: ['user', 'logit_bias'], modelIdTransform: 'strip-models-prefix' },
    operations: { ...OPENAI_OPS, 'image-generation': 'imagen' },
  },

  anthropic: {
    endpoints: { paths: { chat: '{base}/messages', models: '{base}/models' } },
    stream: 'sse',
    tools: 'anthropic',
    quota: ['ratelimit-headers'],
    errors: 'http-status',
    operations: { chat: 'anthropic-chat', 'chat-stream': 'anthropic-chat-stream', models: 'openai-models' },
  },

  cohere: {
    endpoints: { paths: { chat: '{base}/chat', embeddings: '{base}/embed', models: '{base-1}/v1/models?page_size=1000' } },
    stream: 'sse',
    tools: 'cohere',
    quota: ['ratelimit-headers'],
    errors: 'http-status',
    operations: { chat: 'cohere-chat', 'chat-stream': 'cohere-chat-stream', embeddings: 'cohere-embeddings', models: 'cohere-models' },
  },

  /** Cloudflare Workers AI: OpenAI-compatible chat/embeddings, native `/ai/run/{model}` for images and whisper. */
  cloudflare: {
    ...OPENAI,
    endpoints: { paths: { ...OPENAI_PATHS, models: '{base-1}/models/search?per_page=100', images: '{base-1}/run/{model-raw}', transcriptions: '{base-1}/run/{model-raw}' } },
    quirks: { dropFields: ['user'] },
    operations: { ...OPENAI_OPS, models: 'cloudflare-models', 'image-generation': 'cloudflare-image', 'audio-transcription': 'cloudflare-whisper', 'image-edit': undefined, speech: undefined },
  },

  /**
   * Azure OpenAI / AI Foundry: v1 URLs by default; deployment URLs when the key carries `apiVersion`. Discovery
   * is tiered: Foundry project deployments (key field `project`) → data-plane deployments → the catalogue.
   */
  'azure-openai': {
    ...OPENAI,
    auth: 'azure-api-key',
    // Current Azure/Foundry deployments (GPT-5+, reasoning models) reject max_tokens
    quirks: { renameFields: { max_tokens: 'max_completion_tokens' } },
    operations: { ...OPENAI_OPS, models: 'foundry-deployments' },
    endpoints: {
      paths: {
        ...OPENAI_PATHS,
        'project-deployments': '{base-2}/api/projects/{project}/deployments?api-version=2025-05-15-preview',
        deployments: '{base-1}/deployments?api-version=2024-10-21',
      },
      fieldVariants: {
        apiVersion: {
          chat: '{base-1}/deployments/{model}/chat/completions?api-version={apiVersion}',
          embeddings: '{base-1}/deployments/{model}/embeddings?api-version={apiVersion}',
          models: '{base-1}/models?api-version={apiVersion}',
          images: '{base-1}/deployments/{model}/images/generations?api-version={apiVersion}',
          transcriptions: '{base-1}/deployments/{model}/audio/transcriptions?api-version={apiVersion}',
        },
      },
    },
  },

  /** AWS Bedrock Converse / ConverseStream with SigV4 and the binary event-stream. */
  bedrock: {
    auth: 'aws-sigv4',
    authOptions: { service: 'bedrock' },
    endpoints: {
      paths: {
        chat: '{base}/model/{model}/converse',
        'chat-stream': '{base}/model/{model}/converse-stream',
        invoke: '{base}/model/{model}/invoke',
        models: 'https://bedrock.{region}.amazonaws.com/foundation-models',
      },
    },
    stream: 'bedrock-eventstream',
    tools: 'bedrock',
    quota: ['ratelimit-headers'],
    errors: 'aws',
    operations: { chat: 'bedrock-converse', 'chat-stream': 'bedrock-converse-stream', embeddings: 'bedrock-embeddings', models: 'bedrock-models' },
  },

  /** Vertex AI: Gemini native mappers + service-account OAuth; endpoints from project/region. */
  vertex: {
    auth: 'google-service-account',
    endpoints: {
      paths: {
        chat: '{base}/publishers/google/models/{model}:generateContent',
        'chat-stream': '{base}/publishers/google/models/{model}:streamGenerateContent?alt=sse',
        embeddings: '{base}/publishers/google/models/{model}:predict',
        images: '{base}/publishers/google/models/{model}:predict',
        models: '{base-5}/v1beta1/publishers/google/models',
      },
    },
    stream: 'sse',
    tools: 'gemini',
    quota: ['ratelimit-headers', 'google-rpc'],
    errors: 'http-status',
    operations: { chat: 'gemini-chat', 'chat-stream': 'gemini-chat-stream', embeddings: 'vertex-embeddings', 'image-generation': 'imagen', models: 'vertex-publisher-models' },
  },

  /** A video-generation server speaking the OpenAI videos API (`/videos`, `/videos/{id}`, cancel, content) plus `/models`. */
  'openai-video': { ...OPENAI, operations: { models: 'openai-models', ...OPENAI_VIDEO_OPS } },

  /**
   * Vertex AI with an API key (`x-goog-api-key`): chat through the OpenAI-compatible endpoint of
   * `projects/{project}/locations/{location}` (models addressed as `google/<id>`). API keys cannot list publisher
   * models, so discovery is the curated hint list, validated with a free `countTokens` call.
   */
  'vertex-apikey': {
    ...OPENAI,
    auth: 'header',
    authOptions: { header: 'x-goog-api-key' },
    endpoints: { paths: { chat: '{base}/endpoints/openapi/chat/completions', 'count-tokens': '{base}/publishers/google/models/{model}:countTokens' } },
    quota: ['ratelimit-headers', 'google-rpc'],
    quirks: { dropFields: ['user', 'logit_bias'], modelTemplate: 'google/{model}' },
    operations: { chat: 'openai-chat', 'chat-stream': 'openai-chat-stream', models: 'vertex-curated' },
  },

  /** IBM watsonx.ai: the OpenAI codecs plus declarative quirks; IAM API-key → bearer exchange. */
  watsonx: {
    ...OPENAI,
    auth: 'iam-token-exchange',
    endpoints: { paths: { chat: '{base}/text/chat', 'chat-stream': '{base}/text/chat_stream', embeddings: '{base}/text/embeddings', models: '{base}/foundation_model_specs' } },
    query: { version: '2024-10-08' },
    quirks: { renameFields: { model: 'model_id' }, injectFields: { project_id: '{projectId}' }, streamUsage: false },
    operations: { chat: 'openai-chat', 'chat-stream': 'openai-chat-stream', embeddings: 'watsonx-embeddings', models: 'watsonx-models' },
  },

  deepgram: {
    ...NONE,
    endpoints: { paths: { transcriptions: '{base}/listen?model={model}&smart_format=true&detect_language=true', speech: '{base}/speak?model={model}', models: '{base}/models' } },
    operations: { 'audio-transcription': 'deepgram-listen', speech: 'deepgram-speak', models: 'deepgram-models' },
  },

  assemblyai: {
    ...NONE,
    endpoints: { paths: { upload: '{base}/upload', transcriptions: '{base}/transcript', transcript: '{base}/transcript/{id}', models: '{base}/transcript?limit=1' } },
    operations: { 'audio-transcription': 'assemblyai-transcript', models: 'none' },
  },

  replicate: {
    ...NONE,
    endpoints: { paths: { images: '{base}/models/{model-raw}/predictions', models: '{base}/account' } },
    operations: { 'image-generation': 'replicate-prediction', models: 'none' },
  },

  fal: {
    ...NONE,
    endpoints: { paths: { images: '{base}/{model-raw}' } },
    operations: { 'image-generation': 'fal-queue', models: 'none' },
  },

  /** ComfyUI: no model listing — the configured workflow templates are its models; `/queue` validates the URL and gives capacity. */
  comfyui: {
    ...NONE,
    auth: 'none',
    endpoints: {
      paths: {
        prompt: '{base}/prompt',
        history: '{base}/history/{id}',
        view: '{base}/view?filename={filename}&subfolder={subfolder}&type={type}',
        upload: '{base}/upload/image',
        queue: '{base}/queue',
        models: '{base}/queue',
        ws: '{base}/ws?clientId={clientId}',
      },
    },
    quota: ['comfy-queue'],
    operations: { workflow: 'comfyui-workflow', 'image-generation': 'comfyui-image', 'image-edit': 'comfyui-image-edit', models: 'none' },
  },

  native: { ...NONE, unsupportedReason: 'this provider exposes a native API suprov has no protocol for yet' },
};
