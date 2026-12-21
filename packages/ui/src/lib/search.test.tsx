import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette, palette } from '../components/Search';
import { AppContext, type AppCtx } from './app';
import { editDistance, matchToken, rank } from './fuzzy';
import { filterFromParams, filterProviders, filterToParams, isInAppPath, searchGroups, searchItems, valuesOf } from './search';
import type { ProviderView } from './types';

// The page test reads the real clock, so "exhausted until NOW + 1 h" must be relative to it.
const NOW = Date.now();
const prov = (id: string, over: Partial<ProviderView> = {}): ProviderView =>
  ({
    id,
    displayName: id[0]!.toUpperCase() + id.slice(1),
    apiStyle: 'openai',
    freeTier: 'daily',
    status: 'verified',
    local: false,
    supported: true,
    operations: ['chat'],
    enabled: true,
    priority: 0,
    configured: true,
    policy: { trainsOnFreeData: 'unknown', cardRequired: 'unknown', commercialUseAllowedOnFree: 'unknown' },
    limits: {},
    authFields: [],
    keyOptional: false,
    discovery: 'list',
    modelCount: 2,
    modelDiscovery: [],
    health: { errorRate: 0, samples: 0 },
    capacity: [{ providerId: id, keyId: 'k', keyLabel: 'main', model: '*', confidence: 'reported', headroomRatio: 0.8 }],
    ...over,
  }) as ProviderView;

const PROVIDERS = [
  prov('groq', { capacity: [{ providerId: 'groq', keyId: 'k', keyLabel: 'main', model: '*', confidence: 'reported', headroomRatio: 0.05 }] }),
  prov('gemini', { displayName: 'Google AI Studio', operations: ['chat', 'embeddings', 'image-generation'] }),
  prov('openrouter', { displayName: 'OpenRouter', capacity: [{ providerId: 'openrouter', keyId: 'k', keyLabel: 'main', model: '*', confidence: 'stale', headroomRatio: 0, exhaustedUntil: NOW + 3_600_000 }] }),
  prov('mistral', { freeTier: 'monthly', operations: ['chat', 'embeddings'] }),
  prov('together', { freeTier: 'trial', configured: false, capacity: [] }),
  prov('ollama', { freeTier: 'self-host', local: true, configured: false, capacity: [] }),
  prov('openai', { displayName: 'OpenAI', freeTier: 'none', configured: false, capacity: [], operations: ['chat', 'speech', 'video-generation'] }),
];
const MODELS = [
  { id: 'auto', owned_by: 'suprov' },
  { id: 'gemini/gemini-2.5-flash', owned_by: 'gemini' },
  { id: 'gemini/gemini-2.5-pro', owned_by: 'gemini' },
  { id: 'openrouter/google/gemini-2.5-flash', owned_by: 'openrouter' },
  { id: 'groq/llama-3.3-70b-versatile', owned_by: 'groq' },
];
const KEYS = [{ id: 'openrouter:main', providerId: 'openrouter', label: 'main', masked: 'sk-or-…SECRET1', fields: { accountId: 'acct-SECRET2' } }];
const modelsBy = new Map([
  ['gemini', ['gemini-2.5-flash', 'gemini-2.5-pro']],
  ['openrouter', ['google/gemini-2.5-flash']],
  ['groq', ['llama-3.3-70b-versatile']],
]);

describe('fuzzy ranking', () => {
  it('tolerates typos and transpositions, prefers prefixes and word starts', () => {
    expect(editDistance('gemnii', 'gemini')).toBe(1);
    expect(matchToken('usa', 'usage')!.score).toBeGreaterThan(matchToken('sag', 'usage')!.score);
    expect(rank('opnerouter', [{ id: 'a', title: 'OpenRouter' }, { id: 'b', title: 'Routing' }])[0]!.item.id).toBe('a');
    expect(rank('gemni-2.5-flash', [{ id: 'a', title: 'gemini-2.5-flash' }, { id: 'b', title: 'llama-3.3-70b' }], { threshold: 0.45 }).map((r) => r.item.id)).toEqual(['a']);
  });
});

