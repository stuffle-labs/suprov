import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';
import { highlightParts, type Ranges } from '../lib/fuzzy';
import { useApp } from '../lib/app';
import { isInAppPath, SCOPES, scopeOf, searchGroups, searchItems, type ActionId, type SearchData, type SearchItem } from '../lib/search';

/** Text with matched spans in <mark>. */
export function Highlight({ text, ranges }: { text: string; ranges: Ranges }) {
  return (
    <>
      {highlightParts(text, ranges).map((p, i) =>
        p.match ? (
          <mark key={i} className="bg-transparent font-bold text-inherit underline decoration-signal underline-offset-2">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

const isApple = () => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

/** The person is typing somewhere (through shadow roots): "/" must not open the palette then. */
export function isTyping(e: Event): boolean {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
  return path.some((n) => n instanceof HTMLElement && (n.isContentEditable || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT' || (n.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'submit', 'range'].includes((n as HTMLInputElement).type))));
}

// One palette per page; the sidebar field, the header button and the shortcut all open it.
let open = false;
const subs = new Set<() => void>();
const setOpen = (v: boolean) => {
  open = v;
  subs.forEach((s) => s());
};
export const palette = { open: () => setOpen(true), close: () => setOpen(false) };

const RECENT_KEY = 'suprov.search.recent';
type Recent = Pick<SearchItem, 'id' | 'kind' | 'group' | 'title' | 'subtitle' | 'to' | 'action'>;
const readRecent = (): Recent[] => {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((r) => r && typeof r.id === 'string' && typeof r.title === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
};

/** The visible search field: looks like an input, opens the palette. */
export function SearchButton({ className = '' }: { className?: string }) {
  return (
    <button type="button" className={`search-trigger ${className}`} onClick={palette.open} aria-haspopup="dialog" aria-keyshortcuts={isApple() ? 'Meta+K' : 'Control+K'}>
      <svg aria-hidden width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <span className="flex-1 text-left">Search…</span>
      <kbd className="kbd">{isApple() ? '⌘K' : 'Ctrl K'}</kbd>
    </button>
  );
}

/** Loads providers, keys and models once the palette first opens (the data the pages already use). */
function useSearchData(enabled: boolean): SearchData {
  const { client } = useApp();
  const [data, setData] = useState<SearchData>({});
  const loaded = useRef(false);
  useEffect(() => {
    if (!enabled || loaded.current) return;
    loaded.current = true;
    const keep = <K extends keyof SearchData>(k: K) => (v: SearchData[K]) => setData((d) => ({ ...d, [k]: v }));
    client.providers().then(keep('providers'), () => {});
    client.keys().then(keep('keys'), () => {});
    client.models().then(keep('models'), () => {});
  }, [enabled, client]);
  return data;
}

/**
 * Command palette: ⌘K / Ctrl+K (or "/" outside text fields) opens it. ↑/↓ move (wrapping), Enter opens, Esc closes,
 * Tab / Shift+Tab switch scope. Finds pages, sections, routing settings, providers, keys (labels), models and actions.
 */
export function CommandPalette() {
  const isOpen = useSyncExternalStore(
    (s) => (subs.add(s), () => subs.delete(s)),
    () => open,
    () => false,
  );
  const { theme, setTheme, logout } = useApp();
  const navigate = useNavigate();
  const uid = useId().replace(/:/g, '');
  const [q, setQ] = useState('');
  const [scope, setScope] = useState('');
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<Recent[]>(readRecent);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<Element | null>(null);
  const data = useSearchData(isOpen);
  const items = useMemo(() => searchItems(data), [data]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        setOpen(!open);
      } else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e)) {
        e.preventDefault();
        setOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setQ('');
      setScope('');
      return;
    }
    opener.current = document.activeElement;
    input.current?.focus();
    return () => {
      const back = opener.current;
      if (back instanceof HTMLElement && back.isConnected) back.focus();
    };
  }, [isOpen]);

  const groups = useMemo(() => {
    if (q.trim()) return searchGroups(items, q, { scope, recent: recent.map((r) => r.id) });
    const rec = recent.filter((r) => !scope || scopeOf(r.kind) === scope).map((r) => ({ item: r as SearchItem, ranges: [] as Ranges }));
    const sugg = items.filter((i) => i.kind === 'page' && (!scope || scope === 'page') && !recent.some((r) => r.id === i.id)).map((item) => ({ item, ranges: [] as Ranges }));
    return [...(rec.length ? [{ group: 'Recent', items: rec }] : []), ...(sugg.length ? [{ group: 'Pages', items: sugg }] : [])];
  }, [items, q, scope, recent]);
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  useEffect(() => setActive(0), [q, scope]);
  useEffect(() => {
    document.getElementById(`${uid}-o-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, uid]);

  function run(action: ActionId) {
    if (action === 'toggle-theme') setTheme(theme === 'dark' ? 'light' : 'dark');
    else if (action === 'lock') logout();
    else if (action.startsWith('add-key:')) navigate(`/providers?all=1&addKey=${encodeURIComponent(action.slice(8))}`);
  }

  function choose(i: number) {
    const item = flat[i]?.item;
    if (!item) return;
    const plain: Recent = { id: item.id, kind: item.kind, group: item.group, title: item.title, subtitle: item.subtitle, to: item.to, action: item.action };
    const next = [plain, ...recent.filter((r) => r.id !== item.id)].slice(0, 8);
    setRecent(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      /* storage blocked */
    }
    setOpen(false);
    if (item.action) return run(item.action);
    if (item.to && isInAppPath(item.to)) {
      navigate(item.to);
      const hash = item.to.split('#')[1];
      if (hash) setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const n = flat.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (n) setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      choose(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const i = Math.max(0, SCOPES.findIndex((s) => s.id === scope));
      setScope(SCOPES[(i + (e.shiftKey ? -1 : 1) + SCOPES.length) % SCOPES.length]!.id);
    }
  }

  if (!isOpen) return null;
  let index = -1;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]">
      <div aria-hidden className="fade absolute inset-0 bg-[rgba(10,12,16,.38)] backdrop-blur-[2px]" data-testid="palette-scrim" onClick={() => setOpen(false)} />
      <div role="dialog" aria-modal="true" aria-label="Search the dashboard" className="card rise relative flex max-h-[min(560px,76dvh)] w-full max-w-[640px] flex-col overflow-hidden p-0">
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <svg aria-hidden width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="text-muted">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls={`${uid}-list`}
            aria-activedescendant={flat.length ? `${uid}-o-${active}` : undefined}
            aria-autocomplete="list"
            aria-label="Search the dashboard"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-muted"
            placeholder="Search pages, providers, models, settings… or an action"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <kbd className="kbd">Esc</kbd>
        </div>
        <div className="flex flex-wrap gap-1.5 border-b border-line px-4 py-2" role="group" aria-label="Search in">
          {SCOPES.map((s) => (
            <button key={s.id} type="button" tabIndex={-1} className="facet-chip" aria-pressed={scope === s.id} onMouseDown={(e) => e.preventDefault()} onClick={() => setScope(s.id)}>
              {s.label}
            </button>
          ))}
        </div>
        <div id={`${uid}-list`} role="listbox" aria-label="Results" className="flex-1 overflow-y-auto px-2 pb-2">
          {groups.map((g, gi) => (
            <div key={g.group} role="group" aria-labelledby={`${uid}-g-${gi}`}>
              <div id={`${uid}-g-${gi}`} role="presentation" className="px-2 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.1em] text-muted">
                {g.group}
              </div>
              {g.items.map(({ item, ranges }) => {
                index += 1;
                const i = index;
                return (
                  <div
                    key={item.id}
                    id={`${uid}-o-${i}`}
                    role="option"
                    aria-selected={i === active}
                    className={`flex cursor-pointer items-center gap-3 rounded-[var(--radius-sm)] px-3 py-2 ${i === active ? 'bg-glow text-ink' : 'text-ink-2'}`}
                    onMouseMove={() => i !== active && setActive(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(i)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-[14px] ${item.kind === 'model' ? 'mono' : ''}`}>
                        <Highlight text={item.title} ranges={ranges} />
                      </span>
                      {item.subtitle && <span className="block truncate text-[12px] text-muted">{item.subtitle}</span>}
                    </span>
                    <span className="text-[11px] text-muted">{KIND_HINT[item.kind]}</span>
                  </div>
                );
              })}
            </div>
          ))}
          {!flat.length && <p className="px-3 py-8 text-center text-[14px] text-muted">{q.trim() ? `Nothing matches “${q.trim()}”.` : 'Type to search.'}</p>}
        </div>
        <div className="flex flex-wrap gap-4 border-t border-line px-4 py-2 text-[11.5px] text-muted" aria-hidden>
          <span>
            <kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> move
          </span>
          <span>
            <kbd className="kbd">↵</kbd> open
          </span>
          <span>
            <kbd className="kbd">Tab</kbd> scope
          </span>
          <span>
            <kbd className="kbd">Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}

const KIND_HINT: Record<SearchItem['kind'], string> = { page: 'Page', section: 'Section', setting: 'Setting', provider: 'Provider', key: 'Key', model: 'Model', action: 'Action' };

