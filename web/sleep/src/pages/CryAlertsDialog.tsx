import { useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { api, type CryTokenInfo } from '../api';
import { formatDate, formatTime } from '../analysis';

const criesUrl = () => new URL('/api/sleep/cries', location.origin).href;
const when = (t: number) => `${formatDate(t)}, ${formatTime(t)}`;

/**
 * Setting up this phone to forward the camera app's "baby crying" notifications. The cameras only tell their own
 * app, so an automation app (MacroDroid) posts each such notification here with this person's cry token.
 */
export function CryAlertsDialog({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<CryTokenInfo | null | undefined>(undefined);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.cryToken().then(
      (r) => setInfo(r.token),
      (e) => setError(e instanceof Error ? e.message : 'Could not load'),
    );
  }, []);

  async function run(f: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  const create = () =>
    run(async () => {
      if (info && !confirm('Make a new token? The old one stops working, so update MacroDroid with the new one.')) return;
      const r = await api.newCryToken();
      setSecret(r.secret);
      setInfo(r.token);
    });
  const remove = () =>
    run(async () => {
      if (!confirm('Turn off crying alerts from your phone? MacroDroid’s token stops working.')) return;
      await api.deleteCryToken();
      setSecret(null);
      setInfo(null);
    });

  return (
    <Dialog title="Crying alerts" onClose={onClose}>
      <div className="dialog-form cry-alerts">
        <p className="small">
          When a camera hears crying, its app notifies your phone. MacroDroid (free, Android) can pass that notification
          on, so the crying shows in the log and flashes a sound sign over the camera picture while you watch.
        </p>

        {info === undefined && !error && <p className="muted small">Loading…</p>}
        {info === null && <p className="small">Not set up for you yet.</p>}
        {info && (
          <p className="small">
            Your token was made {when(info.createdAt)}.{' '}
            {info.lastUsedAt ? `Last cry received ${when(info.lastUsedAt)}.` : 'No cry received with it yet.'}
          </p>
        )}

        {secret && (
          <>
            <p className="small">
              <strong>In MacroDroid, add a macro:</strong>
            </p>
            <ol className="small steps">
              <li>
                Trigger: <em>Notification received</em>, app: the cameras’ app, text contains the word it uses for crying
                (e.g. <code>crying</code>).
              </li>
              <li>
                Action: <em>HTTP request</em>, method <code>POST</code>, to the address below, with the header below and
                a text body (content type <code>text/plain</code>) holding the notification’s title and text.
              </li>
            </ol>
            <Copy label="Address" value={criesUrl()} />
            <Copy label="Header" value={`Authorization: Bearer ${secret}`} />
            <Copy label="Body" value="{notification_title} {notification}" />
            <p className="fineprint">
              The token is only shown now. For the body, pick the notification title and text with MacroDroid’s magic text
              button if the names differ in your version. The
              camera is found by its name in the notification, so give each camera the same name in Camera settings as
              in the cameras’ app. If both phones send the same cry, it’s kept once.
            </p>
          </>
        )}

        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {info && (
            <button type="button" className="ghost" disabled={busy} onClick={remove}>
              Turn off
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
          {info !== undefined && (
            <button type="button" className="primary" disabled={busy} onClick={create}>
              {info ? 'New token' : 'Set up'}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function Copy({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <label>
      {label}
      <div className="copy-row">
        <input className="text-input" readOnly value={value} onFocus={(e) => e.currentTarget.select()} />
        <button
          type="button"
          className="ghost"
          onClick={() =>
            navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </label>
  );
}