describe('dashboard search sources', () => {
  const items = searchItems({ providers: PROVIDERS, keys: KEYS as never, models: MODELS });
  const top = (q: string) => searchGroups(items, q).flatMap((g) => g.items.map((x) => x.item.id))[0];

  it('finds pages, routing settings, providers, keys, models and actions', () => {
    expect(top('routng')).toBe('page:/routing');
    expect(top('privacy')).toMatch(/^setting:\/routing#privacy-h/);
    expect(top('scoring weights')).toMatch(/weights-h/);
    expect(top('opnrouter')).toBe('provider:openrouter');
    expect(top('gemini-2.5-flash')).toBe('model:gemini/gemini-2.5-flash');
    expect(top('add key openrouter')).toBe('action:add-key:openrouter');
    expect(top('toggle theme')).toBe('action:toggle-theme');
    expect(searchGroups(items, 'openrouter main').flatMap((g) => g.items.map((x) => x.item.id))).toContain('key:openrouter:main');
  });

  it('never carries key values or fields, and only follows in-app paths', () => {
    expect(JSON.stringify(items)).not.toMatch(/SECRET|sk-or|acct-/);
    expect(items.every((i) => !i.to || isInAppPath(i.to))).toBe(true);
    for (const bad of ['//evil.example', 'https://evil.example', 'javascript:alert(1)']) expect(isInAppPath(bad)).toBe(false);
  });
});

describe('provider filter', () => {
  const run = (qs: string) => filterProviders(PROVIDERS, modelsBy, filterFromParams(new URLSearchParams(qs)), NOW).items.map((p) => p.id);

  it('derives facets and combines them (OR within, AND across)', () => {
    expect(valuesOf(PROVIDERS[0]!, NOW).status).toEqual(['limited']);
    expect(valuesOf(PROVIDERS[2]!, NOW).status).toEqual(['exhausted']);
    expect(valuesOf(PROVIDERS[6]!, NOW).cap).toEqual(['chat', 'video', 'speech']);
    expect(run('status=limited,exhausted')).toEqual(['groq', 'openrouter']);
    expect(run('tier=free&cap=embeddings')).toEqual(['gemini', 'mistral']);
    expect(run('tier=paid,trial&key=none')).toEqual(['together', 'openai']);
    expect(run('tier=selfhost')).toEqual(['ollama']);
  });

  it('answers "which provider has gemini-2.5-flash?" with the matching models', () => {
    const r = filterProviders(PROVIDERS, modelsBy, filterFromParams(new URLSearchParams('model=gemni-2.5-flash')), NOW);
    expect(r.items.map((p) => p.id)).toEqual(['gemini', 'openrouter']);
    expect(r.matches.get('openrouter')!.models.map((m) => m.id)).toEqual(['google/gemini-2.5-flash']);
  });

  it('round-trips through the URL', () => {
    const f = filterFromParams(new URLSearchParams('q=groq&status=bogus,limited&all=1'));
    expect(f).toEqual({ q: 'groq', sel: { status: ['limited'] }, all: true });
    expect(filterToParams({ ...f, q: '' }, new URLSearchParams('x=1&addKey=groq')).toString()).toBe('x=1&status=limited&all=1');
  });
});

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search + l.hash}</output>;
}

function renderPalette(setTheme = vi.fn()) {
  const client = { providers: async () => PROVIDERS, keys: async () => KEYS, models: async () => MODELS };
  const ctx = { client, token: 't', refreshInfo: async () => {}, logout: vi.fn(), theme: 'light', setTheme } as unknown as AppCtx;
  render(
    <AppContext.Provider value={ctx}>
      <MemoryRouter initialEntries={['/usage']}>
        <button type="button">opener</button>
        <input aria-label="other" />
        <CommandPalette />
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </AppContext.Provider>,
  );
  return { setTheme };
}

describe('command palette', () => {
  beforeEach(() => {
    localStorage.clear();
    act(() => palette.close());
  });

  it('opens with Ctrl+K / ⌘K and "/" (not while typing), moves with arrows, opens with Enter, restores focus and remembers', async () => {
    renderPalette();
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    fireEvent.keyDown(screen.getByLabelText('other'), { key: '/' });
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const box = screen.getByRole('combobox', { name: 'Search the dashboard' });
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: 'gemini flash' } });
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(1));
    const opts = () => screen.getAllByRole('option');
    expect(opts()[0]).toHaveAttribute('aria-selected', 'true');
    expect(opts()[0]).toHaveTextContent('gemini-2.5-flash');
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(opts()[opts().length - 1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByTestId('where')).toHaveTextContent('/providers?q=gemini-2.5-flash');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(document.activeElement).toBe(opener);

    fireEvent.keyDown(document.body, { key: '/' });
    expect(within(screen.getByRole('group', { name: 'Recent' })).getByRole('option')).toHaveTextContent('gemini-2.5-flash');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('switches scope with Tab and runs actions', async () => {
    const { setTheme } = renderPalette();
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const box = screen.getByRole('combobox');
    fireEvent.change(box, { target: { value: 'them' } });
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(box, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Actions' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(box, { key: 'Tab', shiftKey: true });
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(box, { key: 'Tab' });
    fireEvent.change(box, { target: { value: 'toggle theme' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(setTheme).toHaveBeenCalledWith('dark');
  });
});

describe('Providers page filter', () => {
  it('shows only providers serving the model in ?model=, with the matching models, and writes chips to the URL', async () => {
    const { Providers } = await import('../pages/Providers');
    const { ToastProvider } = await import('../components/ui');
    const client = { providers: async () => PROVIDERS, keys: async () => [], capacity: async () => ({ at: 0, capacity: [] }), models: async () => MODELS };
    const ctx = { client, token: 't', refreshInfo: async () => {}, logout: vi.fn(), theme: 'light', setTheme: vi.fn() } as unknown as AppCtx;
    render(
      <AppContext.Provider value={ctx}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/providers?model=gemini-2.5-flash']}>
            <Routes>
              <Route
                path="/providers"
                element={
                  <>
                    <Providers />
                    <Where />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </AppContext.Provider>,
    );
    const list = await screen.findByRole('list', { name: 'Providers' });
    await waitFor(() => expect(screen.getAllByLabelText('Matching models')).toHaveLength(2));
    expect(within(list).getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Google AI Studio', 'OpenRouter']);
    expect(screen.getByText(/2 of 7 providers/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Status' })).getByRole('button', { name: /Limited/ }));
    expect(screen.getByTestId('where')).toHaveTextContent('/providers?status=limited');
    expect(within(list).getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Groq']);
  });
});
