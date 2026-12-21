import { useEffect, useRef, type ReactNode } from 'react';
import { IconX } from './Icons';

/** Accessible side sheet built on <dialog> (focus trap, Esc to close, backdrop click). */
export function Sheet({ open, onClose, title, eyebrow, children }: { open: boolean; onClose: () => void; title: string; eyebrow?: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal?.();
    if (!open && d.open) d.close?.();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
      onClick={(e) => e.target === ref.current && onClose()}
      aria-labelledby="sheet-title"
      className="m-0 ml-auto h-dvh max-h-dvh w-full max-w-[520px] bg-transparent p-0 text-ink backdrop:bg-[rgba(10,12,16,.38)] backdrop:backdrop-blur-[2px] sm:p-3"
    >
      {open && (
        <div className="card rise flex h-full flex-col overflow-hidden rounded-none sm:rounded-[var(--radius)]">
          <div className="flex items-start justify-between gap-3 border-b border-line px-6 py-5">
            <div>
              {eyebrow && <div className="eyebrow">{eyebrow}</div>}
              <h2 id="sheet-title" className="mt-2 text-[22px]">
                {title}
              </h2>
            </div>
            <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">
              <IconX />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
        </div>
      )}
    </dialog>
  );
}
