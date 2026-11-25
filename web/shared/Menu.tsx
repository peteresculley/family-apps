import { useEffect, useRef, useState, type ReactNode } from 'react';

/** A button (⋮ unless `button` is given) with a dropdown. Items close the menu when clicked. */
export function Menu({
  items,
  button,
  label = 'Menu',
}: {
  items: { label: string; onClick: () => void; danger?: boolean }[];
  button?: ReactNode;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  return (
    <div className="menu" ref={ref}>
      <button className="icon" aria-label={label} title={label === 'Menu' ? undefined : label} onClick={() => setOpen((o) => !o)}>
        {button ?? (
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
          </svg>
        )}
      </button>
      {open && (
        <div className="menu-items">
          {items.map((it) => (
            <button
              key={it.label}
              className={it.danger ? 'danger-text' : undefined}
              onClick={() => {
                setOpen(false);
                it.onClick();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
