import { useState } from 'react';
import {
  formatDate,
  formatDuration,
  formatOffset,
  formatTime,
  formatWeekday,
  lastDays,
  summarize,
  type DayStats,
} from '../analysis';
import type { Child, Cry } from '../api';
import { useStore } from '../store';
import { useNow } from '../useNow';

const RANGES = [7, 14, 30];
const avgOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const H = 3_600_000;
const criesIn = (cries: Cry[], d: DayStats) => cries.filter((c) => c.at >= d.start && c.at < d.end);

export function Trends({ child }: { child: Child }) {
  const sleeps = useStore((s) => s.sleeps[child.id]);
  const cries = useStore((s) => s.cries);
  const now = useNow(60_000);
  const [range, setRange] = useState(7);
  const [selected, setSelected] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  if (!sleeps) return null;

  const days = lastDays(sleeps, range, now);
  const sum = summarize(days);
  const sel = days.find((d) => d.start === selected) ?? null;
  const fmt = (ms: number | null) => (ms === null ? '—' : formatDuration(ms));

  return (
    <div className="trends">
      <div className="range">
        {RANGES.map((r) => (
          <button key={r} className={r === range ? 'active' : ''} onClick={() => setRange(r)}>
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
          <h3>Sleep per day</h3>
          <Legend />
        </div>
        <Readout day={sel} cries={sel ? criesIn(cries, sel).length : 0} />
        <Bars days={days} selected={selected} onSelect={setSelected} />
      </section>

      <section className="chart-card">
        <div className="chart-head">
          <h3>When</h3>
          <Legend cries={cries.length > 0} />
        </div>
        <Timeline days={days} cries={cries} selected={selected} onSelect={setSelected} />
      </section>

      <button className="ghost" onClick={() => setAsTable((v) => !v)}>
        {asTable ? 'Hide table' : 'Show as table'}
      </button>
      {asTable && <DayTable days={days} cries={cries} />}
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

/** Details for the bar / row under the pointer (or last tapped). */
function Readout({ day, cries }: { day: DayStats | null; cries: number }) {
  if (!day) return <div className="readout muted">Hover or tap a day for details</div>;
  return (
    <div className="readout">
      <strong>{formatDate(day.date)}</strong>
      {day.hasData ? (
        <>
          {' '}
          · total {formatDuration(day.nightMs + day.napMs)} · night {formatDuration(day.nightMs)} · naps {formatDuration(day.napMs)} (
          {day.naps}){day.bedtime && ` · bed ${formatTime(day.bedtime)}`}
          {day.wakeUp && ` · up ${formatTime(day.wakeUp)}`}
          {cries > 0 && ` · crying ${cries}×`}
          {!day.complete && ' · so far'}
        </>
      ) : (
        ' · nothing logged'
      )}
    </div>
  );
}

const labelEvery = (n: number) => (n <= 7 ? 1 : n <= 14 ? 2 : 5);

function Bars({ days, selected, onSelect }: { days: DayStats[]; selected: number | null; onSelect: (s: number | null) => void }) {
  const maxH = Math.max(12, Math.ceil(Math.max(...days.map((d) => (d.nightMs + d.napMs) / H)) / 4) * 4);
  const ticks = Array.from({ length: maxH / 4 + 1 }, (_, i) => i * 4);
  const every = labelEvery(days.length);
  return (
    <div className="bars" onPointerLeave={() => onSelect(null)}>
      <div className="y-axis">
        {ticks.map((t) => (
          <span key={t} style={{ bottom: `${(t / maxH) * 100}%` }}>
            {t}h
          </span>
        ))}
      </div>
      <div className="plot">
        <div className="grid">
          {ticks.map((t) => (
            <div key={t} className="grid-line" style={{ bottom: `${(t / maxH) * 100}%` }} />
          ))}
        </div>
        {days.map((d, i) => (
          <button
            key={d.start}
            className={`bar-col ${selected === d.start ? 'selected' : ''}`}
            onPointerEnter={() => onSelect(d.start)}
            onClick={() => onSelect(d.start)}
            aria-label={`${formatDate(d.date)}: night ${formatDuration(d.nightMs)}, naps ${formatDuration(d.napMs)}`}
          >
            <span className="stack" style={{ height: `${((d.nightMs + d.napMs) / H / maxH) * 100}%` }}>
              {d.napMs > 0 && <span className="seg nap" style={{ flexGrow: d.napMs }} />}
              {d.nightMs > 0 && <span className="seg night" style={{ flexGrow: d.nightMs }} />}
            </span>
            <span className="x-label">{(days.length - 1 - i) % every === 0 ? formatWeekday(d.date) : ''}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Timeline({
  days,
  cries,
  selected,
  onSelect,
}: {
  days: DayStats[];
  cries: Cry[];
  selected: number | null;
  onSelect: (s: number | null) => void;
}) {
  const hours = [0, 6, 12, 18, 24]; // offsets from the 7 pm start
  const span = 24 * H;
  return (
    <div className="timeline" onPointerLeave={() => onSelect(null)}>
      <div className="tl-axis">
        {hours.map((h) => (
          <span key={h} style={{ left: `${(h / 24) * 100}%` }}>
            {formatOffset(h * 60).replace(':00', '')}
          </span>
        ))}
      </div>
      {[...days].reverse().map((d) => (
        <div
          key={d.start}
          className={`tl-row ${selected === d.start ? 'selected' : ''}`}
          onPointerEnter={() => onSelect(d.start)}
          onClick={() => onSelect(d.start)}
        >
          <span className="tl-label">{formatWeekday(d.date)}</span>
          <div className="tl-track">
            {hours.slice(1, -1).map((h) => (
              <i key={h} className="tl-tick" style={{ left: `${(h / 24) * 100}%` }} />
            ))}
            {d.blocks.map((b) => (
              <span
                key={b.sleep.id}
                className={`tl-block ${b.night ? 'night' : 'nap'}`}
                style={{ left: `${((b.from - d.start) / span) * 100}%`, width: `${((b.to - b.from) / span) * 100}%` }}
                title={`${formatTime(b.sleep.startAt)} – ${b.sleep.endAt ? formatTime(b.sleep.endAt) : 'now'}`}
              />
            ))}
            {criesIn(cries, d).map((c) => (
              <span
                key={c.id}
                className="tl-cry"
                style={{ left: `${((c.at - d.start) / span) * 100}%` }}
                title={`Crying ${formatTime(c.at)}${c.cameraName ? ` · ${c.cameraName}` : ''}`}
              />
            ))}
          </div>
        </div>
      ))}
      <p className="fineprint">Each row runs from {formatOffset(0)} the evening before to {formatOffset(0)} that day.</p>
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
