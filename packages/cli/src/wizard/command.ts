import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildKeyGuides, builtinProvidersDir, createGateway, guidesDirOf, KeyGoal, loadCatalogue, loadKeyGuides, suprovHome, type KeyGoalId } from '@suprov/core';
import { gatewayBackend, serverBackend, type AdminCall, type WizardBackend } from './backend.js';
import { clackPrompter, linePrompter, type Prompter } from './prompts.js';
import { nodeSystem, ProgressFile } from './system.js';
import { runKeyWizard } from './wizard.js';

export const WIZARD_HELP = `suprov keys wizard [--goal G ...] [--provider ID ...] [--restart] [--no-browser]

Guided key procurement: pick goals, follow each provider's steps, paste keys into a hidden prompt.
Goals: ${KeyGoal.options.join(', ')}. Progress (provider ids only) is saved in $SUPROV_HOME/wizard-progress.json.
`;

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** The guides from the local catalogue, for a running gateway too old to serve /key-guides. */
function localGuides() {
  const dirs = [builtinProvidersDir(), join(suprovHome(), 'providers')];
  return buildKeyGuides(loadCatalogue({ dirs }).providers.values(), loadKeyGuides(dirs.map(guidesDirOf)).guides);
}

async function pickBackend(adminCall: AdminCall): Promise<WizardBackend> {
  const probe = await adminCall('/key-guides');
  // A gateway on the port that refuses this home's token belongs to another SUPROV_HOME: use the local store.
  if (probe && probe.status !== 401 && probe.status !== 403) {
    const server = serverBackend(adminCall);
    return probe.status === 404 ? { ...server, guides: async () => localGuides() } : server;
  }
  const { gateway } = await createGateway({ overrides: { poller: { enabled: false, concurrency: 1, microProbe: false } }, logger: quietLogger });
  return gatewayBackend(gateway);
}

export async function cmdKeysWizard(args: string[], adminCall: AdminCall, prompter?: Prompter): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { goal: { type: 'string', multiple: true }, provider: { type: 'string', multiple: true }, restart: { type: 'boolean' }, 'no-browser': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) return void process.stdout.write(WIZARD_HELP);
  const goals = values.goal?.flatMap((g) => g.split(',')).map((g) => {
    const r = KeyGoal.safeParse(g.trim());
    if (!r.success) throw new Error(`unknown goal ${g} (use ${KeyGoal.options.join(', ')})`);
    return r.data as KeyGoalId;
  });
  const ui = prompter ?? (process.stdin.isTTY ? clackPrompter() : linePrompter(process.stdin, process.stdout));
  const backend = await pickBackend(adminCall);
  try {
    const summary = await runKeyWizard(
      { goals, providers: values.provider?.flatMap((p) => p.split(',')).map((p) => p.trim()).filter(Boolean), restart: values.restart, noBrowser: values['no-browser'] || !process.stdout.isTTY },
      { prompter: ui, backend, system: nodeSystem(), progress: new ProgressFile(join(suprovHome(), 'wizard-progress.json')) },
    );
    if (summary.outcomes.some((o) => o.status === 'failed')) process.exitCode = 1;
  } finally {
    ui.close();
    await backend.close();
  }
}
