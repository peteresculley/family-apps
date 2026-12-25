import type { ReactNode } from 'react';
import { useStore } from './store';

interface Props {
  item: { name: string; done: { by: number | null; at: number } | null };
  /** Shown under the name until it's done. */
  note: string;
  /** The day it is for; when it was done on another day, that day is shown too. */
  date?: string;
  onToggle: () => void;
  onEdit: () => void;
  children?: ReactNode;
}

/** Something to check off, with who did it when, and a pencil to change it. */
export function CheckRow({ item, note, date, onToggle, onEdit, children }: Props) {
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  const doneText = ({ by, at }: { by: number | null; at: number }) => {
    const t = new Date(at);
    const sameDay = !date || t.toDateString() === new Date(`${date}T12:00`).toDateString();
    const day = sameDay ? '' : `${t.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} `;
    const who = by === me?.id ? 'you' : (people.find((p) => p.id === by)?.displayName ?? 'someone');
    return `Done ${day}${t.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} by ${who}`;
  };
  return (
    <li className={item.done ? 'done' : ''}>
      <button className="row check-row-btn" onClick={onToggle} aria-pressed={!!item.done}>
        <span className="tick" aria-hidden>
          <svg viewBox="0 0 24 24" width="18" height="18">
            <path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span className="row-text">
          <strong>{item.name}</strong>
          <small className="muted">{item.done ? doneText(item.done) : note}</small>
        </span>
        {children}
      </button>
      <button className="icon edit" aria-label={`Edit ${item.name}`} onClick={onEdit}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
        </svg>
      </button>
    </li>
  );
}
