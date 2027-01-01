import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { nativePlugin } from '../../../shared/native';
import { api } from '../api';
import { formatDate, formatTime } from '../analysis';

/**
 * The cameras detect crying themselves but only tell their own app, as a notification. The Sleep Android app can
 * read those notifications (with the person's permission) and pass the crying ones on to the server, with this
 * person's cry token (see mobile/…/CryListenerService.java).
 */
const listener = nativePlugin('CryListener');

interface Status {
  available: boolean;
  /** Has an address and token. */
  on: boolean;
  /** Android's notification access granted. */
  access: boolean;
  recent: { at: number; title: string; text: string; status: string }[];
}

const when = (t: number) => `${formatDate(t)}, ${formatTime(t)}`;

/** Where the phone sends cries: this site. The phone stores the full address when alerts are turned on. */
const criesUrl = () => new URL('/api/sleep/cries', location.origin).href;
/** The address this phone was last given, kept per site in localStorage (so a new domain starts empty). */
const SENT_TO_KEY = 'cryAlertsUrl';

/**
 * Run when the Sleep app opens. If crying alerts are on but were set up from another address (the site moved to a
 * new domain), the phone would keep sending to the old one and fail with "no connection". The token can't be read
 * back, so make a new one and give the phone the current address. Once per site.
 */
export async function keepCryAlertsAddress() {
  if (!listener || localStorage.getItem(SENT_TO_KEY) === criesUrl()) return;
  try {
    const status = (await listener.status()) as Status;
    if (status.available && status.on) {
      const { secret } = await api.newCryToken();
      await listener.enable({ url: criesUrl(), token: secret });
    }
    if (status.available) localStorage.setItem(SENT_TO_KEY, criesUrl());
  } catch {
    // Try again next time the app opens.
  }
}

export function CryAlertsDialog({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [lastUsedAt, setLastUsedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!listener) return;
    try {
      setStatus((await listener.status()) as Status);
      setLastUsedAt((await api.cryToken()).token?.lastUsedAt ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load');
    }
  }, []);

  // Coming back from Android's settings: look again. The list of notifications seen also updates while open.
  useEffect(() => {
    void load();
    const onVisible = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(load, 5000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [load]);

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await f();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  const turnOn = () =>
    run(async () => {
      const { secret } = await api.newCryToken();
      await listener!.enable({ url: criesUrl(), token: secret });
      localStorage.setItem(SENT_TO_KEY, criesUrl());
      if (!status?.access) await listener!.openAccessSettings();
    });
  const turnOff = () =>
    run(async () => {
      await listener!.disable();
      await api.deleteCryToken();
    });

  if (!listener || (status && !status.available)) {
    return (
      <Dialog title="Crying alerts" onClose={onClose}>
        <div className="dialog-form cry-alerts">
          <p className="small">
            The Sleep app on an Android phone can pass the cameras’ crying notifications on, so they show in the log and as a
            sound sign over the camera picture. Open this in the Sleep app (install the latest one from the home page).
          </p>
          <div className="dialog-actions">
            <span className="spacer" />
            <button type="button" className="primary" onClick={onClose}>
              OK
            </button>
          </div>
        </div>
      </Dialog>
    );
  }

  const working = status?.on && status.access;
  return (
    <Dialog title="Crying alerts" onClose={onClose}>
      <div className="dialog-form cry-alerts">
        <p className="small">
          When a camera hears crying, the Tapo app notifies this phone. The Sleep app can pass that on, so the crying shows
          in the log and flashes a sound sign over the camera picture while anyone watches. Only Tapo’s crying notifications
          leave the phone.
        </p>

        {!status ? (
          <p className="muted small">Loading…</p>
        ) : working ? (
          <p className="cry-state on">
            On for this phone.{' '}
            <span className="muted small">{lastUsedAt ? `Last cry passed on ${when(lastUsedAt)}.` : 'No cry passed on yet.'}</span>
          </p>
        ) : status.on ? (
          <>
            <p className="cry-state off">One more step: allow notification access.</p>
            <p className="small">
              In the list, switch on <strong>Sleep</strong>. If Android says it’s a restricted setting (or the switch is
              greyed out): open App info, tap ⋮ at the top right, <em>Allow restricted settings</em>, then try again.
            </p>
            <div className="cry-buttons">
              <button type="button" className="primary" disabled={busy} onClick={() => run(() => listener.openAccessSettings())}>
                Notification access
              </button>
              <button type="button" className="ghost" disabled={busy} onClick={() => run(() => listener.openAppInfo())}>
                App info
              </button>
            </div>
          </>
        ) : (
          <p className="cry-state off">Off for this phone.</p>
        )}

        {status && status.recent.length > 0 && (
          <div>
            <p className="small">
              <strong>Recent Tapo notifications on this phone</strong>
            </p>
            <ul className="cry-recent">
              {status.recent.map((n) => (
                <li key={n.at}>
                  <span className="muted">{when(n.at)}</span> {n.title}
                  {n.text && ` · ${n.text}`} <em className={n.status.startsWith('sent') ? 'ok' : ''}>({n.status})</em>
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="fineprint">
          The server finds the camera by its name in the notification, so give each camera the same name in the
          Family app (Devices) as in the Tapo app. If both parents’ phones pass on the same cry, it’s kept once. Turning it on here turns it off
          on any other phone of yours.
        </p>

        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {status?.on && (
            <button type="button" className="ghost" disabled={busy} onClick={turnOff}>
              Turn off
            </button>
          )}
          <span className="spacer" />
          <button type="button" className={status?.on ? 'primary' : 'ghost'} onClick={onClose}>
            Close
          </button>
          {status && !status.on && (
            <button type="button" className="primary" disabled={busy} onClick={turnOn}>
              Turn on
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
