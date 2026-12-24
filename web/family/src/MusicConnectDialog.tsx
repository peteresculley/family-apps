import { useEffect, useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { api } from './api';
import { findMusicHelper, sendMusicToken, type MusicHelperStatus } from './musicHelper';
import { loadPlayers, useStore } from './store';

/** Makes the computer this page is open on a music device: finds its helper, and gives it a token. */
export function MusicConnectDialog({ onClose, onDone }: { onClose: () => void; onDone: (playerId: number) => void }) {
  const players = useStore((s) => s.players);
  const [helper, setHelper] = useState<MusicHelperStatus | null | 'looking'>('looking');
  const [choice, setChoice] = useState<number | 'new'>('new');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function look() {
    setHelper('looking');
    const h = await findMusicHelper();
    setHelper(h);
    if (!h) return;
    setName(h.hostname.slice(0, 60));
    setChoice(players.find((p) => p.id === h.player?.id)?.id ?? 'new');
  }
  useEffect(() => void look(), []);

  async function connect() {
    setBusy(true);
    setProblem(null);
    try {
      const { player, token } = choice === 'new' ? await api.addPlayer(name.trim()) : await api.newPlayerToken(choice);
      // Made already: another try is for the same one.
      setChoice(player.id);
      const s = await sendMusicToken(token);
      await loadPlayers();
      if (s.state === 'connected') return onDone(player.id);
      setProblem(s.state === 'rejected' ? 'The site refused the token. Try again.' : 'The helper has the token but could not reach the site yet.');
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (helper === 'looking' || !helper) {
    return (
      <Dialog title="Connect this computer" onClose={onClose}>
        {helper === 'looking' ? (
          <p className="small">Looking for the music helper on this computer…</p>
        ) : (
          <>
            <p className="small">
              No music helper found here. On the (Linux) computer that should play music, in the family-apps folder, run{' '}
              <code>npm run music -- --install</code> once, then open this page on that computer and try again.
            </p>
            <p className="muted small">
              If it is running already, allow this site to reach devices on this computer if the browser asked, and check that its{' '}
              <code>SITE</code> (in <code>laptop-music/.env</code>) is <code>{location.origin}</code>.
            </p>
          </>
        )}
        <div className="dialog-actions">
          <span className="spacer" />
          <button className="ghost" onClick={onClose}>
            Close
          </button>
          {!helper && (
            <button className="primary" onClick={() => void look()}>
              Try again
            </button>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title="Connect this computer" onClose={onClose}>
      <p className="small">
        Found the music helper on <strong>{helper.hostname}</strong>, with {helper.songs} songs.
        {helper.state === 'connected' && ` It is connected as ${helper.player?.name}; connecting again gives it a new token.`}
      </p>
      <label className="check-row">
        <input type="radio" name="as" checked={choice === 'new'} onChange={() => setChoice('new')} />A new device
      </label>
      {choice === 'new' && <input className="text-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} aria-label="Device name" />}
      {players.map((p) => (
        <label key={p.id} className="check-row">
          <input type="radio" name="as" checked={choice === p.id} onChange={() => setChoice(p.id)} />
          {p.name}
          {p.id === helper.player?.id ? ' (this one)' : ''}
        </label>
      ))}
      {choice !== 'new' && choice !== helper.player?.id && <p className="muted small">This computer takes that device’s place.</p>}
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
