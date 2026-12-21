import type { CapacityEngine } from '../capacity/engine.js';
import type { VirtualModelTable } from '../catalogue/virtual-models.js';
import type { SuprovConfig } from '../config.js';
import {
  ChatHandler,
  ChatStreamHandler,
  EmbeddingsHandler,
  ImageEditHandler,
  ImageGenerationHandler,
  ModelsHandler,
  SpeechHandler,
  TranscriptionHandler,
  type HandlerDeps,
} from '../dispatch/handlers/handlers.js';
import type { ModalityHandler } from '../dispatch/handlers/types.js';
import { VideoCancelHandler, VideoGenerationHandler, VideoJobs, VideoStatusHandler } from '../dispatch/handlers/video.js';
import { WorkflowHandler, WorkflowRuns, WorkflowStatusHandler } from '../dispatch/handlers/workflow.js';
import type { Router } from '../dispatch/routing/router.js';
import type { EditionPlugin, Telemetry } from '../edition/types.js';
import type { Store } from '../store/store.js';
import type { Logger } from '../util/log.js';
import type { RoutingPolicy } from '../config.js';
import { Gate, type GateStage } from './gate.js';
import type { OperationKind } from './operation.js';
import { PricingEngine } from './pricing/strategies.js';
import type { ArtifactStore } from './security/artifacts.js';
import type { Resolver } from './security/ssrf.js';
import { AuthContextStage, PolicyStage, RequestIdStage } from './stages/basic.js';
import { DispatchStage } from './stages/dispatch.js';
import { EditionHooksStage } from './stages/edition.js';
import { PricingStage, QuotaReservationStage, TokenCountStage } from './stages/metering.js';
import { AccountingStage, AuditLogStage, ErrorNormalizationStage } from './stages/post.js';
import { InputSafetyStage } from './stages/safety.js';
import { defaultTokenCounters, type TokenCounter } from './tokens/counters.js';

export interface GateDeps {
  config: () => SuprovConfig;
  policy: () => RoutingPolicy;
  store: Store;
  logger: Logger;
  telemetry: () => Telemetry;
  edition: EditionPlugin;
  router: Router;
  capacity: CapacityEngine;
  virtualModels: () => VirtualModelTable;
  artifacts: ArtifactStore;
  runs?: WorkflowRuns;
  videoJobs?: VideoJobs;
  fetch?: typeof fetch;
  upstreamTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  bufferedFirstByte?: boolean;
  clock?: () => number;
  counters?: Map<OperationKind, TokenCounter>;
  pricing?: PricingEngine;
  resolver?: Resolver;
}

/** The modality handler table: Level 1 of the strategy tree. */
export function modalityHandlers(d: GateDeps, runs: WorkflowRuns): Map<OperationKind, ModalityHandler> {
  const filterModels = d.edition.filterModels?.bind(d.edition);
  const hd: HandlerDeps = { router: d.router, virtualModels: d.virtualModels, artifacts: d.artifacts, fetch: d.fetch, timeoutMs: d.upstreamTimeoutMs, streamIdleTimeoutMs: d.streamIdleTimeoutMs, firstByteTimeoutMs: d.firstByteTimeoutMs, bufferedFirstByte: d.bufferedFirstByte, clock: d.clock, filterModels };
  const jobs = d.videoJobs ?? new VideoJobs();
  const videoDeps = { jobs, artifacts: d.artifacts, fetch: d.fetch, timeoutMs: d.upstreamTimeoutMs };
  return new Map<OperationKind, ModalityHandler>([
    ['chat', new ChatHandler(hd)],
    ['chat-stream', new ChatStreamHandler(hd)],
    ['embeddings', new EmbeddingsHandler(hd)],
    ['image-generation', new ImageGenerationHandler(hd)],
    ['image-edit', new ImageEditHandler(hd)],
    ['audio-transcription', new TranscriptionHandler(hd)],
    ['speech', new SpeechHandler(hd)],
    ['models', new ModelsHandler(hd)],
    ['workflow', new WorkflowHandler({ router: d.router, artifacts: d.artifacts, runs, fetch: d.fetch })],
    ['workflow-status', new WorkflowStatusHandler(runs)],
    ['video-generation', new VideoGenerationHandler(hd, jobs)],
    ['video-status', new VideoStatusHandler(videoDeps)],
    ['video-cancel', new VideoCancelHandler(videoDeps)],
  ]);
}

/**
 * THE composition root of the gate. Built-in stages in order, then edition stages inserted at their
 * declared positions. Outer stages see the final state of inner ones (onion), so audit/accounting wrap
 * everything after authentication.
 */
export function composeGate(d: GateDeps, extra: Array<{ stage: GateStage; placement: { after: string } | { before: string } }> = []): { gate: Gate; runs: WorkflowRuns } {
  const runs = d.runs ?? new WorkflowRuns();
  const stages: GateStage[] = [
    new RequestIdStage(),
    new AuthContextStage(),
    new AuditLogStage(d.logger, d.telemetry),
    new ErrorNormalizationStage(d.logger),
    new PolicyStage({ privacyFloor: () => d.policy().privacy }),
    new AccountingStage(d.store, d.logger),
    new InputSafetyStage(d.config, d.resolver),
    new TokenCountStage(d.counters ?? defaultTokenCounters()),
    new PricingStage(d.pricing ?? new PricingEngine()),
    new QuotaReservationStage(d.capacity),
    new DispatchStage(modalityHandlers(d, runs)),
  ];
  const gate = new Gate(stages);
  if (d.edition.onRequest || d.edition.onResponse) gate.insert(new EditionHooksStage(d.edition, d.logger), { after: 'policy' });
  for (const { stage, placement } of extra) gate.insert(stage, placement);
  return { gate, runs };
}
