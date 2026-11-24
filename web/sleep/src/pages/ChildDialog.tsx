import { useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import type { Child } from '../api';
import { createChild, updateChild } from '../store';

export function ChildDialog({ child, onClose, onDelete }: { child?: Child; onClose: () => void; onDelete?: () => void }) {
  const [name, setName] = useState(child?.name ?? '');
  const [birthDate, setBirthDate] = useState(child?.birthDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <Dialog title={child ? `Edit ${child.name}` : 'Add a child'} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            if (child) await updateChild(child.id, { name: name.trim(), birthDate: birthDate || null });
            else await createChild(name.trim(), birthDate || null);
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed');
            setBusy(false);
          }
        }}
      >
        <label>
          Name
          <input autoFocus className="text-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Birth date (optional)
          <input className="text-input" type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {onDelete && (
            <button type="button" className="ghost danger-text" onClick={onDelete}>
              Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !name.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
