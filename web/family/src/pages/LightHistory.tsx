import { useEffect, useMemo, useState } from 'react';
import { backOr } from '../../../shared/router';
import { colourName, cssColour } from '../../../../server/src/lightText';
import { api, type LightEvent } from '../api';
import { showError, useStore } from '../store';
import { clock, dayName } from '../time';

const DAY = 86_400_000;

type Segment = { from: number; to: number; kind: 'on' | 'off' | 'gone' | 'unknown'; colour?: string };

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const nextDay = (t: number) => {
  const d = new Date(t);
  d.setDate(d.getDate() + 1);
  return startOfDay(d.getTime());
};

function what(e: LightEvent) {
  if (e.kind === 'unwatched') return 'Not watched (the home helper was offline)';
  if (e.kind === 'unreachable') return 'Not answering (switched off at the wall?)';
  if (!e.state) return 'Unknown';
  return e.state.on ? `On · ${e.state.brightness}% · ${colourName(e.state)}` : 'Off';
}

function who(e: LightEvent, prev: LightEvent | undefined) {
  if (e.kind !== 'state') return '';
  if (e.cause === 'wake') return `wake light${e.childName ? ` for ${e.childName}` : ''}`;
  if (e.cause === 'app') return e.byName ?? 'in the apps';
  // The first reading after a gap isn't a change anyone made just then.
  if (!prev || prev.kind !== 'state') return '';
  return 'Tapo app, schedule or switch';
}

function segmentOf(e: LightEvent | null): Omit<Segment, 'from' | 'to'> {
  if (!e || e.kind === 'unwatched') return { kind: 'unknown' };
  if (e.kind === 'unreachable' || !e.state) return { kind: 'gone' };
  return e.state.on ? { kind: 'on', colour: cssColour(e.state) } : { kind: 'off' };
}

/** A light's history: a 24-hour bar per day, and the changes. */
export function LightHistory({ id }: { id: number }) {
  const light = useStore((s) => s.lights.find((l) => l.id === id));
  const [days, setDays] = useState(7);
  const [data, setData] = useState<{ events: LightEvent[]; before: LightEvent | null; from: number; to: number } | null>(null);
  // Reloaded when the light changes (a live update).
  const version = light ? `${light.seenAt}:${JSON.stringify(light.state)}:${light.watched}:${light.reachable}` : '';

  useEffect(() => {
    const to = Date.now() + 60_000;
    const from = startOfDay(Date.now() - (days - 1) * DAY);
    api.lightEvents(id, from, to).then((r) => setData({ ...r, from, to: Date.now() }), showError);
  }, [id, days, version]);

  const dayList = useMemo(() => {
    if (!data) return [];
    const { events, before, from, to } = data;
    const segments: Segment[] = [];
    let cur = segmentOf(before);
    let at = from;
    for (const e of events) {
      segments.push({ from: at, to: e.at, ...cur });
      cur = segmentOf(e);
      at = e.at;
    }
    segments.push({ from: at, to, ...cur });
    const out = [];
    for (let d = startOfDay(to); d >= from; d = startOfDay(d - DAY / 2)) {
      const end = nextDay(d);
      out.push({
        start: d,
        end,
        segments: segments
          .filter((s) => s.to > d && s.from < end && s.to > s.from)
          .map((s) => ({ ...s, from: Math.max(s.from, d), to: Math.min(s.to, end, to) })),
        events: events.map((e, i) => ({ e, prev: i ? events[i - 1] : (before ?? undefined) })).filter(({ e }) => e.at >= d && e.at < end).reverse(),
      });
    }
    return out;
  }, [data]);

  return (
    <>
      <header className="bar">
        <button className="icon" aria-label="Back" onClick={() => backOr('/f/devices')}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <h2>{light?.name ?? 'Light'}</h2>
      </header>
      <main className="content">
        {!light ? (
          <p className="hint">This light is gone.</p>
        ) : (
          <>
            <div className="legend small muted">
              <span><i className="key on" /> on (in its colour)</span>
              <span><i className="key off" /> off</span>
              <span><i className="key gone" /> not answering</span>
              <span><i className="key unknown" /> not watched</span>
            </div>
            {dayList.map((d) => (
              <section key={d.start} className="day">
                <h3 className="section">{dayName(d.start)}</h3>
                <div className="timeline" aria-hidden>
                  {d.segments.map((s, i) => (
                    <span
                      key={i}
                      className={`seg ${s.kind}`}
                      style={{
                        left: `${((s.from - d.start) / (d.end - d.start)) * 100}%`,
                        width: `${((s.to - s.from) / (d.end - d.start)) * 100}%`,
                        ...(s.colour && { background: s.colour }),
                      }}
                    />
                  ))}
                </div>
                <div className="hours small muted">
                  <span>0</span>
                  <span>6</span>
                  <span>12</span>
                  <span>18</span>
                  <span>24</span>
                </div>
                {d.events.length > 0 && (
                  <ul className="events">
                    {d.events.map(({ e, prev }) => (
                      <li key={e.id}>
                        <span className="time">{clock(e.at)}</span>
                        <span className={`swatch-dot ${segmentOf(e).kind}`} style={e.state?.on ? { background: cssColour(e.state) } : undefined} />
                        <span className="what">
                          {what(e)}
                          {who(e, prev) && <small className="muted"> · {who(e, prev)}</small>}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
            {days < 30 && (
              <button className="ghost accent" onClick={() => setDays(30)}>
                Show 30 days
              </button>
            )}
          </>
        )}
      </main>
    </>
  );
}
