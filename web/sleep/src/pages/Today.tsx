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
