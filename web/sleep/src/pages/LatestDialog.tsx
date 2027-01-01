import { useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { formatDate, nearestTime } from '../analysis';
import { deleteResettle, deleteSleep, updateResettle, updateSleep } from '../store';
import { TimeWheels } from './TimeWheels';

/** The last thing that was logged, as the Today tab shows it. */
export type Latest = { label: string; at: number } & ({ kind: 'woke' | 'asleep'; sleepId: number } | { kind: 'resettled'; resettleId: number });

/** Corrects the time of the last thing logged, or removes it. Everything else is changed in the log (History tab). */
export function LatestDialog({ latest, onClose }: { latest: Latest; onClose: () => void }) {
  const was = new Date(latest.at);
  const [time, setTime] = useState({ hour: was.getHours(), minute: was.getMinutes() });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unchanged = time.hour === was.getHours() && time.minute === was.getMinutes();
  const at = unchanged ? latest.at : nearestTime(latest.at, time.hour, time.minute);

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
    if (unchanged) return onClose();
    void run(() =>
      latest.kind === 'resettled' ? updateResettle(latest.resettleId, at) : updateSleep(latest.sleepId, latest.kind === 'woke' ? { endAt: at } : { startAt: at }),
    );
  }

  // Without the wake-up they are still asleep; without falling asleep there is no sleep.
  const remove = () =>
    run(() =>
      latest.kind === 'resettled' ? deleteResettle(latest.resettleId) : latest.kind === 'woke' ? updateSleep(latest.sleepId, { endAt: null }) : deleteSleep(latest.sleepId),
    );

  return (
    <Dialog title={latest.label} onClose={onClose}>
      <div className="dialog-form">
        <TimeWheels hour={time.hour} minute={time.minute} onChange={setTime} />
        {new Date(at).toDateString() !== new Date().toDateString() && <p className="wheels-date">{formatDate(at)}</p>}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button className="ghost danger-text" disabled={busy} onClick={remove}>
            Remove
          </button>
          <span className="spacer" />
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy} onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}
