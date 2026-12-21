import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as p from '@clack/prompts';
import {
  createGateway,
  loadOrInitConfig,
  saveConfig,
  startServer,
  isLocalProvider,
  modelIdsFromListing,
  type Gateway,
  type KeyValidation,
  type MaskedKey,
  type ProviderSpec,
  type CapacityState,
  type ProviderView,
} from '@suprov/core';
import { cmdKeysWizard } from './wizard/command.js';

const VERSION = '0.1.0';

const HELP = `suprov ${VERSION} — local AI model gateway that knows provider capacity before it calls

Usage:
  suprov init                         Interactive setup: pick providers, paste keys, validate
  suprov start [--port N] [--host H] [--ui-dir DIR] [--no-token]
  suprov doctor                       Validate keys, show headroom, find local runtimes
  suprov keys add <provider> [--label L] [--field name=value ...] [--key-stdin] [--base-url URL]
                  [--models-from FILE [--api-type T]]   Set the key's models field from a saved model listing
  suprov keys wizard [--goal free-chat|cheap-paid|images|speech|video|local] [--provider ID] [--restart]
                                      Guided key procurement: steps, keys page, hidden paste, live check
  suprov keys list
  suprov keys remove <id>
  suprov token                        Print the local access token and connection details
  suprov providers                    List catalogued providers

Environment:
  SUPROV_HOME        state directory (default ~/.suprov)
  SUPROV_UI_DIR      dashboard build to serve (default: the bundled UI; --ui-dir overrides; SUPROV_NO_UI=1 disables)
  SUPROV_KEYCHAIN    set to "off" to store the master key in a 0600 file instead of the OS keychain
  EDITION            plugin edition to load (default "public")
`;

function fmtRatio(r: number): string {
  const pct = Math.round(r * 100);
  const bars = Math.round(r * 10);
  return `${'█'.repeat(bars)}${'░'.repeat(10 - bars)} ${String(pct).padStart(3)}%`;
}

function fmtReset(ts?: number): string {
  if (!ts) return '';
  const d = ts - Date.now();
  if (d <= 0) return 'now';
  if (d < 3_600_000) return `${Math.ceil(d / 60_000)}m`;
  if (d < 86_400_000) return `${(d / 3_600_000).toFixed(1)}h`;
  return `${(d / 86_400_000).toFixed(1)}d`;
}

function limitSummary(pv: ProviderSpec): string {
  const l = pv.limits;
  const parts: string[] = [];
  if (l.rpm !== undefined) parts.push(`${l.rpm} rpm`);
  if (l.rpd !== undefined) parts.push(`${l.rpd} req/day`);
  if (l.tpd !== undefined) parts.push(`${(l.tpd / 1000).toFixed(0)}k tok/day`);
  if (l.neuronsPerDay !== undefined) parts.push(`${l.neuronsPerDay} neurons/day`);
  if (l.monthlyTokens !== undefined) parts.push(`${(l.monthlyTokens / 1e6).toFixed(1)}M tok/month`);
  if (l.monthlyRequests !== undefined) parts.push(`${l.monthlyRequests} calls/month`);
  if (l.monthlyCreditsUsd !== undefined) parts.push(`$${l.monthlyCreditsUsd}/month`);
  if (l.trialCreditsUsd !== undefined) parts.push(`$${l.trialCreditsUsd} trial`);
  return parts.join(', ') || 'limits unpublished (learned at runtime)';
}

function quotaLine(v: KeyValidation | undefined): string {
  const q = v?.quota as CapacityState | undefined;
  if (!q) return '';
  const bits: string[] = [];
  if (q.remainingRequests !== undefined) bits.push(`${q.remainingRequests} requests`);
  if (q.remainingTokens !== undefined) bits.push(`${q.remainingTokens} tokens`);
  if (q.remainingCredits !== undefined) bits.push(`${q.remainingCredits} credits`);
  return bits.length ? `unlocked now: ${bits.join(' · ')} (${q.confidence})` : `headroom ${Math.round(q.headroomRatio * 100)}% (${q.confidence})`;
}

