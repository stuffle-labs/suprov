import { KEY_GOALS, validateGuideField, validatePastedSecret, type KeyGoalId, type KeyGuideView } from '@suprov/core';
import { headroomLine, type WizardBackend } from './backend.js';
import { CANCEL, type Prompter } from './prompts.js';
import { safeCatalogueUrl, type ProgressFile, type WizardProgress, type WizardSystem } from './system.js';

export interface WizardOptions {
  goals?: KeyGoalId[];
  providers?: string[];
  /** Start over instead of resuming the saved progress. */
  restart?: boolean;
  /** Never offer to open a browser (headless, SSH). */
  noBrowser?: boolean;
}

export interface WizardDeps {
  prompter: Prompter;
  backend: WizardBackend;
  system: WizardSystem;
  progress: ProgressFile;
  now?: () => number;
}

export type ProviderOutcome =
  | { id: string; status: 'stored'; ok: boolean; message: string; models: number; headroom: string }
  | { id: string; status: 'skipped' | 'already' | 'failed'; message?: string };

export interface WizardSummary {
  outcomes: ProviderOutcome[];
  cancelled: boolean;
}

const MAX_CREDENTIAL_FILE = 64 * 1024;
const TIER: Record<string, string> = { daily: 'daily free', weekly: 'weekly free', monthly: 'monthly free', trial: 'trial credit', 'self-host': 'local', none: 'paid' };

/** The guide as terminal text: steps, least privilege, fields and terms. URLs shown are the catalogue's. */
export function guideText(g: KeyGuideView): string {
  const lines: string[] = [`${TIER[g.freeTier] ?? g.freeTier} · about ${g.minutes} min${g.badges.length ? ' · ' + g.badges.map((b) => b.label).join(' · ') : ''}`];
  if (g.signupUrl) lines.push(`Sign up:   ${g.signupUrl}`);
  if (g.keysUrl) lines.push(`Keys page: ${g.keysUrl}`);
  if (g.signup) lines.push('', g.signup);
  lines.push('', ...g.steps.map((s, i) => `${i + 1}. ${s}`));
  if (g.leastPrivilege.length) lines.push('', 'Least privilege:', ...g.leastPrivilege.map((s) => `  • ${s}`));
  for (const f of g.fields) lines.push('', `${f.label}${f.required ? '' : ' (optional)'}: ${f.where ?? f.description ?? ''}`);
  if (g.training) lines.push('', `Training: ${g.training}`);
  if (g.card) lines.push(`Card: ${g.card}`);
  if (g.freeTerms) lines.push(`Free terms: ${g.freeTerms}`);
  return lines.join('\n');
}

