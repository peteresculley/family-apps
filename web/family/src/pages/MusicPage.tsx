import { useEffect, useMemo, useRef, useState } from 'react';
import { Menu } from '../../../shared/Menu';
import { api, type Player, type Song } from '../api';
import { MusicConnectDialog } from '../MusicConnectDialog';
import { control, loadPlayers, showError, useStore } from '../store';
import { ago } from '../time';

const CHOSEN = 'family.musicPlayer';

/** Music on any of the devices that can play it: pick the device, then a song of its own. Each plays by itself. */
export function MusicPage() {
  const players = useStore((s) => s.players);
  const [chosen, setChosen] = useState(() => Number(localStorage.getItem(CHOSEN)));
  const [connecting, setConnecting] = useState(false);
  const player = players.find((p) => p.id === chosen) ?? players.find((p) => p.playing) ?? players.find((p) => p.online) ?? players[0];

  function choose(id: number) {
    localStorage.setItem(CHOSEN, String(id));
    setChosen(id);
  }
  // Stay with the device shown first, whatever the others do.
  useEffect(() => {
    if (player && player.id !== chosen) setChosen(player.id);
  }, [player, chosen]);

  const act = (f: () => Promise<unknown>) => void f().then(loadPlayers).catch(showError);

  return (
    <main className="content music">
      {player ? (
        <>
          <div className="player-pick">
            <select className="text-input" aria-label="Device" value={player.id} onChange={(e) => choose(Number(e.target.value))}>
              {players.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.playing ? '▶ ' : ''}
                  {p.name}
                  {p.online ? '' : ' (offline)'}
                </option>
              ))}
            </select>
            <span className="spacer" />
            <Menu
              label="Device menu"
              items={[
                {
                  label: `Rename ${player.name}`,
                  onClick: () => {
                    const n = prompt('Name', player.name)?.trim();
                    if (n && n !== player.name) act(() => api.renamePlayer(player.id, n));
                  },
                },
                { label: 'Connect this computer', onClick: () => setConnecting(true) },
                {
                  label: `Remove ${player.name}`,
                  danger: true,
                  onClick: () => confirm(`Remove ${player.name}? Its songs stay on it.`) && act(() => api.removePlayer(player.id)),
                },
              ]}
            />
          </div>
          <PlayerView key={player.id} player={player} />
        </>
      ) : (
        <>
          <p className="hint">No music devices yet. A computer can play the songs in its music folder, through its own speakers, for everyone here to control.</p>
          <ol className="small">
            <li>
              On that computer (Linux), in its copy of the family-apps code, run <code>npm run music -- --install</code> once.
            </li>
            <li>Open this page on it and tap the button.</li>
          </ol>
          <button className="primary add" onClick={() => setConnecting(true)}>
            Connect this computer
          </button>
        </>
      )}
      {connecting && (
        <MusicConnectDialog
          onClose={() => setConnecting(false)}
          onDone={(id) => {
            setConnecting(false);
            choose(id);
          }}
        />
      )}
    </main>
  );
}

