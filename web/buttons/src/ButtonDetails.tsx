import { useEffect, useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { api, type Button, type Run } from './api';
import { shift, showError, useStore } from './store';
import { ago, duration } from './time';
import { useNow } from './useNow';

const STATUS: Record<Run['status'], string> = {
  running: 'Running…',
  ok: 'Done',
  failed: 'Failed',
  timeout: 'Stopped: took too long',
  lost: 'Lost: the computer went away',
};

/** A button's recent presses with what the script printed, and (for mine) edit and move. */
export function ButtonDetails({ button, onClose, onEdit }: { button: Button; onClose: () => void; onEdit: () => void }) {
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const now = useNow(5000);
  const buttons = useStore((s) => s.buttons);
  const mine = buttons.filter((b) => b.mine);
  const at = mine.findIndex((b) => b.id === button.id);

  // Reloads whenever the button's last run changes (a live update).
  const key = `${button.lastRun?.id}:${button.lastRun?.status}`;
  useEffect(() => {
    api.runs(button.id).then((r) => setRuns(r.runs), showError);
  }, [button.id, key]);

  const who = (id: number | null) => (id === me?.id ? 'you' : (people.find((p) => p.id === id)?.displayName ?? 'someone'));

  return (
    <Dialog title={`${button.icon ? `${button.icon} ` : ''}${button.label}`} onClose={onClose}>
      <p className="muted small">
        Runs <code>{button.script}</code> on {button.mine ? '' : `${button.ownerName}’s `}
        {button.machineName} ({button.online ? 'online' : 'offline'}){button.shared ? ' · shared' : ''}
        {!button.scriptFound && <> · <span className="danger-text">the script is no longer in its folder</span></>}
      </p>
      {runs === null ? (
        <p className="muted">Loading…</p>
      ) : runs.length === 0 ? (
        <p className="muted">Not pressed yet.</p>
      ) : (
        <ul className="runs">
          {runs.map((r) => (
            <li key={r.id} className={r.status}>
              <div className="run-head">
                <strong>{STATUS[r.status]}</strong>
                {r.exitCode !== null && r.status !== 'ok' && <span> (exit {r.exitCode})</span>}
                <span className="muted small">
                  {' '}
                  · {ago(r.startedAt, now)} by {who(r.pressedBy)}
                  {r.finishedAt && ` · ${duration(r.startedAt, r.finishedAt)}`}
                </span>
              </div>
              {r.output ? <pre>{r.output}</pre> : null}
            </li>
          ))}
        </ul>
      )}
      <div className="dialog-actions">
        {button.mine && (
          <>
            <button className="ghost" disabled={at <= 0} onClick={() => void shift(button, -1)} aria-label="Move earlier" title="Move earlier">
              ←
            </button>
            <button className="ghost" disabled={at >= mine.length - 1} onClick={() => void shift(button, 1)} aria-label="Move later" title="Move later">
              →
            </button>
          </>
        )}
        <span className="spacer" />
        {button.mine && (
          <button className="ghost" onClick={onEdit}>
            Edit
          </button>
        )}
        <button className="primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
