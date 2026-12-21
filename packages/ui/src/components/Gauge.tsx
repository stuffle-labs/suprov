import { arc, clamp01, level, type Level } from '../lib/headroom';
import { compact, pct } from '../lib/format';

const COLOR: Record<Level, string> = { ok: 'var(--signal)', warn: 'var(--warn)', bad: 'var(--bad)', exhausted: 'var(--bad)' };

/** Ring gauge for overall headroom (0..1). */
export function Ring({ value, size = 76, stroke = 7, label, exhausted }: { value: number; size?: number; stroke?: number; label?: string; exhausted?: boolean }) {
  const r = (size - stroke) / 2;
  const v = clamp01(value);
  const { circumference, offset } = arc(v, r);
  const lv = level(v, exhausted);
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v * 100)} aria-label={label ?? 'Headroom'}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={COLOR[lv]}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{ transition: 'stroke-dashoffset var(--dur-3) var(--ease), stroke var(--dur-2) var(--ease)' }}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center">
        <span className="num text-[15px] font-[650] tracking-tight text-ink">{exhausted ? '0%' : pct(v)}</span>
      </div>
    </div>
  );
}

/** Horizontal meter for one dimension (requests / tokens / credits). */
export function Bar({ label, ratio, remaining, limit, unit }: { label: string; ratio?: number; remaining?: number; limit?: number; unit?: string }) {
  const v = ratio === undefined ? undefined : clamp01(ratio);
  const lv = v === undefined ? 'ok' : level(v);
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-[12px]">
        <span className="font-semibold text-ink-2">{label}</span>
        <span className="num text-muted">
          {unit === '$' ? `$${(remaining ?? 0).toFixed(2)}` : compact(remaining)}
          {limit !== undefined ? ` / ${unit === '$' ? `$${limit}` : compact(limit)}` : ' left'}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-line" role="meter" aria-label={`${label} remaining`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v === undefined ? undefined : Math.round(v * 100)}>
        <div
          className="h-full rounded-full"
          style={{
            width: `${v === undefined ? 100 : Math.max(v * 100, v > 0 ? 3 : 0)}%`,
            background: v === undefined ? 'var(--line-strong)' : COLOR[lv],
            transition: 'width var(--dur-3) var(--ease)',
          }}
        />
      </div>
    </div>
  );
}
