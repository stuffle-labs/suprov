/** Original geometric mark: two stacked chevrons (capacity rising) over a signal dot. */
export function Mark({ size = 28, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="9" fill="var(--ink)" />
      <path d="M9 20.5 16 14l7 6.5" fill="none" stroke="var(--signal)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.5 13 16 8.8l4.5 4.2" fill="none" stroke="var(--paper)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" opacity=".55" />
      <circle cx="16" cy="24.5" r="1.8" fill="var(--signal)" />
    </svg>
  );
}

export function Wordmark({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <Mark size={size} />
      <span className="text-[17px] font-[650] tracking-[-0.03em] text-ink">suprov</span>
    </span>
  );
}
