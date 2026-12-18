import { useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import type { Child, WakeLightDevice } from '../api';
import { loadWakeLights, setWakeLight, useStore } from '../store';

const DEFAULT_WAKE_MIN = 75;

/** A child's wake light: a light at home (Family app → Devices) that turns light blue once a nap has lasted long enough. */
export function WakeLightDialog({ child, onClose }: { child: Child; onClose: () => void }) {
  const light = useStore((s) => s.wakeLights.find((l) => l.childId === child.id));
  // '' = off, else a light's id.
  const [deviceId, setDeviceId] = useState(light ? String(light.deviceId) : '');
  const [afterMin, setAfterMin] = useState(String(light?.afterMin ?? DEFAULT_WAKE_MIN));
  const [devices, setDevices] = useState<WakeLightDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    loadWakeLights().then(setDevices, () => setDevices([]));
  }, []);

  const minutes = Number(afterMin);
  const minutesOk = Number.isInteger(minutes) && minutes >= 5 && minutes <= 360;
  const chosen = devices?.find((d) => String(d.id) === deviceId);

  return (
    <Dialog title={`Wake light for ${child.name}`} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const want = deviceId ? { deviceId: Number(deviceId), afterMin: minutes } : null;
            const same = want ? light?.deviceId === want.deviceId && light.afterMin === want.afterMin : !light;
            if (!same) await setWakeLight(child.id, want);
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed');
            setBusy(false);
          }
        }}
      >
        {devices && devices.length === 0 ? (
          <p className="fineprint">
            Turns a light in the room light blue when a nap has lasted long enough. Set up the light first: <a href="/f/devices">Family → Devices</a>.
          </p>
        ) : (
          <>
            <label>
              During naps, turn on
              <select className="text-input" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} disabled={!devices}>
                <option value="">Nothing (off)</option>
                {devices?.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            {deviceId && (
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
            {chosen && !chosen.watched && <p className="error small">{chosen.name}’s home helper is offline right now.</p>}
            <p className="fineprint">Light blue, only for naps, not at night, and not if the wake-up is logged first.</p>
          </>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !devices || (!!deviceId && !minutesOk)}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
