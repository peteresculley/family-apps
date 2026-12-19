import { useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import type { DailyItem } from './api';
import { removeItem, saveItem, useStore } from './store';

/** Adds or changes a daily item: who, and what (amount and all, in one box). */
export function ItemDialog({ item, memberId, onClose }: { item: DailyItem | null; memberId: number | null; onClose: () => void }) {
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
    <Dialog title={item ? `Edit ${item.name}` : 'Add a daily item'} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => saveItem(item?.id ?? null, Number(who), name.trim()));
        }}
      >
        <label>
          What
          <input
            autoFocus={!item}
            className="text-input"
            value={name}
            maxLength={80}
            placeholder="Vitamin D 1000 IU"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Who, every day
          <select className="text-input" value={who} onChange={(e) => setWho(e.target.value)}>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {item && (
            <button
              type="button"
              className="ghost danger-text"
              disabled={busy}
              onClick={() => confirm(`Take ${item.name} off the daily list? What was checked off so far is kept.`) && void run(() => removeItem(item.id))}
            >
              Remove
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !name.trim() || !who}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
