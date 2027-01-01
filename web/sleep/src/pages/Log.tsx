import { useState } from 'react';
import { type DayStats, formatDate, formatDuration, formatTime, isNight } from '../analysis';
import type { Child, Cry, Resettle, Sleep } from '../api';
import { deleteCry, setView, useStore, useView } from '../store';
import { ResettleDialog } from './ResettleDialog';
import { SleepDialog } from './SleepDialog';

/** Everything logged on these days, newest first. A tap changes or deletes it. */
export function Log({ child, days, now }: { child: Child; days: DayStats[]; now: number }) {
  const sleeps = useStore((s) => s.sleeps[child.id]) ?? [];
  const allCries = useStore((s) => s.cries);
  const [editing, setEditing] = useState<Sleep | 'new' | null>(null);
  const [editingResettle, setEditingResettle] = useState<Resettle | null>(null);
  // Crying alerts are hidden unless ticked (not remembered).
  const showCries = useView((v) => v.showCries);
  const cries = showCries ? allCries : [];

  return (
    <>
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
        {[...days].reverse().map((d) => (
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
    </>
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

function SoundIcon({ size = 14 }: { size?: number }) {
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
