import { useState } from 'react';
import { feedbackItem } from '../../../shared/Feedback';
import { Menu } from '../../../shared/Menu';
import { navigate } from '../../../shared/router';
import type { Button } from '../api';
import { ButtonDetails } from '../ButtonDetails';
import { ButtonEditor } from '../ButtonEditor';
import { logout, press, useStore } from '../store';
import { ago } from '../time';
import { useNow } from '../useNow';

export function Board() {
  const buttons = useStore((s) => s.buttons);
  const machines = useStore((s) => s.machines);
  const connected = useStore((s) => s.connected);
  const [editing, setEditing] = useState<Button | 'new' | null>(null);
  const [details, setDetails] = useState<number | null>(null);
  const mine = buttons.filter((b) => b.mine);
  const shared = buttons.filter((b) => !b.mine);
  const open = buttons.find((b) => b.id === details);

  return (
    <div className="page">
      <header className="bar">
        <h1>Buttons</h1>
        {!connected && <span className="status">connecting…</span>}
        {machines.length > 0 && (
          <button className="icon" aria-label="New button" title="New button" onClick={() => setEditing('new')}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        )}
        <Menu
          items={[
            { label: 'Computers', onClick: () => navigate('/b/computers') },
            feedbackItem,
            { label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() },
          ]}
        />
      </header>

      {machines.length === 0 && mine.length === 0 && (
        <div className="empty">
          <p>Buttons run scripts on your own computer.</p>
          <p className="muted">First add your computer and start the small helper on it.</p>
          <button className="primary" onClick={() => navigate('/b/computers')}>
            Add a computer
          </button>
        </div>
      )}
      {machines.length > 0 && mine.length === 0 && (
        <div className="empty">
          <p className="muted">No buttons yet.</p>
          <button className="primary" onClick={() => setEditing('new')}>
            Make a button
          </button>
        </div>
      )}

      {mine.length > 0 && (
        <>
          {shared.length > 0 && <h3 className="section">Yours</h3>}
          <Grid buttons={mine} onDetails={setDetails} />
        </>
      )}
      {shared.length > 0 && (
        <>
          <h3 className="section">Shared with you</h3>
          <Grid buttons={shared} onDetails={setDetails} />
        </>
      )}

      {editing && <ButtonEditor button={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {open && (
        <ButtonDetails
          button={open}
          onClose={() => setDetails(null)}
          onEdit={() => {
            setDetails(null);
            setEditing(open);
          }}
        />
      )}
    </div>
  );
}

function Grid({ buttons, onDetails }: { buttons: Button[]; onDetails: (id: number) => void }) {
  const now = useNow();
  return (
    <ul className="grid">
      {buttons.map((b) => {
        const run = b.lastRun;
        const running = run?.status === 'running';
        const usable = b.online && b.scriptFound && !running;
        const state = running
          ? 'running…'
          : !b.online
            ? `${b.machineName} is offline`
            : !b.scriptFound
              ? `${b.script} is missing`
              : run
                ? `${run.status === 'ok' ? '✓' : '✗'} ${ago(run.finishedAt ?? run.startedAt, now)}`
                : b.mine ? b.machineName : `${b.ownerName}’s ${b.machineName}`;
        return (
          <li key={b.id} className={`tile ${usable ? '' : 'off'} ${running ? 'running' : ''} ${run && !running ? run.status : ''}`}>
            <button
              className="tile-press"
              style={b.color ? ({ '--tile': b.color } as React.CSSProperties) : undefined}
              disabled={!usable}
              onClick={() => (!b.confirm || confirm(`Run “${b.label}”?`)) && void press(b)}
            >
              {b.icon && <span className="tile-icon">{b.icon}</span>}
              <span className="tile-label">{b.label}</span>
              {b.mine && b.shared && <span className="tile-badge">shared</span>}
            </button>
            <button className="tile-state" onClick={() => onDetails(b.id)} title="Details">
              {running && <span className="spinner" />}
              <span>{state}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
