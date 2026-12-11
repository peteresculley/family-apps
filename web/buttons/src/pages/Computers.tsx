import { useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { Menu } from '../../../shared/Menu';
import { back } from '../../../shared/router';
import { api } from '../api';
import { ButtonEditor } from '../ButtonEditor';
import { findHelper, helperRemembered, sendToken, type HelperStatus } from '../helper';
import { refresh, showError, store, useStore } from '../store';
import { ago } from '../time';
import { useNow } from '../useNow';

/** This person's computers: their tokens, whether the helper is connected, and the scripts it reported. */
export function Computers() {
  const machines = useStore((s) => s.machines);
  const buttons = useStore((s) => s.buttons);
  const [setup, setSetup] = useState<HelperStatus | 'looking' | 'none' | null>(null);
  /** The helper on this computer, when this browser found it before. */
  const [here, setHere] = useState<HelperStatus | null>(null);
  const [preset, setPreset] = useState<{ machineId: number; script: string } | null>(null);
  const now = useNow();

  useEffect(() => {
    if (helperRemembered()) void findHelper().then(setHere);
  }, [machines]);

  async function lookForHelper() {
    setSetup('looking');
    const found = await findHelper();
    setHere(found);
    setSetup(found ?? 'none');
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
                <strong>
                  {m.name}
                  {here?.machine?.id === m.id && <span className="this-computer">this computer</span>}
                </strong>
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
                    label: 'Revoke token',
                    onClick: () =>
                      confirm(
                        `Disconnect ${m.name}? Its token stops working. To connect it again, open this page on it and tap “Set up this computer”.`,
                      ) && act(() => api.newToken(m.id))(),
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
                {m.lastSeenAt ? 'No scripts in its family-app-buttons folder yet.' : 'Its helper has not connected yet.'}
              </p>
            )}
          </section>
        ))}

        <button
          className={`${here?.state === 'connected' ? 'ghost' : 'primary'} set-up`}
          onClick={() => void lookForHelper()}
          disabled={setup === 'looking'}
        >
          {setup === 'looking' ? 'Looking for the helper…' : here?.state === 'connected' ? 'Set up this computer again' : 'Set up this computer'}
        </button>
        <Setup />
      </div>

      {setup === 'none' && <NoHelper onRetry={() => void lookForHelper()} onClose={() => setSetup(null)} />}
      {setup && typeof setup === 'object' && (
        <SetupDialog
          helper={setup}
          onClose={() => setSetup(null)}
          onDone={(s) => {
            setHere(s);
            setSetup(null);
          }}
        />
      )}
      {preset && <ButtonEditor button={null} preset={preset} onClose={() => setPreset(null)} />}
    </div>
  );
}

function Setup() {
  return (
    <section className="setup">
      <h3>Adding a computer</h3>
      <ol>
        <li>
          On the computer, in its copy of the family-apps code (Node 22), run <code>npm run buttons -- --install</code> once. It asks for this
          site’s address, then runs in the background and starts at login.
        </li>
        <li>
          Open this page on that computer and tap <strong>Set up this computer</strong>. The page gives the helper its token directly.
        </li>
        <li>
          Put scripts in the <code>family-app-buttons</code> folder in your home folder (<code>~/family-app-buttons</code>). They appear here by themselves:{' '}
          <code>.sh</code>, <code>.py</code>, <code>.js</code>, <code>.ps1</code>, <code>.bat</code>, or any executable file.
        </li>
      </ol>
      <p className="muted small">
        A button only sends a script’s name. The computer runs a script only if it is in that folder, without arguments, and stops it after 5
        minutes. Nothing else can be run from here.
      </p>
    </section>
  );
}

function NoHelper({ onRetry, onClose }: { onRetry: () => void; onClose: () => void }) {
  return (
    <Dialog title="No helper on this computer" onClose={onClose}>
      <p className="small">
        Install it first: in the family-apps folder on this computer, run <code>npm run buttons -- --install</code>, then try again.
      </p>
      <p className="muted small">
        If it is running already, check that its <code>SITE</code> (in <code>laptop-buttons/.env</code>) is <code>{location.origin}</code>, and
        allow this site to reach devices on this computer if the browser asked.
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

/** Connects the helper found on this computer: as a new computer, or in place of one of mine (a new token). */
function SetupDialog({ helper, onClose, onDone }: { helper: HelperStatus; onClose: () => void; onDone: (s: HelperStatus) => void }) {
  const machines = useStore((s) => s.machines);
  const current = machines.find((m) => m.id === helper.machine?.id);
  const [choice, setChoice] = useState<number | 'new'>(current?.id ?? 'new');
  const [name, setName] = useState(helper.hostname.slice(0, 60));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function connect() {
    setBusy(true);
    setProblem(null);
    try {
      const { token } = choice === 'new' ? await api.addMachine(name.trim()) : await api.newToken(choice);
      const s = await sendToken(token);
      await refresh();
      if (s.state !== 'connected') {
        setProblem(s.state === 'rejected' ? 'The site refused the token. Try again.' : 'The helper has the token but could not reach the site yet.');
        return;
      }
      store.set({ error: `Connected as ${s.machine?.name}` });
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
    connected: `connected as ${helper.machine?.name}`,
    rejected: 'its token is no longer valid',
  }[helper.state];

  return (
    <Dialog title="Set up this computer" onClose={onClose}>
      <p className="small">
        Found the helper on <strong>{helper.hostname}</strong> ({state}, {helper.scripts} script{helper.scripts === 1 ? '' : 's'}).
      </p>
      {helper.state === 'connected' && current ? (
        <p className="small">It is already connected. Reconnecting gives it a new token and stops the old one.</p>
      ) : null}
      <label className="check-row">
        <input type="radio" name="as" checked={choice === 'new'} onChange={() => setChoice('new')} />
        A new computer
      </label>
      {choice === 'new' && (
        <input className="text-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} aria-label="Computer name" />
      )}
      {machines.map((m) => (
        <label key={m.id} className="check-row">
          <input type="radio" name="as" checked={choice === m.id} onChange={() => setChoice(m.id)} />
          {m.name}
          {m.id === current?.id ? ' (this one)' : ''}
        </label>
      ))}
      {choice !== 'new' && choice !== current?.id && (
        <p className="muted small">Its buttons move to this computer, and its old helper is disconnected.</p>
      )}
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