export async function runKeyWizard(opts: WizardOptions, deps: WizardDeps): Promise<WizardSummary> {
  const { prompter: ui, backend, system } = deps;
  const now = deps.now ?? Date.now;
  const all = await backend.guides();
  const byId = new Map(all.map((g) => [g.id, g]));
  const saved = opts.restart ? undefined : deps.progress.load();
  const progress: WizardProgress = saved ?? { goals: [], done: [], skipped: [], updatedAt: now() };
  const outcomes: ProviderOutcome[] = [];
  const persist = () => deps.progress.save({ ...progress, updatedAt: now() });

  ui.info('suprov keys wizard', [
    'You do the sign-in, 2FA, CAPTCHA and any card step in your browser; the wizard never does them.',
    'Paste each key only into the hidden prompt here. It is stored encrypted and never echoed, logged or put on a command line.',
    `Keys go to ${backend.kind === 'server' ? 'the running gateway' : 'the local encrypted key store'}. Press Ctrl+C at any time; progress is saved.`,
  ].join('\n'));

  let goals = opts.goals ?? (saved?.goals.length ? (saved.goals as KeyGoalId[]) : undefined);
  if (!opts.providers && !goals) {
    const picked = await ui.multiselect('What do you want keys for?', KEY_GOALS.map((g) => ({ value: g.id, label: g.label, hint: g.blurb })), ['free-chat']);
    if (picked === CANCEL) return { outcomes, cancelled: true };
    goals = picked.length ? picked : ['free-chat'];
  }
  progress.goals = goals ?? [];

  const configured = await backend.configured();
  const unknown = (opts.providers ?? []).filter((id) => !byId.has(id));
  if (unknown.length) ui.log(`Not in the catalogue (ignored): ${unknown.join(', ')}`);
  const candidates = opts.providers ? opts.providers.filter((id) => byId.has(id)).map((id) => byId.get(id)!) : all.filter((g) => g.goals.some((x) => goals!.includes(x)));
  const pending = candidates.filter((g) => !progress.done.includes(g.id) && !configured.has(g.id));
  for (const g of candidates.filter((c) => configured.has(c.id) || progress.done.includes(c.id))) outcomes.push({ id: g.id, status: 'already' });
  if (saved && (saved.done.length || saved.skipped.length) && !opts.restart) ui.log(`Resuming: ${saved.done.length} done, ${saved.skipped.length} skipped earlier (use --restart to start over).`);

  let queue = pending;
  if (!opts.providers && pending.length) {
    const chosen = await ui.multiselect(
      'Providers to set up now (best free capacity per minute first)',
      pending.map((g) => ({ value: g.id, label: g.displayName, hint: `${TIER[g.freeTier] ?? g.freeTier} · ~${g.minutes} min${progress.skipped.includes(g.id) ? ' · skipped before' : ''}${g.badges.length ? ' · ' + g.badges.map((b) => b.label).join(', ') : ''}` })),
      pending.filter((g) => !progress.skipped.includes(g.id)).slice(0, 3).map((g) => g.id),
    );
    if (chosen === CANCEL) {
      persist();
      return { outcomes, cancelled: true };
    }
    queue = pending.filter((g) => chosen.includes(g.id));
  }
  if (!queue.length) ui.log(candidates.length ? 'Nothing left to set up for these goals.' : 'No catalogued provider matches.');

  let local: Awaited<ReturnType<WizardBackend['discoverLocal']>> | undefined;
  for (const [i, g] of queue.entries()) {
    const r = await setUpProvider(g, `${i + 1}/${queue.length}`);
    if (r === CANCEL) {
      persist();
      return finish(true);
    }
    outcomes.push(r);
    if (r.status === 'stored') progress.done.push(g.id);
    if (r.status === 'skipped') progress.skipped.push(g.id);
    persist();
  }
  return finish(false);

  function finish(cancelled: boolean): WizardSummary {
    const stored = outcomes.filter((o): o is Extract<ProviderOutcome, { status: 'stored' }> => o.status === 'stored');
    const lines = [
      ...stored.map((o) => `${o.ok ? '✓' : '✗'} ${o.id}: ${o.ok ? `${o.models} model${o.models === 1 ? '' : 's'} · ${o.headroom}` : o.message}`),
      ...outcomes.filter((o) => o.status === 'already').map((o) => `• ${o.id}: already configured`),
      ...outcomes.filter((o) => o.status === 'skipped').map((o) => `○ ${o.id}: skipped${o.message ? ` (${o.message})` : ''}`),
      ...outcomes.filter((o) => o.status === 'failed').map((o) => `✗ ${o.id}: ${o.message}`),
    ];
    ui.info(cancelled ? 'Stopped (progress saved; run the wizard again to resume)' : 'Summary', lines.join('\n') || 'No changes.');
    if (stored.some((o) => o.ok)) ui.log('Check everything with `suprov doctor`; start the gateway with `suprov start`.');
    return { outcomes, cancelled };
  }

  async function setUpProvider(g: KeyGuideView, step: string): Promise<ProviderOutcome | typeof CANCEL> {
    ui.info(`${step} ${g.displayName}`, guideText(g));
    if (g.local) {
      local ??= await backend.discoverLocal().catch(() => []);
      const found = local.find((l) => l.providerId === g.id);
      if (found) {
        ui.log(`✓ ${g.displayName} is running at ${found.baseUrl} with ${found.models.length} model(s); no key needed.`);
        return { id: g.id, status: 'stored', ok: true, message: 'detected', models: found.models.length, headroom: 'local: no quota' };
      }
    }
    const action = await ui.select<'go' | 'skip'>(`Set up ${g.displayName}?`, [
      { value: 'go', label: g.local ? 'Configure it (key only if you set one)' : 'Yes, I will get a key' },
      { value: 'skip', label: 'Skip for now' },
    ], 'go');
    if (action === CANCEL) return CANCEL;
    if (action === 'skip') return { id: g.id, status: 'skipped' };

    const url = safeCatalogueUrl(g.keysUrl ?? g.signupUrl, [g.keysUrl, g.signupUrl]);
    if (url && !opts.noBrowser) {
      const open = await ui.confirm(`Open the ${g.keysUrl ? 'keys' : 'sign-up'} page in your browser?`, true);
      if (open === CANCEL) return CANCEL;
      if (open && !(await system.openUrl(url))) ui.log(`Could not open a browser; visit ${url}`);
    }

    const fields: Record<string, string> = {};
    for (const f of g.fields) {
      const v = await ui.text(`${f.label}${f.required ? '' : ' (optional, Enter to skip)'}${f['example'] ? ` (e.g. ${f['example']})` : f.patternHint ? ` (${f.patternHint})` : ''}`, (x) => validateGuideField(f, x));
      if (v === CANCEL) return CANCEL;
      if (v.trim()) fields[f.name] = v.trim();
    }

    const secret = await readSecret(g);
    if (secret === CANCEL) return CANCEL;
    if (secret === undefined) return { id: g.id, status: 'skipped', message: 'no key entered' };

    let added;
    try {
      added = await ui.spin(`Validating ${g.displayName}…`, () => backend.addKey({ providerId: g.id, secret: secret || undefined, fields }));
    } catch (err) {
      return { id: g.id, status: 'failed', message: (err as Error).message };
    } finally {
      if (!g.local && secret && (await system.clearClipboard())) ui.log('Clipboard cleared.');
    }
    const v = added.validation;
    if (v && !v.ok) {
      ui.log(`✗ ${v.message}`);
      const keep = await ui.confirm('The key did not validate. Keep it anyway?', false);
      if (keep === CANCEL || !keep) {
        await backend.removeKey(added.key.id).catch(() => undefined);
        return keep === CANCEL ? CANCEL : { id: g.id, status: 'failed', message: v.message };
      }
    }
    const models = v?.ok ? await backend.models(g.id).catch(() => []) : [];
    const headroom = headroomLine(v);
    if (v?.ok) ui.log(`✓ ${g.displayName}: ${models.length} model(s) unlocked${models.length ? ` (${models.slice(0, 5).join(', ')}${models.length > 5 ? ', …' : ''})` : ''} · ${headroom}`);
    return { id: g.id, status: 'stored', ok: !!v?.ok || !v, message: v?.message ?? 'stored', models: models.length, headroom };
  }

  /** The secret from a hidden prompt (or a credentials file path). `undefined` = skip, '' = key-less. */
  async function readSecret(g: KeyGuideView): Promise<string | undefined | typeof CANCEL> {
    if (g.secretInput === 'file') {
      const path = await ui.text(`${g.secretHint ?? 'Path to the credentials file'} (Enter to skip)`, (x) => {
        if (!x.trim()) return undefined;
        try {
          system.readFile(x.trim(), MAX_CREDENTIAL_FILE);
          return undefined;
        } catch (err) {
          return `cannot read it: ${(err as Error).message}`;
        }
      });
      if (path === CANCEL) return CANCEL;
      if (!path.trim()) return undefined;
      const body = system.readFile(path.trim(), MAX_CREDENTIAL_FILE).trim();
      ui.log('Read the file. Delete it once the key is stored (suprov keeps an encrypted copy).');
      return body;
    }
    const s = await ui.secret(`${g.secretHint ?? `Paste your ${g.displayName} key`}${g.keyOptional ? ' (optional, Enter for none)' : ' (Enter to skip)'}`, (x) => (x.trim() ? validatePastedSecret(x, g.keyOptional) : undefined));
    if (s === CANCEL) return CANCEL;
    if (!s.trim()) return g.keyOptional ? '' : undefined;
    return s.trim();
  }
}
