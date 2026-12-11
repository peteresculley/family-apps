import { useState, type FormEvent } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { Menu } from '../../../shared/Menu';
import { back } from '../../../shared/router';
import { api, type Machine } from '../api';
import { ButtonEditor } from '../ButtonEditor';
import { refresh, showError, useStore } from '../store';
import { ago } from '../time';
import { useNow } from '../useNow';

/** This person's computers: their tokens, whether the helper is connected, and the scripts it reported. */
export function Computers() {
  const machines = useStore((s) => s.machines);
  const buttons = useStore((s) => s.buttons);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<{ machine: Machine; token: string } | null>(null);
  const [preset, setPreset] = useState<{ machineId: number; script: string } | null>(null);
  const now = useNow();

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      setToken(await api.addMachine(name.trim()));
      setName('');
      await refresh();
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  }

  const act = (f: () => Promise<unknown>) => () =>
    void f()
      .then(refresh)
      .catch(showError);

  return (
    <div className="page">
      <header className="bar">
        <button className="icon" aria-label="Back" onClick={back}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <h2>Computers</h2>
      </header>
      <div className="computers">
        {machines.map((m) => (
          <section key={m.id} className="computer">
            <div className="computer-head">
              <span className={`dot ${m.online ? 'on' : ''}`} />
              <span className="computer-name">
                <strong>{m.name}</strong>
                <small className="muted">
                  {m.online ? 'connected' : m.lastSeenAt ? `offline · last seen ${ago(m.lastSeenAt, now)}` : 'the helper has not connected yet'}
                </small>
              </span>
              <Menu
                items={[
                  {
                    label: 'Rename',
                    onClick: () => {
                      const n = prompt('Name', m.name)?.trim();
                      if (n && n !== m.name) act(() => api.renameMachine(m.id, n))();
                    },
                  },
                  {
                    label: 'New token',
                    onClick: () =>
                      confirm(`Make a new token for ${m.name}? The old one stops working, and the helper there needs the new one.`) &&
                      void api.newToken(m.id).then(setToken, showError).then(refresh),
                  },
                  {
                    label: 'Remove',
                    danger: true,
                    onClick: () =>
                      confirm(`Remove ${m.name} and its ${buttons.filter((b) => b.machineId === m.id).length} button(s)? Its scripts stay on it.`) &&
                      act(() => api.removeMachine(m.id))(),
                  },
                ]}
              />
            </div>
            {m.scripts.length ? (
              <ul className="scripts">
                {m.scripts.map((s) => {
                  const used = buttons.filter((b) => b.mine && b.machineId === m.id && b.script === s);
                  return (
                    <li key={s}>
                      <code>{s}</code>
                      {used.length > 0 && <small className="muted">{used.map((b) => b.label).join(', ')}</small>}
                      <button className="ghost" onClick={() => setPreset({ machineId: m.id, script: s })}>
                        Add button
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted small">
                {m.lastSeenAt ? 'No scripts in its buttons folder yet.' : 'Start the helper on it (see below), then put scripts in its buttons folder.'}
              </p>
            )}
          </section>
        ))}

        <form className="add-computer" onSubmit={add}>
          <input className="text-input" placeholder="Computer name, e.g. Laptop" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          <button className="primary" disabled={busy || !name.trim()}>
            Add computer
          </button>
        </form>
        <Setup />
      </div>

      {token && <TokenDialog {...token} onClose={() => setToken(null)} />}
      {preset && <ButtonEditor button={null} preset={preset} onClose={() => setPreset(null)} />}
    </div>
  );
}

function Setup() {
  return (
    <section className="setup">
      <h3>How it works</h3>
      <ol>
        <li>
          On the computer, in its copy of the family-apps code, run <code>npm run buttons</code>. The first time it asks for this site’s address
          and the computer’s token.
        </li>
        <li>
          Put scripts in the <code>buttons</code> folder in your home folder (<code>~/buttons</code>). They appear here by themselves:{' '}
          <code>.sh</code>, <code>.py</code>, <code>.js</code>, <code>.ps1</code>, <code>.bat</code>, or any executable file.
        </li>
        <li>
          To have it start at login: <code>npm run buttons -- --install</code>.
        </li>
      </ol>
      <p className="muted small">
        A button only sends a script’s name. The computer runs a script only if it is in that folder, without arguments, and stops it after 5
        minutes. Nothing else can be run from here.
      </p>
    </section>
  );
}

function TokenDialog({ machine, token, onClose }: { machine: Machine; token: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog title={`Token for ${machine.name}`} onClose={onClose}>
      <p className="small">
        Paste this when <code>npm run buttons</code> asks for it on {machine.name}. It is shown only now; keep it private, since it lets a
        computer connect as yours.
      </p>
      <code className="token">{token}</code>
      <div className="dialog-actions">
        <span className="spacer" />
        <button
          className="ghost"
          onClick={() =>
            navigator.clipboard.writeText(token).then(
              () => setCopied(true),
              () => showError('Could not copy; select the text instead'),
            )
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Dialog>
  );
}
