import type { Capabilities, ModelSpec, Tag } from './schema.js';

/** Best-effort capability inference for models discovered at runtime (not in the catalogue). */
export function inferModelSpec(id: string): ModelSpec {
  const m = id.toLowerCase();
  if (/embed|bge|e5-|nomic|minilm|gte-|jina-embeddings/.test(m)) return { id, capabilities: { embeddings: true } };
  if (/rerank/.test(m)) return { id, capabilities: { rerank: true } };
  if (/whisper|transcri|stt/.test(m)) return { id, capabilities: { audio: true } };
  const image = inferImageTags(m);
  if (image) return { id, capabilities: {}, tags: image, tagsInferred: true };
  if (/tts|speech|aura|melotts|kokoro/.test(m)) return { id, capabilities: {}, tags: ['text-in', 'audio-out', 'tts'], tagsInferred: true };
  const caps: Capabilities = { chat: true };
  if (/llama-?3\.[1-3]|llama-?4|qwen|mistral|gpt-oss|gemma-?[34]|deepseek|command|hermes|granite|glm|kimi|nemotron|functionary/.test(m)) caps.tools = true;
  if (/r1|reason|think|qwq|gpt-oss|qwen3|deepseek-v[34]/.test(m)) caps.reasoning = true;
  if (/vision|vl\b|-vl|llava|gemma-?[34]|llama-?4|pixtral|moondream|minicpm-v/.test(m)) caps.vision = true;
  let qualityTier: 1 | 2 | 3 = 2;
  if (/(70|72|120|235|405|671)b/.test(m)) qualityTier = 3;
  else if (/(^|[^0-9])(0\.5|0\.6|0\.8|1|1\.5|2|3|4|7|8)b|mini|tiny|small/.test(m)) qualityTier = 1;
  return { id, capabilities: caps, qualityTier };
}

/** Image-model families recognisable from an id. Returns tags, or undefined for non-image models. */
export function inferImageTags(id: string): Tag[] | undefined {
  const m = id.toLowerCase();
  if (!/flux|stable-diffusion|sdxl|sd3|sd-?1\.5|dall-?e|gpt-image|imagen|playground-v|dreamshaper|kandinsky|ideogram|recraft|juggernaut|lucid-origin|phoenix|hidream|qwen-image|seedream/.test(m)) return undefined;
  const tags: Tag[] = ['text-in', 'image-out'];
  if (/kontext|edit|inpaint|img2img|gpt-image|dall-?e-2|qwen-image-edit/.test(m)) tags.push('image-edit', 'image-in', 'img2img');
  if (/inpaint|fill/.test(m)) tags.push('inpainting');
  if (/schnell|turbo|lightning|fast|klein/.test(m)) tags.push('fast');
  if (/flux|stable-diffusion|sdxl|sd3|dreamshaper|juggernaut|hidream|qwen-image/.test(m)) tags.push('open-weights');
  return [...new Set(tags)];
}
