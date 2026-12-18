import { useEffect, useRef, useState } from 'react';
import { Menu } from '../../../shared/Menu';
import { navigate } from '../../../shared/router';
import { COLOURS, colourName, cssColour } from '../../../../server/src/lightText';
import { api, type Light } from '../api';
import { CameraDialog } from '../CameraDialog';
import { ConnectDialog, NoHelper, TapoDialog } from '../HelperDialogs';
import { findHelper, helperRemembered, type HelperStatus } from '../helper';
import { changeLight, loadDevices, showError, useStore } from '../store';
import { ago } from '../time';

/** The devices at home: lights (through the home helper), the baby cameras, and the helper's computers. */
export function Devices() {
  const lights = useStore((s) => s.lights);
  const [cameras, setCameras] = useState(false);
  return (
    <main className="content">
      <h3 className="section">Lights</h3>
      {lights.length ? (
        <ul className="cards">
          {lights.map((l) => (
            <LightCard key={l.id} light={l} />
          ))}
        </ul>
      ) : (
        <p className="hint">No lights yet. Connect a computer at home below, and give it the Tapo bulbs’ addresses.</p>
      )}

      <h3 className="section">Baby cameras</h3>
      <Cameras onEdit={() => setCameras(true)} />

      <h3 className="section">Home helper</h3>
      <Hubs />
      {cameras && <CameraDialog onClose={() => setCameras(false)} />}
    </main>
  );
}

function status(l: Light) {
  if (!l.watched) return l.hubId === null ? 'Not watched by any computer' : `Unknown: ${l.hubName ?? 'its computer'} is offline`;
  if (!l.reachable) return 'Not answering (switched off at the wall?)';
  if (!l.state) return 'Unknown';
  return l.state.on ? `On · ${l.state.brightness}% · ${colourName(l.state)}` : 'Off';
}

