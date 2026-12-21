import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '../lib/api';
import { AppContext, type AppCtx } from '../lib/app';
import { catalogueLink, loadProgress, type KeyGuide } from '../lib/keyGuides';
import type { ProviderView } from '../lib/types';
import { KeyWizard } from './KeyWizard';

const SECRET = 'ui-wizard-secret-5d1e8b';

const guide: KeyGuide = {
  id: 'cf',
  displayName: 'Cloudflare',
  freeTier: 'daily',
  local: false,
  keysUrl: 'https://dash.provider.test/tokens',
  signupUrl: 'https://dash.provider.test/sign-up',
  keyOptional: false,
  goals: ['free-chat'],
  minutes: 5,
  score: 1.6,
  steps: ['Create a token from the Workers AI template.'],
  leastPrivilege: ['Use the template only.'],
  fields: [{ name: 'accountId', label: 'Account id', required: true, where: 'Dashboard sidebar → Account ID', patternHint: '32 hex characters' }],
  secretInput: 'paste',
  badges: [{ id: 'no-card', label: 'no card', good: true }],
};

const provider = {
  id: 'cf',
  displayName: 'Cloudflare',
  apiStyle: 'cloudflare',
  freeTier: 'daily',
  status: 'verified',
  local: false,
  supported: true,
  operations: ['chat'],
  enabled: true,
  priority: 0,
  configured: false,
  policy: { trainsOnFreeData: false, cardRequired: false, commercialUseAllowedOnFree: true },
  limits: {},
  authFields: [{ name: 'accountId', label: 'accountId', required: true }],
  keyOptional: false,
  discovery: 'cloudflare-models',
  listing: 'callable',
  modelCount: 0,
  modelDiscovery: [],
  health: { errorRate: 0, samples: 0 },
  capacity: [],
} as unknown as ProviderView;

function setup() {
  const posted: unknown[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/admin/api/key-guides') return Response.json({ guides: [guide] });
    if (url === '/admin/api/keys' && init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ key: { id: 'k1', providerId: 'cf', label: 'cf-1', masked: '…b', fields: {} }, validation: { ok: true, checkedAt: 1, message: 'ok', modelsFound: 3 } }, { status: 201 });
    }
    return Response.json({});
  });
  const client = createClient({ token: () => 't', fetch: fetch as unknown as typeof globalThis.fetch });
  const ctx = { client, token: 't', refreshInfo: async () => {}, logout: vi.fn(), theme: 'light', setTheme: vi.fn() } as unknown as AppCtx;
  render(
    <AppContext.Provider value={ctx}>
      <KeyWizard providers={[provider]} onChanged={() => {}} />
    </AppContext.Provider>,
  );
  return { posted };
}

describe('Get started guided setup', () => {
  beforeEach(() => localStorage.clear());

  it('walks one provider: steps, catalogue link in a new tab, field help, masked key, live check', async () => {
    const { posted } = setup();
    fireEvent.click(await screen.findByRole('button', { name: /start guided setup/i }));

    expect(screen.getByText('Create a token from the Workers AI template.')).toBeInTheDocument();
    expect(screen.getByText(/Dashboard sidebar → Account ID/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /keys page/i });
    expect(link).toHaveAttribute('href', guide.keysUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');

    const secret = screen.getByLabelText(/API key/i);
    expect(secret).toHaveAttribute('type', 'password');
    fireEvent.change(secret, { target: { value: SECRET } });
    fireEvent.change(screen.getByLabelText(/accountId/), { target: { value: '0123456789abcdef0123456789abcdef' } });
    fireEvent.click(screen.getByRole('button', { name: /save & test/i }));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ providerId: 'cf', secret: SECRET, fields: { accountId: '0123456789abcdef0123456789abcdef' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /next/i })).toBeEnabled());
    expect(JSON.stringify(localStorage)).not.toContain(SECRET);
    expect(loadProgress().done).toEqual(['cf']);

    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(await screen.findByText('Summary')).toBeInTheDocument();
    expect(screen.getByText(/3 models/)).toBeInTheDocument();
  });

  it('skips and remembers the skip (ids only)', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: /start guided setup/i }));
    fireEvent.click(screen.getByRole('button', { name: /^skip$/i }));
    expect(await screen.findByText(/skipped/)).toBeInTheDocument();
    expect(loadProgress()).toEqual({ done: [], skipped: ['cf'] });
  });

  it('only links https catalogue URLs', () => {
    expect(catalogueLink({ keysUrl: 'javascript:alert(1)' }, 'keys')).toBeUndefined();
    expect(catalogueLink({ keysUrl: 'http://plain.test/keys' }, 'keys')).toBeUndefined();
    expect(catalogueLink({ signupUrl: 'https://ok.test/join' }, 'signup')).toBe('https://ok.test/join');
  });
});
