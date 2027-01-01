import { useState } from 'react';
import { dayStats, formatDate, formatDuration, formatTime, isNight, lastDays, medianWakeWindow, windowStart, youngest } from '../analysis';
import type { Camera, Child, Sleep } from '../api';
import { oldApk, playCameras } from '../camera';
import { addResettle, addSleep, updateSleep, useStore, wasResettled } from '../store';
import { useNow } from '../useNow';
import { type Latest, LatestDialog } from './LatestDialog';

/** The awake progress bar compares against the median wake window over this many days. */
const WAKE_WINDOW_DAYS = 14;
/** "Was resettled" is offered this long after a wake-up; later it would only be tapped by mistake. */
const RESETTLED_MS = 2 * 60 * 60_000;

export function Today({ child }: { child: Child }) {
  const sleeps = useStore((s) => s.sleeps[child.id]);
  const wakeLight = useStore((s) => s.wakeLights.find((l) => l.childId === child.id));
  const now = useNow();
  const [editing, setEditing] = useState<Latest | null>(null);
  if (!sleeps) return null;

  const current = sleeps.find((s) => s.endAt === null);
  const last = sleeps.reduce<Sleep | null>((l, s) => (s.endAt && s.endAt > (l?.endAt ?? 0) ? s : l), null);
  const lastWake = last?.endAt ?? null;
  const today = dayStats(sleeps, windowStart(now), now);
  const latest = latestOf(current ?? last);
  const medianWakeMs = current ? null : medianWakeWindow(lastDays(sleeps, WAKE_WINDOW_DAYS, now));

  return (
    <div className="today">
      <CameraButtons />
      <section className={`status-card ${current ? 'asleep' : 'awake'}`}>
        {current ? (
          <>
            <div className="status-label">Asleep</div>
            <div className="status-big">{formatDuration(now - current.startAt)}</div>
            {current.wakeLightAt ? (
              <div className="status-sub">Wake light at {formatTime(current.wakeLightAt)}</div>
            ) : (
              wakeLight &&
              !isNight(current) && (
                <div className="status-sub">
                  Wake light at {formatTime(current.startAt + wakeLight.afterMin * 60_000)}
                </div>
              )
            )}
          </>
        ) : (
          <>
            <div className="status-label">Awake</div>
            <div className="status-big">{lastWake ? formatDuration(now - lastWake) : '—'}</div>
            {!lastWake && <div className="status-sub">nothing logged yet</div>}
            {lastWake && medianWakeMs && <WakeProgress awakeMs={now - lastWake} medianMs={medianWakeMs} />}
          </>
        )}
        <QuickLog
          label={current ? 'Woke up' : 'Fell asleep'}
          minTime={current ? Math.max(current.startAt, ...current.resettles.map((r) => r.at)) : (lastWake ?? 0)}
          onLog={(t) => (current ? updateSleep(current.id, { endAt: t }) : addSleep(child.id, { startAt: t, endAt: null }))}
          // Asleep: marks a resettling now. Just awake: turns that wake-up into a resettling.
          resettle={
            current
              ? { label: 'Resettling', run: () => addResettle(current.id, Date.now()) }
              : last && now - last.endAt! < RESETTLED_MS
                ? { label: 'Was resettled', run: () => wasResettled(last.id) }
                : null
          }
        />
      </section>

      {latest && (
        <button className="latest" onClick={() => setEditing(latest)}>
          <span className="latest-label">{latest.label}</span>
          <span className="latest-time">
            {dateOf(latest.at) !== dateOf(now) && <small>{formatDate(latest.at)}</small>} {formatTime(latest.at)}
          </span>
          <span className="latest-change">Change</span>
        </button>
      )}

      <section className="today-stats">
        <Stat label="Night" value={formatDuration(today.nightMs)} />
        <Stat label={`Naps (${today.naps})`} value={formatDuration(today.napMs)} />
        <Stat label="Total" value={formatDuration(today.nightMs + today.napMs)} />
      </section>
      <p className="fineprint">Days run from 7 pm to 7 pm, so each day includes the night before it.</p>
      {editing && <LatestDialog latest={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

const dateOf = (t: number) => new Date(t).toDateString();

/** The last thing that happened in a child's latest sleep: woke up, else was resettled, else fell asleep. */
function latestOf(sleep: Sleep | null): Latest | null {
  if (!sleep) return null;
  if (sleep.endAt !== null) return { kind: 'woke', label: 'Woke up', at: sleep.endAt, sleepId: sleep.id };
  const r = sleep.resettles.at(-1);
  if (r) return { kind: 'resettled', label: 'Resettled', at: r.at, resettleId: r.id };
  return { kind: 'asleep', label: 'Fell asleep', at: sleep.startAt, sleepId: sleep.id };
}

/**
 * One tap to watch a camera, or both. Only where they can be watched (camera.ts). The sleeping time over the pictures
 * is always the youngest child's, whichever child's page this is.
 */
function CameraButtons() {
  const baby = useStore((s) => youngest(s.children));
  const cameras = useStore((s) => s.cameras);
  const tapoHash = useStore((s) => s.tapoHash);
  const available = useStore((s) => s.cameraAvailable);
  if (!available) return null;
  const watch = (cams: Camera[]) => {
    if (oldApk) {
      if (confirm('This version of the Sleep app can’t play the cameras any more. Install the new one from the home page?')) location.assign('/');
      return;
    }
    // Not set up yet: that is done in the Family app.
    playCameras(cams, cameras, tapoHash, baby?.id ?? null).catch(() => location.assign('/f/devices'));
  };
  return (
    <section className="camera-row" aria-label="Cameras">
      {cameras.map((c) => (
        <button key={c.slot} aria-label={`Watch ${c.name}`} onClick={() => watch([c])}>
          <CameraIcon />
          <span>{c.name}</span>
        </button>
      ))}
      <button aria-label="Watch both" onClick={() => watch(cameras)}>
        <span className="camera-icons">
          <CameraIcon />
          <CameraIcon />
        </span>
        <span>Both</span>
      </button>
    </section>
  );
}

const CameraIcon = () => (
  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M15 10l5-3v10l-5-3z" />
    <rect x="3" y="6" width="12" height="12" rx="2" />
  </svg>
);

/** How far the current wake window is towards the median one. */
function WakeProgress({ awakeMs, medianMs }: { awakeMs: number; medianMs: number }) {
  const over = awakeMs - medianMs;
  return (
    <div className={`wake-progress ${over > 0 ? 'over' : ''}`}>
      <div
        className="wake-bar"
        role="progressbar"
        aria-label="Awake time compared with the median wake window"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(Math.min(1, awakeMs / medianMs) * 100)}
      >
        <div className="wake-fill" style={{ width: `${Math.min(1, awakeMs / medianMs) * 100}%` }} />
      </div>
      <div className="wake-caption">
        {over > 0 ? `${formatDuration(over)} past` : `${formatDuration(-over)} to go ·`} median wake window {formatDuration(medianMs)}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

const AGO_MINUTES = 5;

/** The big button logs "now"; below it, the same 5 minutes ago, and resettling. */
function QuickLog({ label, minTime, onLog, resettle }: {
  label: string;
  minTime: number;
  onLog: (t: number) => Promise<unknown>;
  resettle: { label: string; run: () => Promise<unknown> } | null;
}) {
  const [busy, setBusy] = useState(false);

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    try {
      await f();
    } catch {
      // the store shows the error
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="quick-log">
      <button className="big-button" disabled={busy} onClick={() => run(() => onLog(Date.now()))}>
        {label}
      </button>
      <div className="quick-row">
        <button
          aria-label={`${label} 5 minutes ago`}
          // Can't log a time before the last entry (e.g. waking before falling asleep).
          disabled={busy || Date.now() - AGO_MINUTES * 60_000 < minTime}
          onClick={() => run(() => onLog(Date.now() - AGO_MINUTES * 60_000))}
        >
          5 min ago
        </button>
        {resettle && (
          <button disabled={busy} onClick={() => run(resettle.run)}>
            {resettle.label}
          </button>
        )}
      </div>
    </div>
  );
}
