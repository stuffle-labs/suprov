import type { SuprovConfig } from '../../config.js';
import { GateError } from '../errors.js';
import type { GateContext } from '../context.js';
import type { GateStage, Next } from '../gate.js';
import { acceptable } from '../security/sniff.js';
import { checkUrl, dnsResolver, type Resolver } from '../security/ssrf.js';

/**
 * Input hardening before anything is counted or dispatched: per-modality size caps, magic-byte sniffing
 * of every upload (declared types are ignored), SSRF checks on caller-supplied URLs, and the workflow
 * template allowlist (caller graphs are refused unless `allowCustomWorkflows`).
 */
export class InputSafetyStage implements GateStage {
  readonly name = 'input-safety';
  constructor(
    private readonly config: () => SuprovConfig,
    private readonly resolve: Resolver = dnsResolver,
  ) {}

  async run(ctx: GateContext, next: Next): Promise<void> {
    const cfg = this.config();
    const { op } = ctx;
    const max = cfg.gate.maxBytes[op.kind] ?? cfg.maxBodyBytes;
    if (op.context.bytes > max) throw new GateError(`request exceeds ${max} bytes for ${op.kind}`, 413, 'body_too_large');
    for (const u of op.context.uploads) {
      if (u.data.length > cfg.gate.maxUploadBytes) throw new GateError(`upload "${u.field}" exceeds ${cfg.gate.maxUploadBytes} bytes`, 413, 'upload_too_large');
      if (!u.data.length) throw new GateError(`upload "${u.field}" is empty`, 400, 'invalid_upload');
      const mime = acceptable(u.expect, u.data);
      if (!mime) throw new GateError(`upload "${u.field}" is not a supported ${u.expect} file`, 415, 'unsupported_media_type');
      u.sniffedType = mime;
    }
    if (!cfg.gate.allowPrivateUrls) {
      for (const url of op.context.urls) {
        const v = await checkUrl(url, this.resolve);
        if (!v.ok) throw new GateError(`URL refused: ${v.reason}`, 400, 'url_not_allowed');
      }
    }
    // Any payload carrying a caller-supplied graph is refused unless explicitly allowed.
    const workflow = (op.payload as { workflow?: unknown }).workflow;
    if (workflow && !cfg.gate.allowCustomWorkflows) {
      throw new GateError('custom workflow graphs are disabled; use a configured template (gate.allowCustomWorkflows)', 403, 'custom_workflow_forbidden', undefined, 'permission_error');
    }
    ctx.trace.push(`inputs:ok(${op.context.uploads.length} uploads, ${op.context.urls.length} urls)`);
    await next();
  }
}
