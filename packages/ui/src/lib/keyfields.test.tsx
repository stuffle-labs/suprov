import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { KeyForm } from '../components/KeyForm';
import { ModelList } from '../components/ModelList';
import { AppContext, type AppCtx } from './app';
import { fieldProblem, stepStates } from './keyfields';
import type { ProviderView } from './types';

const base = { apiStyle: 'openai', freeTier: 'daily', status: 'verified', local: false, supported: true, operations: ['chat'], enabled: true, priority: 0, configured: false, policy: { trainsOnFreeData: 'unknown', cardRequired: 'unknown', commercialUseAllowedOnFree: 'unknown' }, limits: {}, keyOptional: false, discovery: 'list', modelCount: 0, modelDiscovery: [], health: { errorRate: 0, samples: 0 }, capacity: [] };
const studio = { ...base, id: 'google-ai-studio', displayName: 'Google AI Studio', authFields: [], family: { id: 'google', label: 'Google Gemini', surface: 'AI Studio', summary: 'No project needed.', order: 0 } } as unknown as ProviderView;
const vertex = {
  ...base,
  id: 'vertex-ai-apikey',
  displayName: 'Vertex (API key)',
  authFields: [
    { name: 'project', label: 'GCP project id', required: true, pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$', patternHint: '6–30 lowercase letters, digits or hyphens' },
    { name: 'location', label: 'Location', required: false, default: 'global' },
  ],
  family: { id: 'google', label: 'Google Gemini', surface: 'Vertex AI', summary: 'Needs a GCP project.', order: 1 },
} as unknown as ProviderView;

const ctx = (client: Partial<AppCtx['client']>) => ({ client, token: 't', refreshInfo: async () => {}, logout: () => {}, theme: 'light', setTheme: () => {} }) as unknown as AppCtx;

describe('key fields', () => {
  it('checks required, pattern and options like the gateway', () => {
    expect(fieldProblem(vertex.authFields[0]!, '')).toBe('GCP project id is required');
    expect(fieldProblem(vertex.authFields[0]!, 'Bad_Id')).toMatch(/6–30 lowercase/);
    expect(fieldProblem(vertex.authFields[1]!, '')).toBeUndefined();
    expect(stepStates('project')).toEqual(['ok', 'ok', 'bad', 'skip']);
    expect(stepStates('ok')).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('offers a surface chooser for Google and renders the chosen surface’s fields, sending defaults implicitly', async () => {
    const addKey = vi.fn(async () => ({ key: { id: 'k', providerId: 'vertex-ai-apikey', label: 'main', masked: '…abcd', fields: {} }, validation: { ok: false, checkedAt: 0, message: 'upstream 403: API has not been used in project', stage: 'project' as const, hint: 'Check GCP project id.' } }));
    render(
      <AppContext.Provider value={ctx({ addKey } as never)}>
        <KeyForm provider={studio} providers={[vertex, studio]} />
      </AppContext.Provider>,
    );
    expect(screen.queryByLabelText(/GCP project id/)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Vertex AI/ }));
    const project = screen.getByLabelText(/GCP project id/);
    fireEvent.change(screen.getByLabelText(/^API key/), { target: { value: 'AIza-secret-value' } });
    fireEvent.change(project, { target: { value: 'Bad_Id' } });
    fireEvent.blur(project);
    expect(screen.getByText(/6–30 lowercase/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save & test' })).toBeDisabled();
    fireEvent.change(project, { target: { value: 'my-project-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save & test' }));
    await waitFor(() => expect(addKey).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'vertex-ai-apikey', fields: { project: 'my-project-1' } })));
    expect(await screen.findByText('Project or account not set up')).toBeInTheDocument();
    expect(screen.getByText('Check GCP project id.')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Test steps' }).textContent).toMatch(/✓ Key accepted.*✗ Project/);
  });
});

describe('model list on a provider card', () => {
  it('loads on open, shows chips, price, context and cooling down, and filters', async () => {
    const providerModels = vi.fn(async () => [
      { id: 'gemini-2.5-flash', capabilities: ['chat'], contextWindow: 1_048_576, free: true, price: null, status: 'available', until: null, reason: null, keys: ['k'] },
      { id: 'text-embedding-004', capabilities: ['embeddings'], contextWindow: 2048, free: false, price: { unit: 'token', inputPerM: 0.02 }, status: 'cooling-down', until: new Date(Date.now() + 60_000).toISOString(), reason: '404', keys: ['k'] },
    ]);
    render(
      <AppContext.Provider value={ctx({ providerModels } as never)}>
        <ModelList providerId="google-ai-studio" count={2} now={Date.now()} />
      </AppContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Models \(2\)/ }));
    const list = await screen.findByRole('list', { name: 'Models offered' });
    expect(list.textContent).toMatch(/gemini-2\.5-flash.*Free.*chat.*ctx 1M/);
    expect(list.textContent).toMatch(/text-embedding-004.*\$0\.02 \/ \$– per 1M.*embeddings.*Cooling down/);
    expect(providerModels).toHaveBeenCalledTimes(1);
  });
});
