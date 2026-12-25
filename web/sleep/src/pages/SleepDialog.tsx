import { useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { fromLocalInput, toLocalInput } from '../analysis';
import type { Sleep } from '../api';
import { addSleep, deleteSleep, updateSleep } from '../store';

/** Add a past sleep, or edit / delete an existing one. */
export function SleepDialog({ childId, sleep, onClose }: { childId: number; sleep?: Sleep; onClose: () => void }) {
  const now = Date.now();
  const [start, setStart] = useState(toLocalInput(sleep?.startAt ?? now - 60 * 60_000));
  const [end, setEnd] = useState(sleep ? (sleep.endAt ? toLocalInput(sleep.endAt) : '') : toLocalInput(now));
  const [note, setNote] = useState(sleep?.note ?? '');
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
    // The inputs have whole minutes: keep the exact time of what wasn't changed.
    const time = (input: string, was?: number | null) => (was && input === toLocalInput(was) ? was : fromLocalInput(input));
    const startAt = time(start, sleep?.startAt);
    const endAt = end ? time(end, sleep?.endAt) : null;
    if (Number.isNaN(startAt) || (endAt !== null && Number.isNaN(endAt))) return setError('Enter valid times');
    const body = { startAt, endAt, note: note.trim() };
    void run(() => (sleep ? updateSleep(sleep.id, body) : addSleep(childId, body)));
  }

  return (
    <Dialog title={sleep ? 'Edit sleep' : 'Add a sleep'} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          Fell asleep
          <input className="text-input" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} required />
        </label>
        <label>
          Woke up {sleep && <span>(leave empty if still asleep)</span>}
          <input className="text-input" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required={!sleep} />
        </label>
        <label>
          Note (optional)
          <input className="text-input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="e.g. in the car" />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {sleep && (
            <button
              type="button"
              className="ghost danger-text"
              disabled={busy}
              onClick={() => confirm('Delete this sleep?') && run(() => deleteSleep(sleep.id))}
            >
              Delete
            </button>
          )}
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