function LightCard({ light: l }: { light: Light }) {
  const busy = useStore((s) => s.busy.includes(l.id));
  const usable = l.watched && l.reachable && !!l.state;
  const on = !!l.state?.on;
  const [brightness, setBrightness] = useState(l.state?.brightness ?? 50);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => setBrightness(l.state?.brightness ?? 50), [l.state?.brightness]);
  // A white-only bulb reports neither a colour nor a white.
  const colourable = l.state?.hue != null || l.state?.colorTemp != null;

  return (
    <li className={`card light ${on && usable ? 'is-on' : ''}`} style={on && l.state ? { ['--glow' as string]: cssColour(l.state) } : undefined}>
      <div className="card-head">
        <span className="bulb" aria-hidden />
        <span className="card-name">
          <strong>{l.name}</strong>
          <small className="muted">{status(l)}</small>
        </span>
        <button
          className={`switch ${on ? 'on' : ''}`}
          role="switch"
          aria-checked={on}
          aria-label={on ? 'Turn off' : 'Turn on'}
          disabled={!usable || busy}
          onClick={() => void changeLight(l, { on: !on })}
        >
          <span />
        </button>
      </div>
      {usable && on && (
        <div className="controls">
          <label className="slider">
            <span>Brightness</span>
            <input
              type="range"
              min={1}
              max={100}
              value={brightness}
              onChange={(e) => {
                const v = Number(e.target.value);
                setBrightness(v);
                clearTimeout(timer.current);
                timer.current = setTimeout(() => void changeLight(l, { brightness: v }), 400);
              }}
            />
            <span className="value">{brightness}%</span>
          </label>
          {colourable && (
            <div className="swatches">
              {Object.entries(COLOURS).map(([name, c]) => {
                const state = { hue: null, saturation: null, colorTemp: null, ...c };
                const current = l.state && colourName(l.state) === name;
                return (
                  <button
                    key={name}
                    className={`swatch ${current ? 'on' : ''}`}
                    title={name}
                    aria-label={name}
                    style={{ background: cssColour(state) }}
                    disabled={busy}
                    onClick={() => void changeLight(l, c)}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
      <div className="card-foot">
        <button className="ghost" onClick={() => navigate(`/f/devices/${l.id}`)}>
          History
        </button>
        <small className="muted">{l.model}</small>
        <span className="spacer" />
        {!l.watched && l.hubId === null && (
          <button
            className="ghost danger-text"
            onClick={() =>
              confirm(`Forget ${l.name} and its history? If a home helper still watches it, it comes back (without the history).`) &&
              void api.forgetLight(l.id).then(loadDevices, showError)
            }
          >
            Forget
          </button>
        )}
      </div>
    </li>
  );
}

function Cameras({ onEdit }: { onEdit: () => void }) {
  const cameras = useStore((s) => s.cameras);
  return (
    <>
      <ul className="cards">
        {cameras.map((c) => (
          <li key={c.slot} className="card">
            <div className="card-head">
              <span className={`dot ${c.url ? 'on' : ''}`} />
              <span className="card-name">
                <strong>{c.name}</strong>
                <small className="muted">{c.url ? 'Address set' : 'No address'}</small>
              </span>
            </div>
          </li>
        ))}
      </ul>
      <button className="ghost accent" onClick={onEdit}>
        Change the cameras
      </button>
      <p className="fineprint">Watch them from the Sleep app’s camera button. Their names must match the Tapo app’s, for crying alerts.</p>
    </>
  );
}

function Hubs() {
  const hubs = useStore((s) => s.hubs);
  const [dialog, setDialog] = useState<'looking' | 'none' | 'connect' | 'tapo' | null>(null);
  /** The helper on this computer, when this browser found it. */
  const [here, setHere] = useState<HelperStatus | null>(null);

  useEffect(() => {
    if (helperRemembered()) void findHelper().then(setHere);
  }, [hubs]);

  async function look(then: 'connect' | 'tapo') {
    setDialog('looking');
    const found = await findHelper();
    setHere(found);
    setDialog(found ? then : 'none');
  }

  const act = (f: () => Promise<unknown>) => void f().then(loadDevices).catch(showError);

  return (
    <>
      {hubs.length > 0 && (
        <ul className="cards">
          {hubs.map((h) => (
            <li key={h.id} className="card">
              <div className="card-head">
                <span className={`dot ${h.online ? 'on' : ''}`} />
                <span className="card-name">
                  <strong>
                    {h.name}
                    {here?.hub?.id === h.id && <span className="this-computer">this computer</span>}
                  </strong>
                  <small className="muted">
                    {h.online ? 'connected' : h.lastSeenAt ? `offline · last seen ${ago(h.lastSeenAt)}` : 'has not connected yet'}
                    {` · ${h.devices} device${h.devices === 1 ? '' : 's'}`}
                  </small>
                </span>
                <Menu
                  items={[
                    {
                      label: 'Rename',
                      onClick: () => {
                        const n = prompt('Name', h.name)?.trim();
                        if (n && n !== h.name) act(() => api.renameHub(h.id, n));
                      },
                    },
                    {
                      label: 'Disconnect',
                      onClick: () =>
                        confirm(`Disconnect ${h.name}? Its token stops working. To connect it again, open this page on it.`) &&
                        act(() => api.newHubToken(h.id)),
                    },
                    {
                      label: 'Remove',
                      danger: true,
                      onClick: () => confirm(`Remove ${h.name}? Its lights and their history stay.`) && act(() => api.removeHub(h.id)),
                    },
                  ]}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="buttons-row">
        <button className={here?.state === 'connected' ? 'ghost accent' : 'primary'} disabled={dialog === 'looking'} onClick={() => void look('connect')}>
          {dialog === 'looking' ? 'Looking for the helper…' : here?.state === 'connected' ? 'Connect this computer again' : 'Connect this computer'}
        </button>
        {here && (
          <button className="ghost accent" onClick={() => void look('tapo')}>
            Tapo bulbs on this computer
          </button>
        )}
      </div>
      <section className="setup">
        <p className="small">
          The site can’t reach the home network, so a computer at home watches the devices for everyone: it reads each light every 30
          seconds and keeps its history here, and changes it when someone asks. Only while that computer is on.
        </p>
        <ol className="small">
          <li>
            On a computer at home, in its copy of the family-apps code (Node 22), run <code>npm run iot -- --install</code> once. It asks for
            this site’s address, then runs in the background and starts at login.
          </li>
          <li>
            Open this page on that computer and tap <strong>Connect this computer</strong>, then give it the Tapo account and the bulbs’
            addresses (Tapo app → the bulb → ⚙ → Device info). They stay on that computer.
          </li>
        </ol>
      </section>
      {dialog === 'none' && <NoHelper onRetry={() => void look('connect')} onClose={() => setDialog(null)} />}
      {dialog === 'connect' && here && (
        <ConnectDialog
          helper={here}
          onClose={() => setDialog(null)}
          onDone={(s) => {
            setHere(s);
            setDialog('tapo');
          }}
        />
      )}
      {dialog === 'tapo' && here && <TapoDialog helper={here} onClose={() => setDialog(null)} onDone={setHere} />}
    </>
  );
}
