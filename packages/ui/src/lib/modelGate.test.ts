import { describe, expect, it } from 'vitest';
import { gateAllows, switchMode, toggleModel } from './modelGate';

describe('model gate edits', () => {
  it('toggles within allowlist and denylist; turning one off without a gate starts a denylist', () => {
    expect(toggleModel(null, 'claude-x', false)).toEqual({ mode: 'denylist', models: ['claude-x'] });
    expect(toggleModel({ mode: 'allowlist', models: ['gpt-a'] }, 'gpt-b', true)).toEqual({ mode: 'allowlist', models: ['gpt-a', 'gpt-b'] });
    expect(toggleModel({ mode: 'allowlist', models: ['gpt-a', 'gpt-b'] }, 'gpt-a', false)).toEqual({ mode: 'allowlist', models: ['gpt-b'] });
    expect(gateAllows({ mode: 'allowlist', models: ['gpt-*'] }, 'new-model')).toBe(false);
    expect(gateAllows({ mode: 'denylist', models: ['claude-*'] }, 'new-model')).toBe(true);
  });

  it('a glob that would keep the model in its old state is expanded into the other offered ids', () => {
    const next = toggleModel({ mode: 'allowlist', models: ['gpt-*'] }, 'gpt-a', false, ['gpt-a', 'gpt-b', 'claude-x']);
    expect(next).toEqual({ mode: 'allowlist', models: ['gpt-b'] });
    expect(gateAllows(next, 'gpt-a')).toBe(false);
  });

  it('switching mode keeps the same models enabled', () => {
    const g = { mode: 'denylist' as const, models: ['claude-*'] };
    expect(switchMode(g, 'allowlist', ['gpt-a', 'claude-x'])).toEqual({ mode: 'allowlist', models: ['gpt-a'] });
    expect(switchMode(null, 'allowlist', ['gpt-a'])).toEqual({ mode: 'allowlist', models: ['gpt-a'] });
  });
});