/** Per-provider findings doctor surfaces: keys needing model ids, depleted credits, models cooling down. */
function doctorNotes(v: ProviderView): string[] {
  const label = (keyId: string) => v.capacity.find((c) => c.keyId === keyId)?.keyLabel ?? keyId;
  return [
    ...v.modelDiscovery.filter((d) => d.hint).map((d) => `${v.id} ${label(d.keyId)}: ${d.hint}`),
    ...v.capacity.filter((c) => c.bindingConstraint === 'credits depleted').map((c) => `${v.id} ${c.keyLabel}: credits depleted — the key is out of routing until a probe or the next reset shows credit`),
    ...v.health.unavailable.map((u) => `${v.id}/${u.model} ${label(u.keyId)}: out of routing for ${fmtReset(u.until)} — ${u.reason}`),
  ];
}

function connectInfo(host: string, port: number, token: string | undefined): string {
  const h = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return [`Base URL:     http://${h}:${port}/v1`, `API key:      ${token ?? '(token disabled)'}`, `Model:        auto   (or auto:fast, auto:reasoning, auto:private, auto:free)`].join('\n');
}

function dashboardUrl(host: string, port: number, token: string | undefined): string {
  const h = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  // The fragment never reaches the server; the dashboard reads it once and strips it from the address bar.
  return `http://${h}:${port}/${token ? `#token=${encodeURIComponent(token)}` : ''}`;
}

