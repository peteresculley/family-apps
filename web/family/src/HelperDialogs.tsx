import { useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { api } from './api';
import { sendTapo, sendToken, type HelperStatus } from './helper';
import { loadDevices, store, useStore } from './store';

export function NoHelper({ onRetry, onClose }: { onRetry: () => void; onClose: () => void }) {
  return (
    <Dialog title="No helper on this computer" onClose={onClose}>
      <p className="small">
        Install it first: in the family-apps folder on this computer, run <code>npm run iot -- --install</code>, then try again.
      </p>
      <p className="muted small">
        If it is running already, check that its <code>SITE</code> (in <code>laptop-iot/.env</code>) is <code>{location.origin}</code>, and allow
        this site to reach devices on this computer if the browser asked.
      </p>
      <div className="dialog-actions">
        <span className="spacer" />
        <button className="ghost" onClick={onClose}>
          Close
        </button>
        <button className="primary" onClick={onRetry}>
          Try again
        </button>
      </div>
    </Dialog>
  );
}

/** Connects the helper found on this computer: as a new computer, or in place of a known one (a new token). */
export function ConnectDialog({ helper, onClose, onDone }: { helper: HelperStatus; onClose: () => void; onDone: (s: HelperStatus) => void }) {
  const hubs = useStore((s) => s.hubs);
  const current = hubs.find((h) => h.id === helper.hub?.id);
  const [choice, setChoice] = useState<number | 'new'>(current?.id ?? 'new');
  const [name, setName] = useState(helper.hostname.slice(0, 60));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function connect() {
    setBusy(true);
    setProblem(null);
    try {
      const { token } = choice === 'new' ? await api.addHub(name.trim()) : await api.newHubToken(choice);
      const s = await sendToken(token);
      await loadDevices();
      if (s.state !== 'connected') {
        setProblem(s.state === 'rejected' ? 'The site refused the token. Try again.' : 'The helper has the token but could not reach the site yet.');
        return;
      }
      store.set({ error: `Connected as ${s.hub?.name}` });
      onDone(s);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const state = {
    waiting: 'not set up yet',
    connecting: 'not connected',
    connected: `connected as ${helper.hub?.name}`,
    rejected: 'its token is no longer valid',
  }[helper.state];

  return (
    <Dialog title="Connect this computer" onClose={onClose}>
      <p className="small">
        Found the home helper on <strong>{helper.hostname}</strong> ({state}).
      </p>
      {helper.state === 'connected' && current && <p className="small">It is connected. Connecting again gives it a new token and stops the old one.</p>}
      <label className="check-row">
        <input type="radio" name="as" checked={choice === 'new'} onChange={() => setChoice('new')} />A new computer
      </label>
      {choice === 'new' && <input className="text-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} aria-label="Computer name" />}
      {hubs.map((h) => (
        <label key={h.id} className="check-row">
          <input type="radio" name="as" checked={choice === h.id} onChange={() => setChoice(h.id)} />
          {h.name}
          {h.id === current?.id ? ' (this one)' : ''}
        </label>
      ))}
      {choice !== 'new' && choice !== current?.id && <p className="muted small">That computer’s helper is disconnected; this one takes its place.</p>}
      {problem && <p className="error small">{problem}</p>}
      <div className="dialog-actions">
        <span className="spacer" />
        <button className="ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="primary" disabled={busy || (choice === 'new' && !name.trim())} onClick={() => void connect()}>
          {busy ? 'Connecting…' : 'Connect'}
        </button>
      </div>
    </Dialog>
  );
}

/** The Tapo account and the bulbs' addresses, given to the helper on this computer only (never to the site). */
export function TapoDialog({ helper, onClose, onDone }: { helper: HelperStatus; onClose: () => void; onDone: (s: HelperStatus) => void }) {
  const [email, setEmail] = useState(helper.tapoEmail);
  const [password, setPassword] = useState('');
  const [hosts, setHosts] = useState(helper.lights.map((l) => l.host).join('\n'));
  const [result, setResult] = useState<HelperStatus['lights'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = hosts.split(/[\s,]+/).filter(Boolean);

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      const s = await sendTapo(email.trim(), password, list);
      setResult(s.lights);
      onDone(s);
      await loadDevices();
      if (s.lights.every((l) => l.answering)) onClose();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Tapo bulbs on this computer" onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <p className="muted small">These stay on {helper.hostname}; the site never sees the password.</p>
        <label>
          Tapo account email
          <input className="text-input" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Tapo password
          <input
            className="text-input"
            type="password"
            autoComplete="new-password"
            placeholder={helper.hasPassword ? 'unchanged' : ''}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label>
          Bulb addresses, one per line
          <textarea
            className="text-input"
            rows={3}
            autoCapitalize="off"
            spellCheck={false}
            placeholder="192.168.0.50"
            value={hosts}
            onChange={(e) => setHosts(e.target.value)}
          />
        </label>
        <p className="fineprint">Tapo app → the bulb → ⚙ → Device info → IP address. Best fixed in the router, so it doesn’t change.</p>
        {result && (
          <ul className="results small">
            {result.map((l) => (
              <li key={l.host} className={l.answering ? 'ok' : 'bad'}>
                <code>{l.host}</code> {l.answering ? `found: ${l.name}` : `not answering${l.error ? `: ${l.error}` : ''}`}
              </li>
            ))}
          </ul>
        )}
        {problem && <p className="error small">{problem}</p>}
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            {result ? 'Close' : 'Cancel'}
          </button>
          <button className="primary" disabled={busy || !email.trim() || (!password && !helper.hasPassword)}>
            {busy ? 'Trying the bulbs…' : 'Save'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
