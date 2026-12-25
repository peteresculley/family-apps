import { useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { fromLocalInput, toLocalInput } from '../analysis';
import type { Resettle } from '../api';
import { deleteResettle, updateResettle } from '../store';

/** Change the time of a resettling, or delete it. */
export function ResettleDialog({ resettle, onClose }: { resettle: Resettle; onClose: () => void }) {
  const was = toLocalInput(resettle.at);
  const [at, setAt] = useState(was);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await f();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
      setBusy(false);
    }
  }

  function save() {
    if (at === was) return onClose();
    const t = fromLocalInput(at);
    if (Number.isNaN(t)) return setError('Enter a valid time');
    void run(() => updateResettle(resettle.id, t));
  }

  return (
    <Dialog title="Edit resettling" onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          Time
          <input className="text-input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} required />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button
            type="button"
            className="ghost danger-text"
            disabled={busy}
            onClick={() => confirm('Delete this resettling?') && run(() => deleteResettle(resettle.id))}
          >
            Delete
          </button>
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
