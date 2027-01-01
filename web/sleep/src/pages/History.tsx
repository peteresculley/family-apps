import {
  formatDate,
  formatDuration,
  formatOffset,
  formatTime,
  formatWeekday,
  isNight,
  lastDays,
  summarize,
  type DayStats,
} from '../analysis';
import type { Child, Cry, Sleep } from '../api';
import { setView, useStore, useView } from '../store';
import { useNow } from '../useNow';
import { Log } from './Log';

const RANGES = [7, 14, 30];
const avgOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const criesIn = (cries: Cry[], d: DayStats) => cries.filter((c) => c.at >= d.start && c.at < d.end);

/** Averages and the chart over the last days, and the log of the same days. */
export function History({ child }: { child: Child }) {
  const sleeps = useStore((s) => s.sleeps[child.id]);
  const cries = useStore((s) => s.cries);
  const now = useNow(60_000);
  const range = useView((v) => v.range);
  const asTable = useView((v) => v.asTable);
  if (!sleeps) return null;

  const days = lastDays(sleeps, range, now);
  const sum = summarize(days);
  const fmt = (ms: number | null) => (ms === null ? '—' : formatDuration(ms));

  return (
    <div className="history">
      <div className="range">
        {RANGES.map((r) => (
          <button key={r} className={r === range ? 'active' : ''} onClick={() => setView({ range: r })}>
            {r} days
          </button>
        ))}
      </div>

      {sum.days === 0 ? (
        <p className="muted">Not enough data yet. Averages appear once a full day (7 pm to 7 pm) has been logged.</p>
      ) : (
        <>
          <p className="fineprint">Daily averages over {sum.days} complete day{sum.days === 1 ? '' : 's'}</p>
          <section className="tiles">
            <Tile label="Total sleep" value={fmt(sum.totalMs)} />
            <Tile label="Night sleep" value={fmt(sum.nightMs)} />
            <Tile label="Naps" value={`${fmt(sum.napMs)}`} sub={sum.naps !== null ? `${sum.naps.toFixed(1)} a day` : undefined} />
            <Tile label="Bedtime" value={sum.bedtime === null ? '—' : formatOffset(sum.bedtime)} />
            <Tile label="Wake-up" value={sum.wakeUp === null ? '—' : formatOffset(sum.wakeUp)} />
            <Tile label="Wake window" value={fmt(sum.wakeWindowMs)} />
            {cries.length > 0 && <Tile label="Crying" value={cryAverage(days, cries)} sub="times a day" />}
          </section>
        </>
      )}

      <section className="chart-card">
        <div className="chart-head">
          <h3>When</h3>
          <Legend cries={cries.length > 0} />
        </div>
        <Timeline days={days} sleeps={sleeps} cries={cries} now={now} />
      </section>

      <button className="ghost" onClick={() => setView({ asTable: !asTable })}>
        {asTable ? 'Hide table' : 'Show as table'}
      </button>
      {asTable && <DayTable days={days} cries={cries} />}

      <Log child={child} days={days} now={now} />
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

/** Over the complete days with sleep logged, like the other averages. */
function cryAverage(days: DayStats[], cries: Cry[]) {
  const d = days.filter((x) => x.complete && x.hasData);
  return d.length ? (d.reduce((n, x) => n + criesIn(cries, x).length, 0) / d.length).toFixed(1) : '—';
}

function Legend({ cries }: { cries?: boolean }) {
  return (
    <div className="legend">
      <span>
        <i className="swatch night" /> Night
      </span>
      <span>
        <i className="swatch nap" /> Naps
      </span>
      {cries && (
        <span>
          <i className="swatch-cry" /> Crying
        </span>
      )}
    </div>
  );
}

/** One row per calendar day, midnight to midnight (unlike the 7 pm days the averages use). */
function Timeline({ days, sleeps, cries, now }: { days: DayStats[]; sleeps: Sleep[]; cries: Cry[]; now: number }) {
  const hours = [0, 6, 12, 18, 24];
  return (
    <div className="timeline">
      <div className="tl-axis">
        {hours.map((h) => (
          <span key={h} style={{ left: `${(h / 24) * 100}%` }}>
            {formatTime(new Date(2000, 0, 1, h).getTime()).replace(':00', '')}
          </span>
        ))}
      </div>
      {[...days].reverse().map((d) => {
        const from = new Date(d.date);
        from.setHours(0, 0, 0, 0);
        const start = from.getTime();
        from.setDate(from.getDate() + 1);
        const end = from.getTime();
        const span = end - start; // 23 or 25 h on DST days
        const pos = (t: number) => `${((t - start) / span) * 100}%`;
        return (
          <div key={d.start} className="tl-row">
            <span className="tl-label">{formatWeekday(d.date)}</span>
            <div className="tl-track">
              {hours.slice(1, -1).map((h) => (
                <i key={h} className="tl-tick" style={{ left: `${(h / 24) * 100}%` }} />
              ))}
              {sleeps.map((s) => {
                const a = Math.max(s.startAt, start);
                const b = Math.min(s.endAt ?? now, end);
                if (b <= a) return null;
                return (
                  <span
                    key={s.id}
                    className={`tl-block ${isNight(s) ? 'night' : 'nap'}`}
                    style={{ left: pos(a), width: `${((b - a) / span) * 100}%` }}
                    title={`${formatTime(s.startAt)} – ${s.endAt ? formatTime(s.endAt) : 'now'}`}
                  />
                );
              })}
              {cries
                .filter((c) => c.at >= start && c.at < end)
                .map((c) => (
                  <span
                    key={c.id}
                    className="tl-cry"
                    style={{ left: pos(c.at) }}
                    title={`Crying ${formatTime(c.at)}${c.cameraName ? ` · ${c.cameraName}` : ''}`}
                  />
                ))}
            </div>
          </div>
        );
      })}
      <p className="fineprint">Each row runs from midnight to midnight.</p>
    </div>
  );
}

function DayTable({ days, cries }: { days: DayStats[]; cries: Cry[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Day</th>
            <th>Total</th>
            <th>Night</th>
            <th>Naps</th>
            <th>Bed</th>
            <th>Up</th>
            <th>Awake</th>
            <th>Crying</th>
          </tr>
        </thead>
        <tbody>
          {[...days].reverse().map((d) => (
            <tr key={d.start}>
              <td>{formatDate(d.date)}</td>
              <td>{d.hasData ? formatDuration(d.nightMs + d.napMs) : '—'}</td>
              <td>{d.hasData ? formatDuration(d.nightMs) : '—'}</td>
              <td>{d.hasData ? `${formatDuration(d.napMs)} (${d.naps})` : '—'}</td>
              <td>{d.bedtime ? formatTime(d.bedtime) : '—'}</td>
              <td>{d.wakeUp ? formatTime(d.wakeUp) : '—'}</td>
              <td>{d.wakeWindows.length ? formatDuration(avgOf(d.wakeWindows)) : '—'}</td>
              <td>{criesIn(cries, d).length || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
