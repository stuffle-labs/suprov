import type { EmbeddingsRequest } from '../../../types.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import type { ProtocolContext } from '../types.js';

/**
 * watsonx.ai embeddings take `inputs` (not `input`) and answer `{ results: [{ embedding }] }`.
 * Chat needs no codec of its own: it is the OpenAI codec plus declarative quirks (model→model_id, project_id).
 */
export class WatsonxEmbeddingsCodec implements OperationCodec<'embeddings'> {
  readonly id = 'watsonx-embeddings';
  readonly op = 'embeddings' as const;
  async run(req: EmbeddingsRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'embeddings'>> {
    const inputs = Array.isArray(req.input) ? (req.input as unknown[]).map(String) : [String(req.input)];
    const body = parts.decorate({ model: ctx.model, inputs }, ctx);
    const { res, latencyMs, body: r } = await parts.transport.json<{ results?: Array<{ embedding: number[] }>; input_token_count?: number }>('embeddings', ctx, { body });
    const tokens = r.input_token_count ?? 0;
    return {
      status: res.status,
      headers: res.headers,
      latencyMs,
      response: { object: 'list' as const, model: ctx.model, data: (r.results ?? []).map((x, index) => ({ object: 'embedding' as const, index, embedding: x.embedding })), usage: { prompt_tokens: tokens, total_tokens: tokens } },
    };
  }
}
