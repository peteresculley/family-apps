import { useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import type { Child, WakeLightButton } from '../api';
import { createChild, loadWakeLights, setWakeLight, updateChild, useStore } from '../store';

const DEFAULT_WAKE_MIN = 75;

export function ChildDialog({ child, onClose, onDelete }: { child?: Child; onClose: () => void; onDelete?: () => void }) {
  const [name, setName] = useState(child?.name ?? '');
  const [birthDate, setBirthDate] = useState(child?.birthDate ?? '');
  const light = useStore((s) => s.wakeLights.find((l) => l.childId === child?.id));
  // Wake light: '' = off, else a button id.
  const [buttonId, setButtonId] = useState(light ? String(light.buttonId) : '');
  const [afterMin, setAfterMin] = useState(String(light?.afterMin ?? DEFAULT_WAKE_MIN));
  const [buttons, setButtons] = useState<WakeLightButton[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (child) loadWakeLights().then(setButtons, () => setButtons([]));
  }, [child]);

  // The current button may be someone else's private one: keep it listed so saving doesn't drop it.
  const choices = buttons && light && !buttons.some((b) => b.id === light.buttonId)
    ? [{ id: light.buttonId, label: light.buttonLabel, machineName: '' }, ...buttons]
    : (buttons ?? []);
  const minutes = Number(afterMin);
  const minutesOk = Number.isInteger(minutes) && minutes >= 5 && minutes <= 360;

  return (
    <Dialog title={child ? `Edit ${child.name}` : 'Add a child'} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            if (child) {
              await updateChild(child.id, { name: name.trim(), birthDate: birthDate || null });
              const want = buttonId ? { buttonId: Number(buttonId), afterMin: minutes } : null;
              const same = want ? light?.buttonId === want.buttonId && light.afterMin === want.afterMin : !light;
              if (!same) await setWakeLight(child.id, want);
            } else await createChild(name.trim(), birthDate || null);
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
        {child && buttons && (
          <fieldset className="camera-fields">
            <legend>Wake light</legend>
            {choices.length === 0 ? (
              <p className="fineprint">
                Presses a button from the Buttons app when a nap has lasted long enough, e.g. one that turns the light
                in the room blue. Make that button in Buttons first.
              </p>
            ) : (
              <>
                <label>
                  During naps, press
                  <select className="text-input" value={buttonId} onChange={(e) => setButtonId(e.target.value)}>
                    <option value="">Nothing (off)</option>
                    {choices.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.label}
                        {b.machineName && ` (${b.machineName})`}
                      </option>
                    ))}
                  </select>
                </label>
                {buttonId && (
                  <label>
                    After (minutes asleep)
                    <input
                      className="text-input"
                      type="number"
                      inputMode="numeric"
                      min={5}
                      max={360}
                      step={5}
                      value={afterMin}
                      onChange={(e) => setAfterMin(e.target.value)}
                    />
                  </label>
                )}
                <p className="fineprint">Only for naps, not at night, and not if the wake-up is logged first.</p>
              </>
            )}
          </fieldset>
        )}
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
          <button className="primary" disabled={busy || !name.trim() || (!!buttonId && !minutesOk)}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
