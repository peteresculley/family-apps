import { useCallback, useEffect, useState } from 'react';
import { backOr } from '../../../shared/router';
import { api } from '../api';
import { locationPlugin, shareFromThisPhone, type PhoneStatus } from '../phone';
import { loadLocation, showError, useStore } from '../store';
import { ago, clock } from '../time';

/**
 * Sharing from this phone: the Android permissions it needs, one step at a time, turning it on, and what it has
 * done each day (for checking it keeps the battery use low). In a browser: where to get the app.
 */
export function PhonePage() {
  const view = useStore((s) => s.location);
  const [status, setStatus] = useState<PhoneStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (locationPlugin) setStatus(await locationPlugin.status());
  }, []);

  // Coming back from Android's settings: look again.
  useEffect(() => {
    void load().catch(showError);
    const onVisible = () => document.visibilityState === 'visible' && void load().catch(() => {});
    document.addEventListener('visibilitychange', onVisible);
    const t = setInterval(() => void load().catch(() => {}), 10_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(t);
    };
  }, [load]);

  async function run(f: () => Promise<PhoneStatus | void>) {
    setBusy(true);
    try {
      const s = await f();
      if (s) setStatus(s);
      else await load();
      await loadLocation();
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  const header = (
    <header className="bar">
      <button className="icon" aria-label="Back" onClick={() => backOr('/f/map')}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </button>
      <h1>{locationPlugin ? 'This phone' : 'Sharing from a phone'}</h1>
    </header>
  );

  if (!locationPlugin) {
    return (
      <>
        {header}
        <main className="content">
          <p className="hint">
            Locations are sent by the Family app for Android, which does the tracking in the background while saving
            battery. Install it from the home page, open the Map in it and tap <strong>This phone</strong>.
          </p>
          <p className="hint">In a browser you can see the map and pause your sharing, but not send your location.</p>
        </main>
      </>
    );
  }
  if (!status || !view?.allowed) {
    return (
      <>
        {header}
        <main className="content">
          <p className="hint">{view && !view.allowed ? 'Location sharing isn’t on for you.' : 'Loading…'}</p>
        </main>
      </>
    );
  }

  const linked = status.on && !!view.myPhone;
  const steps: Step[] = [
    {
      done: status.location === 'precise',
      title: 'Precise location',
      text: status.location === 'approximate' ? 'Only approximate now: choose Precise.' : 'To know where this phone is.',
      button: 'Allow',
      onClick: () => run(() => locationPlugin!.requestLocation()),
    },
    {
      done: status.background,
      title: 'Allow all the time',
      text: 'So it works with the app closed. Android opens the app’s location settings: choose “Allow all the time”.',
      button: 'Open',
      disabled: status.location === 'none',
      onClick: () => run(() => locationPlugin!.requestBackground()),
    },
    {
      done: status.activity,
      title: 'Physical activity',
      text: 'To notice when the phone starts or stops moving, so it doesn’t look for its location while lying still.',
      button: 'Allow',
      onClick: () => run(() => locationPlugin!.requestActivity()),
    },
    {
      done: status.batteryUnrestricted,
      title: 'Battery: unrestricted',
      text: 'Without it Android may hold back the hourly check-in for hours. It costs nothing while the phone is still.',
      button: 'Open',
      onClick: () => run(() => locationPlugin!.openBatterySettings()),
    },
  ];

  return (
    <>
      {header}
      <main className="content">
        <h3 className="section">Setup</h3>
        <ul className="rows steps">
          {steps.map((s) => (
            <StepRow key={s.title} step={s} busy={busy} />
          ))}
          <li className="row">
            <span className={`step-mark ${linked ? 'done' : ''}`}>{linked ? '✓' : '5'}</span>
            <span className="row-text">
              <strong>Share from this phone</strong>
              <small className="muted">
                {linked
                  ? status.paused
                    ? 'Set up, but sharing is paused (switch on the Map).'
                    : `On. ${status.moving ? 'Moving: checks every few minutes.' : 'Still: not looking until it moves.'}`
                  : view.myPhone
                    ? 'Another phone of yours shares now; this one would take over.'
                    : 'Sends this phone’s location to the server.'}
              </small>
            </span>
            {!linked && (
              <button className="primary" disabled={busy || status.location === 'none'} onClick={() => run(shareFromThisPhone)}>
                Turn on
              </button>
            )}
          </li>
        </ul>
        {!status.push && linked && (
          <p className="fineprint">This phone has no push token yet, so it can’t be asked for a fresh location when someone opens the map.</p>
        )}

        {linked && (
          <>
            <h3 className="section">Now</h3>
            <ul className="rows">
              <li className="row">
                <span className="row-text">
                  <span>
                    Last location: {status.lastFix ? `${ago(status.lastFix.at)}, within ${Math.round(status.lastFix.accuracy)} m` : 'none yet'}
                  </span>
                  <span>
                    Last upload: {status.lastUpload ? `${ago(status.lastUpload.at)} (${status.lastUpload.result})` : 'none yet'}
                  </span>
                </span>
              </li>
            </ul>
            <div className="buttons-row">
              <button className="ghost accent" disabled={busy} onClick={() => run(() => locationPlugin!.sendNow())}>
                Send my location now
              </button>
              <button
                className="ghost danger-text"
                disabled={busy}
                onClick={() =>
                  confirm('Stop sharing from this phone? Your location is removed from the map.') &&
                  void run(async () => {
                    await locationPlugin!.disable();
                    await api.removePhone();
                  })
                }
              >
                Stop sharing from this phone
              </button>
            </div>
          </>
        )}

        <h3 className="section">What it did (for battery checks)</h3>
        <Stats status={status} />
        <p className="fineprint">
          Fixes: locations Android gave the app. Uploads: reports sent (a heartbeat is one too). Moving: time with location
          updates on; while still there are none. Battery: the level at the first count of the day.
        </p>
      </main>
    </>
  );
}

interface Step {
  done: boolean;
  title: string;
  text: string;
  button: string;
  disabled?: boolean;
  onClick: () => void;
}

function StepRow({ step: s, busy }: { step: Step; busy: boolean }) {
  return (
    <li className="row">
      <span className={`step-mark ${s.done ? 'done' : ''}`}>{s.done ? '✓' : '!'}</span>
      <span className="row-text">
        <strong>{s.title}</strong>
        <small className="muted">{s.text}</small>
      </span>
      {!s.done && (
        <button className="ghost accent" disabled={busy || s.disabled} onClick={s.onClick}>
          {s.button}
        </button>
      )}
    </li>
  );
}

function Stats({ status }: { status: PhoneStatus }) {
  if (!status.stats.length) return <p className="hint">Nothing counted yet.</p>;
  return (
    <div className="stats-scroll">
      <table className="stats">
        <thead>
          <tr>
            <th>Day</th>
            <th>Fixes</th>
            <th>Uploads</th>
            <th>Failed</th>
            <th>Heart&shy;beats</th>
            <th>Pushes</th>
            <th>Moves</th>
            <th>Moving</th>
            <th>Battery</th>
          </tr>
        </thead>
        <tbody>
          {status.stats.map((d) => (
            <tr key={d.date}>
              <td>{d.date.slice(5)}</td>
              <td>{d.fixes}</td>
              <td>{d.uploads}</td>
              <td>{d.failedUploads}</td>
              <td>{d.heartbeats}</td>
              <td>{d.pushes}</td>
              <td>{d.transitions}</td>
              <td>{d.movingMinutes >= 60 ? `${Math.floor(d.movingMinutes / 60)} h ${d.movingMinutes % 60} m` : `${d.movingMinutes} m`}</td>
              <td>{d.batteryAtStart === null ? '–' : `${d.batteryAtStart}%`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="fineprint">Updated {clock(Date.now())}.</p>
    </div>
  );
}