async function withGateway<T>(fn: (gw: Gateway) => Promise<T>): Promise<T> {
  const { gateway } = await createGateway({ overrides: { poller: { enabled: false, concurrency: 1, microProbe: false } }, logger: quietLogger });
  try {
    return await fn(gateway);
  } finally {
    await gateway.stop();
  }
}

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** If a server is running, use its admin API so its in-memory state stays in sync. */
async function adminCall(path: string, init?: RequestInit): Promise<Response | undefined> {
  const { config } = loadOrInitConfig();
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  try {
    const res = await fetch(`http://${host}:${config.port}/admin/api${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {}), ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
    return res;
  } catch {
    return undefined;
  }
}

/**
 * The key's `models` field from a saved listing: `data[].id` (or `.name`), keeping only entries whose declared
 * `api_types` include `apiType` when they declare any (the file is parsed as JSON, never executed).
 */
function modelsFromFile(file: string, apiType: string): string {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`--models-from ${file}: not a readable JSON model listing (${(err as Error).message})`);
  }
  const ids = modelIdsFromListing(body, { apiType });
  if (!ids.length) throw new Error(`--models-from ${file}: no model ids found${apiType ? ` (api type ${apiType})` : ''}`);
  const value = ids.join(',');
  if (value.length > 512) throw new Error(`--models-from ${file}: ${ids.length} ids exceed the 512-character models field; narrow the file or pass --api-type`);
  return value;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** The dashboard build shipped alongside the CLI: `dist/ui` in a packaged install, `packages/ui/dist` in the monorepo. */
export function bundledUiDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const dir of [process.env.SUPROV_UI_DIR, join(here, 'ui'), join(here, '..', '..', 'ui', 'dist')]) {
    if (dir && existsSync(join(dir, 'index.html'))) return dir;
  }
  return undefined;
}

// ───────────────────────────── commands ─────────────────────────────

async function cmdStart(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { port: { type: 'string' }, host: { type: 'string' }, 'ui-dir': { type: 'string' }, 'no-token': { type: 'boolean' }, 'no-discover': { type: 'boolean' } },
  });
  const overrides: Record<string, unknown> = {};
  if (values.port) overrides.port = Number(values.port);
  if (values.host) overrides.host = values.host;
  if (values['ui-dir']) overrides.uiDir = values['ui-dir'];
  if (values['no-token']) overrides.requireToken = false;
  if (values['no-discover']) overrides.discoverLocal = false;
  const { gateway, created, masterKeySource } = await createGateway({ overrides });
  if (!gateway.config.uiDir && !process.env.SUPROV_NO_UI) gateway.config.uiDir = bundledUiDir();
  let server;
  try {
    server = await startServer(gateway);
  } catch (err) {
    await gateway.stop();
    throw err;
  }
  await gateway.start();
  const cfg = gateway.config;
  process.stdout.write(
    [
      `suprov ${VERSION} (${gateway.edition.name} edition) listening on ${server.url}`,
      created ? 'First run: generated a local access token and config in ' + gateway.home : '',
      `Providers catalogued: ${gateway.getProviders().size} · keys: ${gateway.allKeys().length} · master key: ${masterKeySource}`,
      '',
      connectInfo(cfg.host, server.port, cfg.requireToken ? cfg.accessToken : undefined),
      cfg.uiDir ? `Dashboard:    ${dashboardUrl(cfg.host, server.port, cfg.requireToken ? cfg.accessToken : undefined)}` : '',
      '',
    ]
      .filter((l) => l !== '')
      .join('\n') + '\n',
  );
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await server.close();
    await gateway.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdToken(): Promise<void> {
  const { config, paths } = loadOrInitConfig();
  process.stdout.write(connectInfo(config.host, config.port, config.accessToken) + `\nConfig:       ${paths.config}\n`);
}

async function cmdProviders(): Promise<void> {
  await withGateway(async (gw) => {
    const views = gw.providerViews().sort((a, b) => a.freeTier.localeCompare(b.freeTier) || a.id.localeCompare(b.id));
    for (const v of views) {
      process.stdout.write(`${v.configured ? '●' : '○'} ${v.id.padEnd(34)} ${v.freeTier.padEnd(9)} ${v.status.padEnd(10)} ${v.supported ? '' : '(not yet supported)'}\n`);
    }
  });
}

async function cmdKeys(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === 'wizard') return cmdKeysWizard(rest, adminCall);
  if (sub === 'list') {
    const res = await adminCall('/keys');
    const keys: MaskedKey[] = res?.ok ? ((await res.json()) as { keys: MaskedKey[] }).keys : await withGateway((gw) => gw.listKeysMasked());
    if (!keys.length) return void process.stdout.write('No keys yet. Add one with `suprov keys add <provider>` or run `suprov init`.\n');
    for (const k of keys) {
      const v = k.lastValidation;
      const st = k.implicit ? 'local' : v ? (v.ok ? 'ok' : 'FAILED') : 'untested';
      process.stdout.write(`${k.id.padEnd(38)} ${k.providerId.padEnd(30)} ${k.label.padEnd(20)} ${(k.masked || '-').padEnd(12)} ${st}\n`);
    }
    return;
  }
  if (sub === 'remove' || sub === 'rm') {
    const id = rest[0];
    if (!id) throw new Error('usage: suprov keys remove <id>');
    const res = await adminCall(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const ok = res ? res.ok : await withGateway((gw) => gw.removeKey(id));
    process.stdout.write(ok ? `removed ${id}\n` : `key ${id} not found\n`);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (sub === 'add') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        label: { type: 'string' },
        field: { type: 'string', multiple: true },
        'key-stdin': { type: 'boolean' },
        'base-url': { type: 'string' },
        'no-validate': { type: 'boolean' },
        'models-from': { type: 'string' },
        'api-type': { type: 'string' },
      },
    });
    const providerId = positionals[0];
    if (!providerId) throw new Error('usage: suprov keys add <provider> [--label L] [--field name=value] [--key-stdin]');
    const fields: Record<string, string> = {};
    for (const f of values.field ?? []) {
      const i = f.indexOf('=');
      if (i <= 0) throw new Error(`invalid --field ${f} (expected name=value)`);
      fields[f.slice(0, i)] = f.slice(i + 1);
    }
    if (values['models-from']) fields.models = modelsFromFile(values['models-from'], values['api-type'] ?? 'messages');
    let secret: string | undefined;
    if (values['key-stdin']) secret = await readStdin();
    else if (process.stdin.isTTY) {
      const s = await p.password({ message: `API key for ${providerId} (leave empty for key-less providers)` });
      if (p.isCancel(s)) return;
      secret = s || undefined;
    }
    const body = { providerId, label: values.label, secret, fields, baseUrl: values['base-url'], validate: !values['no-validate'] };
    const res = await adminCall('/keys', { method: 'POST', body: JSON.stringify(body) });
    let out: { key: MaskedKey; validation?: KeyValidation };
    if (res && res.status !== 404) {
      const json = (await res.json()) as { key: MaskedKey; validation?: KeyValidation; error?: { message: string } };
      if (!res.ok) throw new Error(json.error?.message ?? `HTTP ${res.status}`);
      out = json;
    } else {
      out = await withGateway((gw) => gw.addKey(body));
    }
    process.stdout.write(`added ${out.key.label} (${out.key.masked || 'no secret'}) id=${out.key.id}\n`);
    if (out.validation) process.stdout.write(`${out.validation.ok ? '✓' : '✗'} ${out.validation.message}${out.validation.ok ? '  ' + quotaLine(out.validation) : ''}\n`);
    return;
  }
  throw new Error('usage: suprov keys wizard|add|list|remove');
}

async function cmdDoctor(): Promise<void> {
  await withGateway(async (gw) => {
    process.stdout.write(`suprov ${VERSION} · home ${gw.home} · edition ${gw.edition.name}\n`);
    if (gw.catalogueIssues.length) {
      process.stdout.write(`\n⚠ ${gw.catalogueIssues.length} invalid provider file(s):\n`);
      for (const i of gw.catalogueIssues) process.stdout.write(`  ${i.file}: ${i.message}\n`);
    }
    const local = await gw.discoverLocal();
    process.stdout.write(`\nLocal runtimes: ${local.length ? '' : 'none found on default ports (11434, 8080, 1234, 8000)'}\n`);
    for (const l of local) process.stdout.write(`  ✓ ${l.providerId.padEnd(18)} ${l.baseUrl}  ${l.models.length} models\n`);

    const keys = (await gw.listKeysMasked()).filter((k) => !k.implicit);
    process.stdout.write(`\nKeys (${keys.length}):\n`);
    const results = await Promise.all(keys.map(async (k) => ({ k, v: await gw.testKey(k.id).catch((e: Error) => ({ ok: false, message: e.message, checkedAt: Date.now() }) as KeyValidation) })));
    for (const { k, v } of results) process.stdout.write(`  ${v.ok ? '✓' : '✗'} ${k.providerId.padEnd(30)} ${k.label.padEnd(18)} ${v.message}\n`);

    process.stdout.write(`\nHeadroom:\n  ${'provider'.padEnd(30)} ${'key'.padEnd(18)} ${'headroom'.padEnd(16)} ${'confidence'.padEnd(10)} ${'binding'.padEnd(22)} reset\n`);
    for (const v of gw.providerViews().filter((x) => x.configured)) {
      for (const c of v.capacity) {
        process.stdout.write(`  ${v.id.padEnd(30)} ${c.keyLabel.padEnd(18)} ${fmtRatio(c.headroomRatio).padEnd(16)} ${c.confidence.padEnd(10)} ${(c.bindingConstraint ?? '-').padEnd(22)} ${fmtReset(c.exhaustedUntil ?? c.windowResetsAt)}\n`);
      }
    }
    const notes = gw.providerViews().filter((x) => x.configured).flatMap((v) => doctorNotes(v));
    if (notes.length) {
      process.stdout.write(`\nAttention:\n`);
      for (const n of notes) process.stdout.write(`  ⚠ ${n}\n`);
    }
    const failed = results.filter((r) => !r.v.ok).length;
    if (failed) process.exitCode = 1;
  });
}

async function cmdInit(): Promise<void> {
  p.intro(`suprov ${VERSION} setup`);
  const { config, created } = loadOrInitConfig();
  if (created) p.log.info('Created config and a local access token.');
  const added: Array<{ provider: string; validation?: KeyValidation }> = [];
  await withGateway(async (gw) => {
    const local = await gw.discoverLocal();
    if (local.length) p.log.success(`Local runtimes found: ${local.map((l) => `${l.providerId} (${l.models.length} models)`).join(', ')}`);
    else p.log.info('No local runtimes found (Ollama, llama.cpp, LM Studio, vLLM). You can start one later; suprov auto-discovers on start.');

    const specs = [...gw.getProviders().values()].filter((s) => !isLocalProvider(s) && gw.protocols.for(s).supported);
    const groups: Record<string, string> = { daily: 'Recurring daily free tiers', weekly: 'Recurring weekly free tiers', monthly: 'Recurring monthly free credit', trial: 'One-time trial credit', none: 'Paid / bring your own key' };
    const options = Object.keys(groups).flatMap((tier) =>
      specs
        .filter((s) => s.freeTier === tier)
        .sort((a, b) => a.displayName.localeCompare(b.displayName))
        .map((s) => ({
          value: s.id,
          label: `${s.displayName}`,
          hint: `${groups[tier]} · ${limitSummary(s)}${s.policy.trainsOnFreeData === true ? ' · may train on data' : ''}`,
        })),
    );
    const chosen = await p.multiselect({ message: 'Which providers do you want to add keys for? (space to select)', options, required: false });
    if (p.isCancel(chosen)) return void p.cancel('Setup cancelled.');

    for (const id of chosen as string[]) {
      const s = gw.getProvider(id)!;
      p.note(`${s.displayName}\nSign up: ${s.signupUrl ?? '-'}\nKeys:    ${s.keysUrl ?? '-'}\nFree:    ${limitSummary(s)}\nTrains on free data: ${String(s.policy.trainsOnFreeData)}`, id);
      const fields: Record<string, string> = {};
      for (const f of s.auth.extraFields ?? []) {
        const v = await p.text({ message: `${f.name}${f.description ? ` — ${f.description}` : ''}`, validate: (x) => (f.required && !x ? 'required' : undefined) });
        if (p.isCancel(v)) return;
        if (v) fields[f.name] = v;
      }
      const secret = await p.password({ message: `Paste your ${s.displayName} API key${s.auth.optional ? ' (optional)' : ''}` });
      if (p.isCancel(secret)) return;
      if (!secret && !s.auth.optional) {
        p.log.warn(`Skipped ${id} (no key).`);
        continue;
      }
      const spin = p.spinner();
      spin.start(`Validating ${id}…`);
      try {
        const r = await gw.addKey({ providerId: id, secret: secret || undefined, fields });
        spin.stop(r.validation?.ok ? `✓ ${id}: ${r.validation.message}` : `✗ ${id}: ${r.validation?.message ?? 'not validated'}`);
        if (r.validation?.ok) p.log.info(quotaLine(r.validation));
        added.push({ provider: id, validation: r.validation });
      } catch (err) {
        spin.stop(`✗ ${id}: ${(err as Error).message}`);
      }
    }

    const privacy = await p.select({
      message: 'Default privacy mode for auto routing',
      initialValue: config.routing.privacy,
      options: [
        { value: 'standard', label: 'standard', hint: 'use every configured provider' },
        { value: 'no-train', label: 'no-train', hint: 'skip providers that may train on free-tier data (or are unknown)' },
        { value: 'local-only', label: 'local-only', hint: 'only local runtimes' },
      ],
    });
    if (!p.isCancel(privacy)) {
      config.routing.privacy = privacy as typeof config.routing.privacy;
      saveConfig(config);
    }
  });
  p.note(connectInfo(config.host, config.port, config.accessToken) + `\n\nPaste these into any OpenAI-compatible client or a browser extension's "Custom Endpoint" box.\nStart the gateway with: suprov start`, 'Connect');
  p.outro(added.length ? `Added ${added.length} key(s).` : 'Done.');
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'start':
      return cmdStart(args);
    case 'init':
      return cmdInit();
    case 'doctor':
      return cmdDoctor();
    case 'keys':
      return cmdKeys(args);
    case 'token':
      return cmdToken();
    case 'providers':
      return cmdProviders();
    case '-v':
    case '--version':
    case 'version':
      process.stdout.write(VERSION + '\n');
      return;
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(HELP);
      return;
    default:
      process.stderr.write(`unknown command: ${cmd}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

main().catch((err: Error) => {
  process.stderr.write(`suprov: ${err.message}\n`);
  process.exit(1);
});
