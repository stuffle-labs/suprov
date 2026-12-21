import type { ChatRequest, EmbeddingsRequest } from '../../types.js';

const IMAGE_TOKENS = 765;

/** chars/4 heuristic over message text, tool schemas and images. */
export function estimatePromptTokens(req: ChatRequest): number {
  let chars = 0;
  let images = 0;
  for (const m of req.messages ?? []) {
    chars += 4; // role/framing overhead
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') chars += (p.text ?? '').length;
        else if (p.type === 'image_url' || p.type === 'image') images++;
      }
    }
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (req.tools?.length) chars += JSON.stringify(req.tools).length;
  return Math.ceil(chars / 4) + images * IMAGE_TOKENS;
}

export function requestedOutputTokens(req: ChatRequest, fallback = 1024): number {
  return req.max_completion_tokens ?? req.max_tokens ?? fallback;
}

/** Estimate used for headroom checks: prompt + requested output. */
export function estimateChatTokens(req: ChatRequest): number {
  return estimatePromptTokens(req) + requestedOutputTokens(req);
}

export function estimateEmbeddingTokens(req: EmbeddingsRequest): number {
  const inp = req.input;
  if (typeof inp === 'string') return Math.ceil(inp.length / 4);
  if (Array.isArray(inp)) {
    let total = 0;
    for (const x of inp as unknown[]) total += typeof x === 'string' ? Math.ceil(x.length / 4) : Array.isArray(x) ? x.length : 1;
    return total;
  }
  return 1;
}

export function hasImages(req: ChatRequest): boolean {
  return (req.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url' || p.type === 'image'));
}
