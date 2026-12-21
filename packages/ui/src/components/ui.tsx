import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import type { Confidence, TriState } from '../lib/types';
import { CONFIDENCE_HELP } from '../lib/headroom';
import { useCopy } from '../lib/hooks';
import { IconCheck, IconCopy, IconX } from './Icons';

export function Eyebrow({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`eyebrow ${className}`}>{children}</div>;
}

export function PageHeader({ eyebrow, title, children, actions }: { eyebrow: string; title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="rise mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="max-w-2xl">
        <Eyebrow>{eyebrow}</Eyebrow>
        <h1 className="mt-3 text-[30px] leading-[1.1] sm:text-[36px]">{title}</h1>
        {children && <p className="mt-3 text-[15px] leading-relaxed text-ink-2">{children}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function ConfidenceChip({ c }: { c: Confidence }) {
  const cls = c === 'reported' ? 'chip-ok' : c === 'stale' ? 'chip-warn' : 'chip-signal';
  return (
    <span className={`chip chip-dot ${cls}`} title={CONFIDENCE_HELP[c]}>
      {c}
    </span>
  );
}

function tri(v: TriState, yes: string, no: string, unknown: string, goodWhen: boolean) {
  if (v === 'unknown') return { text: unknown, cls: '' };
  return { text: v ? yes : no, cls: v === goodWhen ? 'chip-ok' : 'chip-warn' };
}

export function PolicyBadges({ policy }: { policy: { trainsOnFreeData: TriState; cardRequired: TriState; commercialUseAllowedOnFree: TriState } }) {
  const items = [
    tri(policy.trainsOnFreeData, 'Trains on free data', 'No training', 'Training: unknown', false),
    tri(policy.cardRequired, 'Card required', 'No card', 'Card: unknown', false),
    tri(policy.commercialUseAllowedOnFree, 'Commercial OK', 'Non-commercial', 'Commercial: unknown', true),
  ];
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Data policy">
      {items.map((i) => (
        <li key={i.text} className={`chip ${i.cls}`}>
          {i.text}
        </li>
      ))}
    </ul>
  );
}

export function CopyButton({ text, label = 'Copy', className = '' }: { text: string; label?: string; className?: string }) {
  const { copied, copy } = useCopy();
  const done = copied === text;
  return (
    <button type="button" className={`btn btn-sm ${className}`} onClick={() => void copy(text)} aria-label={done ? 'Copied' : label}>
      {done ? <IconCheck size={15} /> : <IconCopy size={15} />}
      <span>{done ? 'Copied' : label}</span>
    </button>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border border-line-strong transition-colors"
      style={{ background: checked ? 'var(--signal)' : 'var(--paper-2)', transitionDuration: 'var(--dur-1)' }}
    >
      <span
        className="inline-block h-[18px] w-[18px] rounded-full shadow"
        style={{ background: checked ? 'var(--signal-ink)' : 'var(--surface)', transform: `translateX(${checked ? 19 : 2}px)`, transition: 'transform var(--dur-2) var(--ease)' }}
      />
    </button>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="card-flat flex flex-col items-center px-6 py-12 text-center">
      <h3 className="text-[17px]">{title}</h3>
      {children && <p className="mt-2 max-w-md text-[14px] text-muted">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="card p-5">
      <div className="text-[12px] font-semibold uppercase tracking-[0.1em] text-muted">{label}</div>
      <div className="num mt-2 text-[28px] font-[650] tracking-[-0.03em] text-ink">{value}</div>
      {hint && <div className="mt-1 text-[13px] text-muted">{hint}</div>}
    </div>
  );
}

// ─── toasts ───
type ToastT = { id: number; kind: 'ok' | 'bad' | 'info'; text: string };
const ToastCtx = createContext<(kind: ToastT['kind'], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastT[]>([]);
  const push = useCallback((kind: ToastT['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x.slice(-3), { id, kind, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), 4200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className="card rise pointer-events-auto flex max-w-md items-center gap-3 px-4 py-3 text-[14px]">
            <span className={`h-2 w-2 shrink-0 rounded-full ${t.kind === 'ok' ? 'bg-ok' : t.kind === 'bad' ? 'bg-bad' : 'bg-signal'}`} />
            <span className="text-ink">{t.text}</span>
            <button className="btn-ghost -mr-1 ml-auto rounded-full p-1 text-muted" aria-label="Dismiss" onClick={() => setItems((x) => x.filter((i) => i.id !== t.id))}>
              <IconX size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
