import { useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { removeEvent, removeItem, saveEvent, saveItem, useStore } from './store';

interface Props {
  item: { id: number; name: string } | null;
  memberId: number | null;
  /** Something in the calendar, on this day; without it, a daily item. */
  date?: string;
  onClose: () => void;
}

/** Adds or changes a daily item or something in the calendar: who, and what (amount or time and all, in one box). */
export function ItemDialog({ item, memberId, date, onClose }: Props) {
  const event = date !== undefined;
  const [day, setDay] = useState(date ?? '');
  const members = useStore((s) => s.members);
  const [who, setWho] = useState(memberId ? String(memberId) : '');
  const [name, setName] = useState(item?.name ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    try {
      await f();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      setBusy(false);
    }
  }

  return (
    <Dialog title={item ? `Edit ${item.name}` : event ? 'Add to the calendar' : 'Add a daily item'} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => 
            event
              ? saveEvent(item?.id ?? null, { memberId: Number(who), name: name.trim(), date: day })
              : saveItem(item?.id ?? null, Number(who), name.trim()),
          );
        }}
      >
        <label>
          What
          <input
            autoFocus={!item}
            className="text-input"
            value={name}
            maxLength={80}
            placeholder={event ? 'Dentist 14:30' : 'Vitamin D 1000 IU'}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          {event ? 'Who' : 'Who, every day'}
          <select className="text-input" value={who} onChange={(e) => setWho(e.target.value)}>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        {event && (
          <label>
            Day
            <input type="date" className="text-input" value={day} onChange={(e) => setDay(e.target.value)} />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {item && (
            <button
              type="button"
              className="ghost danger-text"
              disabled={busy}
              onClick={() =>
                event
                  ? confirm(`Delete ${item.name}?`) && void run(() => removeEvent(item.id))
                  : confirm(`Take ${item.name} off the daily list? What was checked off so far is kept.`) && void run(() => removeItem(item.id))
              }
            >
              {event ? 'Delete' : 'Remove'}
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !name.trim() || !who || (event && !day)}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
