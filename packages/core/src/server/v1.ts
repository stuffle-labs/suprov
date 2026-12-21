import { Hono, type Context } from 'hono';
import type { Gateway } from '../gateway.js';
import type { Operation } from '../gate/operation.js';
import { OPERATION_BUILDERS } from './operations.js';
import { renderError, renderResult } from './render.js';

/**
 * The OpenAI-compatible surface. Every handler is the same three steps — parse into an Operation, run it
 * through `gw.execute` (the single gate), render — and nothing here touches routing or providers.
 */
export function v1Routes(gw: Gateway): Hono {
  const app = new Hono();
  const through = (build: (c: Context) => Promise<Operation>) => async (c: Context) => {
    let op: Operation;
    try {
      op = await build(c);
    } catch (err) {
      return renderError(c, gw, err);
    }
    return renderResult(c, gw, await gw.execute(op as Parameters<Gateway['execute']>[0]));
  };

  app.get('/models', through(OPERATION_BUILDERS.models));
  app.post('/chat/completions', through(OPERATION_BUILDERS.chat));
  app.post('/embeddings', through(OPERATION_BUILDERS.embeddings));
  app.post('/images/generations', through(OPERATION_BUILDERS.imageGeneration));
  app.post('/images/edits', through(OPERATION_BUILDERS.imageEdit));
  app.post('/audio/transcriptions', through(OPERATION_BUILDERS.transcription));
  app.post('/audio/speech', through(OPERATION_BUILDERS.speech));
  app.post('/workflows/run', through(OPERATION_BUILDERS.workflow));
  app.get('/workflows/runs/:id', through(OPERATION_BUILDERS.workflowStatus));
  app.post('/videos', through(OPERATION_BUILDERS.videoGeneration));
  app.get('/videos/:id', through(OPERATION_BUILDERS.videoStatus));
  app.post('/videos/:id/cancel', through(OPERATION_BUILDERS.videoCancel));
  return app;
}
