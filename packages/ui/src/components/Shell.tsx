import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router';
import { useApp } from '../lib/app';
import { IconChart, IconGrid, IconLogout, IconMenu, IconMoon, IconPlug, IconRoute, IconSpark, IconSun, IconX } from './Icons';
import { Wordmark } from './Mark';
import { CommandPalette, SearchButton, palette } from './Search';

const NAV = [
  { to: '/welcome', label: 'Get started', icon: IconSpark },
  { to: '/providers', label: 'Providers', icon: IconGrid },
  { to: '/routing', label: 'Routing', icon: IconRoute },
  { to: '/usage', label: 'Usage', icon: IconChart },
  { to: '/connect', label: 'Connect', icon: IconPlug },
];

export function ThemeToggle({ theme, setTheme }: { theme: 'light' | 'dark'; setTheme: (t: 'light' | 'dark') => void }) {
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button type="button" className="btn btn-ghost btn-icon" onClick={() => setTheme(next)} aria-label={`Switch to ${next} theme`} title={`Switch to ${next} theme`}>
      {theme === 'dark' ? <IconSun /> : <IconMoon />}
    </button>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { info, theme, setTheme, logout } = useApp();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);

  const nav = (
    <nav aria-label="Main" className="flex flex-col gap-1">
      {NAV.map(({ to, label, icon: I }) => (
        <NavLink key={to} to={to} className="nav-link">
          <I />
          {label}
        </NavLink>
      ))}
    </nav>
  );

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[248px_1fr]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 btn">
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-screen flex-col border-r border-line px-4 py-6 lg:flex">
        <div className="px-2">
          <Wordmark />
        </div>
        <SearchButton className="mt-6" />
        <div className="mt-4 flex-1">{nav}</div>
        <div className="card-flat flex flex-col gap-1 p-3 text-[12px] text-muted">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-ok" aria-hidden="true" />
            <span className="font-semibold text-ink-2">Gateway online</span>
          </div>
          <span className="num">
            v{info?.version} · {info?.edition} · {info?.keys ?? 0} key{info?.keys === 1 ? '' : 's'}
          </span>
        </div>
        <div className="mt-3 flex items-center justify-between">
          <ThemeToggle theme={theme} setTheme={setTheme} />
          <button className="btn btn-ghost btn-sm" onClick={logout}>
            <IconLogout size={16} /> Lock
          </button>
        </div>
      </aside>

      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-line bg-[color-mix(in_srgb,var(--paper)_85%,transparent)] px-4 py-3 backdrop-blur lg:hidden">
        <Wordmark size={26} />
        <div className="flex items-center gap-1">
          <button className="btn btn-ghost btn-icon" onClick={palette.open} aria-label="Search" aria-haspopup="dialog">
            <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </button>
          <ThemeToggle theme={theme} setTheme={setTheme} />
          <button className="btn btn-ghost btn-icon" aria-expanded={open} aria-controls="mobile-nav" aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen((o) => !o)}>
            {open ? <IconX /> : <IconMenu />}
          </button>
        </div>
      </header>
      {open && (
        <div id="mobile-nav" className="fade sticky top-[57px] z-20 border-b border-line bg-paper px-4 py-3 lg:hidden">
          {nav}
          <button className="nav-link mt-1 w-full" onClick={logout}>
            <IconLogout /> Lock
          </button>
        </div>
      )}

      <main id="main" className="mx-auto w-full max-w-[1180px] px-4 py-8 sm:px-8 lg:py-12" tabIndex={-1}>
        {children}
      </main>
      <CommandPalette />
    </div>
  );
}
