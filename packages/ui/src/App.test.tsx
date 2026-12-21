import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { SsoGate } from './components/SsoGate';

describe('App bootstrap', () => {
  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the connect screen without a token', () => {
    render(
      <MemoryRouter>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText('Access token')).toBeInTheDocument();
  });

  it('uses a #token= link, strips it and calls the admin API with it', async () => {
    window.history.replaceState(null, '', '/#token=spv_fragment_123');
    const f = vi.fn(async (url: string) => {
      if (url === '/admin/api/info') return Response.json({ edition: 'public', version: '0.1.0', baseUrl: 'http://127.0.0.1:8787/v1', providers: 3, keys: 1, localRuntimes: [], catalogueIssues: [] });
      if (url === '/admin/api/providers') return Response.json({ providers: [] });
      if (url === '/admin/api/keys') return Response.json({ keys: [] });
      return Response.json({ at: 0, capacity: [] });
    });
    vi.stubGlobal('fetch', f);
    render(
      <MemoryRouter initialEntries={['/providers']}>
        <App />
      </MemoryRouter>,
    );
    expect(window.location.hash).toBe('');
    await waitFor(() => expect(screen.getByText('Live headroom, before every call')).toBeInTheDocument());
    const call = f.mock.calls.find(([u]) => u === '/admin/api/info') as unknown as [string, RequestInit];
    expect(new Headers(call[1].headers).get('authorization')).toBe('Bearer spv_fragment_123');
  });

  it('signs in again through the identity provider when an SSO session expires (never the token screen)', async () => {
    sessionStorage.setItem('suprov.token', 'expired.iam.jwt');
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, pathname: '/providers', search: '', origin: 'https://suprov.test' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/auth-config') return Response.json({ mode: 'oidc', issuer: 'https://iam.test', clientId: 'c1' });
      if (url.endsWith('/.well-known/openid-configuration')) return Response.json({ authorization_endpoint: 'https://iam.test/authorize', token_endpoint: 'https://iam.test/token' });
      return new Response('{}', { status: 401 });
    }));
    render(
      <MemoryRouter>
        <SsoGate>
          <App />
        </SsoGate>
      </MemoryRouter>,
    );
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(String(assign.mock.calls[0][0])).toContain('https://iam.test/authorize');
    expect(screen.queryByLabelText('Access token')).not.toBeInTheDocument();
  });
});

describe('login screen', () => {
  it('shows a copyable token command that works from the repo root without a global install', async () => {
    const { Login, TOKEN_COMMAND } = await import('./pages/Login');
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    render(<Login onConnect={() => {}} theme="light" setTheme={() => {}} />);
    expect(TOKEN_COMMAND).toBe('npm run -s token');
    expect(screen.getByText(TOKEN_COMMAND)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: `Copy the command ${TOKEN_COMMAND}` })));
    expect(writeText).toHaveBeenCalledWith(TOKEN_COMMAND);
  });
});
