import { useId, useState } from 'react';
import { compact } from '../lib/format';

export interface Point {
  t: number;
  v: number;
}

/** Fills empty buckets so a sparse series still draws a continuous time axis. */
export function fillBuckets<T extends { t: number }>(rows: T[], since: number, until: number, bucketMs: number, empty: (t: number) => T): T[] {
  if (bucketMs <= 0) return rows;
  const start = Math.floor(since / bucketMs) * bucketMs;
  const by = new Map(rows.map((r) => [r.t, r]));
  const out: T[] = [];
  for (let t = start; t <= until; t += bucketMs) out.push(by.get(t) ?? empty(t));
  return out.length > 400 ? rows : out;
}

/** Simple responsive area chart (pure SVG, no chart library). */
export function AreaChart({ points, label, format = compact, height = 180, tickFormat }: { points: Point[]; label: string; format?: (n: number) => string; height?: number; tickFormat: (t: number) => string }) {
  const gid = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number>();
  const W = 640;
  const H = height;
  const pad = { l: 8, r: 8, t: 14, b: 22 };
  const max = Math.max(1, ...points.map((p) => p.v));
  const n = points.length;
  const x = (i: number) => pad.l + (n <= 1 ? (W - pad.l - pad.r) / 2 : (i / (n - 1)) * (W - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - v / max) * (H - pad.t - pad.b);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const area = n ? `${line} L${x(n - 1).toFixed(1)},${H - pad.b} L${x(0).toFixed(1)},${H - pad.b} Z` : '';
  const ticks = n > 1 ? [0, Math.floor((n - 1) / 2), n - 1] : n ? [0] : [];
  const h = hover !== undefined ? points[hover] : undefined;

  return (
    <figure className="relative" aria-label={label}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full touch-none"
        role="img"
        aria-label={`${label}: ${points.length} buckets, peak ${format(max)}`}
        onPointerMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = ((e.clientX - r.left) / r.width) * W;
          const i = Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (n - 1));
          setHover(Math.max(0, Math.min(n - 1, i)));
        }}
        onPointerLeave={() => setHover(undefined)}
      >
        <defs>
          <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--signal)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--signal)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75, 1].map((f) => (
          <line key={f} x1={pad.l} x2={W - pad.r} y1={y(max * f)} y2={y(max * f)} stroke="var(--line)" strokeDasharray="3 5" />
        ))}
        <line x1={pad.l} x2={W - pad.r} y1={H - pad.b} y2={H - pad.b} stroke="var(--line-strong)" />
        {n > 0 && <path d={area} fill={`url(#${gid})`} />}
        {n > 0 && <path d={line} fill="none" stroke="var(--signal)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
        {ticks.map((i) => (
          <text key={i} x={x(i)} y={H - 6} fontSize="11" fill="var(--muted)" textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}>
            {tickFormat(points[i].t)}
          </text>
        ))}
        <text x={W - pad.r} y={pad.t - 3} fontSize="11" fill="var(--muted)" textAnchor="end">
          {format(max)}
        </text>
        {h && hover !== undefined && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={H - pad.b} stroke="var(--line-strong)" />
            <circle cx={x(hover)} cy={y(h.v)} r="4.5" fill="var(--surface)" stroke="var(--signal)" strokeWidth="2" />
          </g>
        )}
      </svg>
      {h && (
        <figcaption className="card pointer-events-none absolute right-2 top-0 px-3 py-1.5 text-[12px]">
          <span className="text-muted">{tickFormat(h.t)}</span> · <span className="num font-semibold text-ink">{format(h.v)}</span>
        </figcaption>
      )}
    </figure>
  );
}

/** Donut of shares (per-provider). Colours are tints of the signal hue plus ink — on palette. */
export function Donut({ parts, size = 168 }: { parts: Array<{ label: string; value: number }>; size?: number }) {
  const total = parts.reduce((s, p) => s + p.value, 0) || 1;
  const r = size / 2 - 14;
  const C = 2 * Math.PI * r;
  let acc = 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Share of requests by provider" className="shrink-0 -rotate-90">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth="18" />
      {parts.map((p, i) => {
        const len = (p.value / total) * C;
        const el = (
          <circle
            key={p.label}
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={shade(i)}
            strokeWidth="18"
            strokeDasharray={`${Math.max(0, len - 2)} ${C}`}
            strokeDashoffset={-acc}
            style={{ transition: 'stroke-dasharray var(--dur-3) var(--ease)' }}
          />
        );
        acc += len;
        return el;
      })}
    </svg>
  );
}

export function shade(i: number): string {
  const mixes = [100, 70, 48, 32, 20];
  if (i < mixes.length) return `color-mix(in srgb, var(--signal) ${mixes[i]}%, var(--paper-2))`;
  return `color-mix(in srgb, var(--ink-2) ${Math.max(20, 60 - (i - mixes.length) * 10)}%, var(--paper-2))`;
}