function PlayerView({ player: p }: { player: Player }) {
  const [songs, setSongs] = useState<Song[] | null>(null);
  const [search, setSearch] = useState('');
  /** The song just tapped, until the device answers. */
  const [starting, setStarting] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.songs(p.id).then(
      (r) => current && setSongs(r.songs),
      (e) => current && showError(e),
    );
    return () => void (current = false);
  }, [p.id, p.songsAt]);

  const shown = useMemo(() => {
    const words = plain(search).split(/\s+/).filter(Boolean);
    return (songs ?? []).filter((s) => {
      const t = plain(`${s.title} ${s.artist} ${s.folder}`);
      return words.every((w) => t.includes(w));
    });
  }, [songs, search]);
  const folders = useMemo(() => {
    const m = new Map<string, Song[]>();
    for (const s of shown) m.set(s.folder, [...(m.get(s.folder) ?? []), s]);
    return [...m];
  }, [shown]);

  /** Plays it, and then (with autoplay) the rest of the list as it is shown now. */
  async function play(song: Song) {
    setStarting(song.id);
    await control(p.id, { action: 'play', song: song.id, queue: shown.map((s) => s.id) });
    setStarting(null);
  }

  return (
    <>
      {!p.online && <p className="hint">{p.lastSeenAt ? `Offline · last seen ${ago(p.lastSeenAt)}. It plays when it is on and connected.` : 'It has not connected yet.'}</p>}
      <input
        className="text-input song-search"
        type="search"
        placeholder={`Search ${p.songs} song${p.songs === 1 ? '' : 's'}`}
        aria-label="Search songs"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <div className="songs">
        {folders.map(([folder, list]) => (
          <section key={folder}>
            {(folder || folders.length > 1) && <h3 className="section">{folder || 'Other songs'}</h3>}
            <ul className="rows">
              {list.map((s) => {
                const current = p.song?.id === s.id;
                return (
                  <li key={s.id}>
                    <button className={`row song ${current ? 'current' : ''}`} aria-current={current || undefined} disabled={!p.online || starting !== null} onClick={() => void play(s)}>
                      <span className="row-text">
                        <span className="song-title">{s.title}</span>
                        {s.artist && <small className="muted">{s.artist}</small>}
                      </span>
                      <span className="spacer" />
                      <small className="muted time">{starting === s.id ? '…' : s.duration ? clock(s.duration) : ''}</small>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {songs && !shown.length && <p className="hint">{songs.length ? 'No song matches.' : 'No songs in its music folder yet.'}</p>}
      </div>
      {p.online && <NowPlaying player={p} />}
    </>
  );
}

function NowPlaying({ player: p }: { player: Player }) {
  const at = useStore((s) => s.playersAt);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!p.playing) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [p.playing]);
  const length = p.song?.duration ?? 0;
  const now = p.position + (p.playing ? (performance.now() - at) / 1000 : 0);
  const position = useHeld(length ? Math.min(now, length) : now, (position) => control(p.id, { action: 'seek', position }), p.song?.id);
  const volume = useHeld(p.volume ?? 0, (volume) => control(p.id, { action: 'volume', volume }));

  return (
    <section className="now-playing" aria-label="Now playing">
      {p.error && <p className="error small">{p.error}</p>}
      {p.song && (
        <>
          <div className="now-song">
            <strong>{p.song.title}</strong>
            {p.song.artist && <small className="muted">{p.song.artist}</small>}
          </div>
          <label className="slider">
            <span className="value">{clock(position.value)}</span>
            <input
              type="range"
              aria-label="Place in the song"
              min={0}
              max={Math.max(1, Math.floor(length))}
              disabled={!length}
              value={Math.floor(position.value)}
              onChange={(e) => position.change(Number(e.target.value))}
            />
            <span className="value">{length ? clock(length) : ''}</span>
          </label>
          <div className="transport">
            <Toggle label="Autoplay" title="Go on to the next song" on={p.autoplay} set={(on) => control(p.id, { action: 'autoplay', on })} />
            <button className="icon play" aria-label={p.playing ? 'Pause' : 'Play'} onClick={() => void control(p.id, { action: p.playing ? 'pause' : 'resume' })}>
              <Icon d={p.playing ? 'M6 5h4v14H6zM14 5h4v14h-4z' : 'M8 5v14l11-7z'} />
            </button>
            <Toggle label="Repeat" title="Play this song again and again" on={p.repeat} set={(on) => control(p.id, { action: 'repeat', on })} />
          </div>
        </>
      )}
      <label className="slider">
        <span>Volume</span>
        <input type="range" min={0} max={100} disabled={p.volume === null} value={volume.value} onChange={(e) => volume.change(Number(e.target.value))} />
        <span className="value">{p.volume === null ? '' : `${volume.value}%`}</span>
      </label>
    </section>
  );
}

/**
 * A slider's value: `live`, except while it is being moved, when it is what the person chose. That is sent once they
 * hold still, and shown until the device has done it. Anything not sent is dropped when `subject` (the song) changes.
 */
function useHeld(live: number, send: (v: number) => Promise<unknown>, subject?: string) {
  const [held, setHeld] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(send);
  latest.current = send;
  const n = useRef(0);
  useEffect(
    () => () => {
      n.current++;
      clearTimeout(timer.current);
      setHeld(null);
    },
    [subject],
  );
  return {
    value: held ?? live,
    change(v: number) {
      const mine = ++n.current;
      setHeld(v);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void latest.current(v).finally(() => mine === n.current && setHeld(null)), 250);
    },
  };
}

function Toggle({ label, title, on, set }: { label: string; title: string; on: boolean; set: (on: boolean) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="toggle"
      title={title}
      aria-pressed={on}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void set(!on).finally(() => setBusy(false));
      }}
    >
      {label}
    </button>
  );
}

const Icon = ({ d }: { d: string }) => (
  <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d={d} />
  </svg>
);

/** For searching: without case and accents. */
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();

/** 75 → 1:15, 3700 → 1:01:40 */
function clock(seconds: number) {
  const s = Math.floor(seconds);
  const mmss = `${Math.floor(s / 60) % 60}:${String(s % 60).padStart(2, '0')}`;
  return s < 3600 ? mmss : `${Math.floor(s / 3600)}:${mmss.padStart(5, '0')}`;
}
