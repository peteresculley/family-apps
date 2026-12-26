import { useState } from 'react';
import { dayStats, type DayStats, formatDate, formatDuration, formatTime, isNight, lastDays, medianWakeWindow, windowStart } from '../analysis';
import type { Child, Cry, Resettle, Sleep } from '../api';
import { addResettle, addSleep, deleteCry, setView, updateSleep, useStore, useView, wasResettled } from '../store';
import { useNow } from '../useNow';
import { ResettleDialog } from './ResettleDialog';
import { SleepDialog } from './SleepDialog';

const LOG_DAYS = 7;
/** The awake progress bar compares against the median wake window over this many days. */
const WAKE_WINDOW_DAYS = 14;
/** "Was resettled" is offered this long after a wake-up; later it would only be tapped by mistake. */
const RESETTLED_MS = 2 * 60 * 60_000;

export function Today({ child }: { child: Child }) {
  const sleeps = useStore((s) => s.sleeps[child.id]);
  const wakeLight = useStore((s) => s.wakeLights.find((l) => l.childId === child.id));
  const allCries = useStore((s) => s.cries);
  const now = useNow();
  const [editing, setEditing] = useState<Sleep | 'new' | null>(null);
  const [editingResettle, setEditingResettle] = useState<Resettle | null>(null);
  // Crying alerts are hidden in the log unless ticked (not remembered).
  const showCries = useView((v) => v.showCries);
  const cries = showCries ? allCries : [];
  if (!sleeps) return null;

  const current = sleeps.find((s) => s.endAt === null);
  const last = sleeps.reduce<Sleep | null>((l, s) => (s.endAt && s.endAt > (l?.endAt ?? 0) ? s : l), null);
  const lastWake = last?.endAt ?? null;
  const today = dayStats(sleeps, windowStart(now), now);
  const days = lastDays(sleeps, LOG_DAYS, now).reverse();
  const medianWakeMs = current ? null : medianWakeWindow(lastDays(sleeps, WAKE_WINDOW_DAYS, now));

  return (
    <div className="today">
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
        />
        {current ? (
          <ResettleButton key="resettling" label="Resettling" onClick={() => addResettle(current.id, Date.now())} />
        ) : (
          last && now - last.endAt! < RESETTLED_MS && <ResettleButton key="resettled" label="Was resettled" onClick={() => wasResettled(last.id)} />
        )}
      </section>

      <section className="today-stats">
        <Stat label="Night" value={formatDuration(today.nightMs)} />
        <Stat label={`Naps (${today.naps})`} value={formatDuration(today.napMs)} />
        <Stat label="Total" value={formatDuration(today.nightMs + today.napMs)} />
      </section>
      <p className="fineprint">Days run from 7 pm to 7 pm, so each day includes the night before it.</p>

      <section className="log">
        <div className="log-head">
          <h3>Log</h3>
          <label className="log-cries">
            <input type="checkbox" checked={showCries} onChange={(e) => setView({ showCries: e.target.checked })} /> Crying
          </label>
          <button className="ghost" onClick={() => setEditing('new')}>
            + Add a past sleep
          </button>
        </div>
        {days.map((d) => (
          <div key={d.start} className="log-day">
            <h4>
              {formatDate(d.date)}
              {d.hasData && <span className="muted"> · {formatDuration(d.nightMs + d.napMs)}</span>}
            </h4>
            {d.blocks.length === 0 && !cries.some((c) => c.at >= d.start && c.at < d.end) && <p className="muted small">Nothing logged</p>}
            <ul>
              {logEntries(d, sleeps, cries).map((e) =>
                e.resettle ? (
                  <li key={`resettle-${e.resettle.id}`}>
                    <button className="log-row" onClick={() => setEditingResettle(e.resettle)}>
                      <ResettleIcon />
                      <span className="log-times">{formatTime(e.resettle.at)}</span>
                      <span className="log-kind">Resettling</span>
                    </button>
                  </li>
                ) : e.cry ? (
                  <li key={`cry-${e.cry.id}`}>
                    <CryRow cry={e.cry} />
                  </li>
                ) : (
                  <li key={e.sleep.id}>
                    <button className="log-row" onClick={() => setEditing(e.sleep)}>
                      <span className={`dot ${isNight(e.sleep) ? 'night' : 'nap'}`} />
                      <span className="log-times">
                        {formatTime(e.sleep.startAt)} – {e.sleep.endAt ? formatTime(e.sleep.endAt) : 'now'}
                      </span>
                      <span className="log-kind">{isNight(e.sleep) ? 'Night' : 'Nap'}</span>
                      <span className="log-dur">{formatDuration((e.sleep.endAt ?? now) - e.sleep.startAt)}</span>
                      {e.sleep.note && <span className="log-note">{e.sleep.note}</span>}
                    </button>
                  </li>
                ),
              )}
            </ul>
          </div>
        ))}
      </section>
      {editing && <SleepDialog childId={child.id} sleep={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
      {editingResettle && <ResettleDialog resettle={editingResettle} onClose={() => setEditingResettle(null)} />}
    </div>
  );
}

type LogEntry =
  | { t: number; sleep: Sleep; cry?: undefined; resettle?: undefined }
  | { t: number; cry: Cry; sleep?: undefined; resettle?: undefined }
  | { t: number; resettle: Resettle; sleep?: undefined; cry?: undefined };

/** A day's sleeps (each once, on the day it started), resettlings and cries, newest first. */
function logEntries(d: DayStats, sleeps: Sleep[], cries: Cry[]): LogEntry[] {
  const entries: LogEntry[] = [
    ...d.blocks.filter((b) => b.sleep.startAt >= d.start).map((b) => ({ t: b.sleep.startAt, sleep: b.sleep })),
    ...cries.filter((c) => c.at >= d.start && c.at < d.end).map((c) => ({ t: c.at, cry: c })),
    ...sleeps.flatMap((s) => s.resettles.filter((r) => r.at >= d.start && r.at < d.end).map((r) => ({ t: r.at, resettle: r }))),
  ];
  return entries.sort((a, b) => b.t - a.t);
}

/** A camera heard crying. Tapping offers to delete it (a false alarm). */
function CryRow({ cry }: { cry: Cry }) {
  return (
    <button
      className="log-row cry-row"
      onClick={() => confirm(`Delete the crying at ${formatTime(cry.at)}?`) && void deleteCry(cry.id)}
    >
      <SoundIcon />
      <span className="log-times">{formatTime(cry.at)}</span>
      <span className="log-kind">Crying{cry.cameraName ? ` · ${cry.cameraName}` : ''}</span>
    </button>
  );
}

export function SoundIcon({ size = 14 }: { size?: number }) {
  return (
    <svg className="sound-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" />
      <path d="M16.5 8.5a5 5 0 0 1 0 7M19.5 5.5a9 9 0 0 1 0 13" />
    </svg>
  );
}

function ResettleIcon() {
  return (
    <svg className="resettle-icon" width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 12a8 8 0 1 1-2.5-5.8" />
      <path d="M20 3v5h-5" />
    </svg>
  );
}

/** Asleep: marks a resettling now. Just awake: turns that wake-up into a resettling. */
function ResettleButton({ label, onClick }: { label: string; onClick: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="resettle-button"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        // The store shows the error.
        onClick()
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    >
      {label}
    </button>
  );
}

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

const AGO_MINUTES = [5, 10, 15];

/** The big button logs "now"; the row below logs 5, 10 or 15 minutes ago. */
function QuickLog({ label, minTime, onLog }: { label: string; minTime: number; onLog: (t: number) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);

  async function log(t: number) {
    setBusy(true);
    try {
      await onLog(t);
    } catch {
      // the store shows the error
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="quick-log">
      <button className="big-button" disabled={busy} onClick={() => log(Date.now())}>
        {label}
      </button>
      <div className="ago-row">
        {AGO_MINUTES.map((m) => (
          <button
            key={m}
            className="ago-button"
            aria-label={`${label} ${m} minutes ago`}
            // Can't log a time before the last entry (e.g. waking before falling asleep).
            disabled={busy || Date.now() - m * 60_000 < minTime}
            onClick={() => log(Date.now() - m * 60_000)}
          >
            {m} min ago
          </button>
        ))}
      </div>
    </div>
  );
}
