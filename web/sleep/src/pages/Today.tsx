import { useState } from 'react';
import { dayStats, formatDate, formatDuration, formatTime, isNight, lastDays, windowStart } from '../analysis';
import type { Child, Sleep } from '../api';
import { addSleep, updateSleep, useStore } from '../store';
import { useNow } from '../useNow';
import { SleepDialog } from './SleepDialog';

const LOG_DAYS = 7;

export function Today({ child }: { child: Child }) {
  const sleeps = useStore((s) => s.sleeps[child.id]);
  const now = useNow();
  const [editing, setEditing] = useState<Sleep | 'new' | null>(null);
  if (!sleeps) return null;

  const current = sleeps.find((s) => s.endAt === null);
  const lastWake = sleeps.reduce<number | null>((t, s) => (s.endAt && (!t || s.endAt > t) ? s.endAt : t), null);
  const today = dayStats(sleeps, windowStart(now), now);
  const days = lastDays(sleeps, LOG_DAYS, now).reverse();

  return (
    <div className="today">
      <section className={`status-card ${current ? 'asleep' : 'awake'}`}>
        {current ? (
          <>
            <div className="status-label">Asleep</div>
            <div className="status-big">{formatDuration(now - current.startAt)}</div>
            <div className="status-sub">since {formatTime(current.startAt)}</div>
          </>
        ) : (
          <>
            <div className="status-label">Awake</div>
            <div className="status-big">{lastWake ? formatDuration(now - lastWake) : '—'}</div>
            <div className="status-sub">{lastWake ? `since ${formatTime(lastWake)}` : 'nothing logged yet'}</div>
          </>
        )}
        <QuickLog
          label={current ? 'Woke up' : 'Fell asleep'}
          minTime={current?.startAt ?? lastWake ?? 0}
          onLog={(t) => (current ? updateSleep(current.id, { endAt: t }) : addSleep(child.id, { startAt: t, endAt: null }))}
        />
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
            {d.blocks.length === 0 && <p className="muted small">Nothing logged</p>}
            <ul>
              {d.blocks
                .filter((b) => b.sleep.startAt >= d.start) // show each sleep once, on the day it started
                .reverse()
                .map(({ sleep }) => (
                  <li key={sleep.id}>
                    <button className="log-row" onClick={() => setEditing(sleep)}>
                      <span className={`dot ${isNight(sleep) ? 'night' : 'nap'}`} />
                      <span className="log-times">
                        {formatTime(sleep.startAt)} – {sleep.endAt ? formatTime(sleep.endAt) : 'now'}
                      </span>
                      <span className="log-kind">{isNight(sleep) ? 'Night' : 'Nap'}</span>
                      <span className="log-dur">{formatDuration((sleep.endAt ?? now) - sleep.startAt)}</span>
                      {sleep.note && <span className="log-note">{sleep.note}</span>}
                    </button>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </section>
      {editing && <SleepDialog childId={child.id} sleep={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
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

/** The big button logs "now"; "Earlier…" lets you pick a time in the last day. */
function QuickLog({ label, minTime, onLog }: { label: string; minTime: number; onLog: (t: number) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [time, setTime] = useState('');

  async function log(t: number) {
    setBusy(true);
    try {
      await onLog(t);
      setPicking(false);
    } catch {
      // the store shows the error
    } finally {
      setBusy(false);
    }
  }

  /** "HH:MM" → the most recent moment with that clock time (today, or yesterday if that's in the future). */
  function fromClock(hhmm: string) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
    return d.getTime();
  }

  const picked = time ? fromClock(time) : null;
  return (
    <div className="quick-log">
      {!picking ? (
        <>
          <button className="big-button" disabled={busy} onClick={() => log(Date.now())}>
            {label}
          </button>
          <button
            className="ghost"
            onClick={() => {
              const d = new Date();
              setTime(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
              setPicking(true);
            }}
          >
            Earlier…
          </button>
        </>
      ) : (
        <div className="pick-time">
          <input className="text-input" type="time" value={time} onChange={(e) => setTime(e.target.value)} autoFocus />
          <button className="primary" disabled={busy || !picked || picked < minTime} onClick={() => picked && log(picked)}>
            {label} at {picked ? formatTime(picked) : '…'}
          </button>
          <button className="ghost" onClick={() => setPicking(false)}>
            Cancel
          </button>
          {picked !== null && picked < minTime && <p className="error small">That's before the last entry.</p>}
        </div>
      )}
    </div>
  );
}
