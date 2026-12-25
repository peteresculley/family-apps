import { useEffect, useState } from 'react';
import { api, type DailyEvent } from '../api';
import { CheckRow } from '../CheckRow';
import { ItemDialog } from '../ItemDialog';
import { weekday } from '../stats';
import { showError, toggleEvent, useStore } from '../store';
import { defaultMember } from './Daily';

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** YYYY-MM, `n` months later. */
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

/** The weeks (Monday first) that a month is in, with the days of the months around it that fill them up. */
function monthDays(month: string) {
  const first = `${month}-01`;
  const start = addDays(first, -weekday(first));
  const last = addDays(`${addMonths(month, 1)}-01`, -1);
  const count = weekday(first) + Number(last.slice(8)) + (6 - weekday(last));
  return Array.from({ length: count }, (_, i) => addDays(start, i));
}

const format = (date: string, o: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00`).toLocaleDateString(undefined, o);

/** A month of things to do on one day; the day picked is listed below it. */
export function CalendarPage() {
  const today = useStore((s) => s.daily?.today);
  const members = useStore((s) => s.members);
  const me = useStore((s) => s.me);
  const changes = useStore((s) => s.changes);
  const [picked, setPicked] = useState<string | null>(null);
  const [shownMonth, setMonth] = useState<string | null>(null);
  const [events, setEvents] = useState<DailyEvent[]>([]);
  const [editing, setEditing] = useState<{ item: DailyEvent | null; memberId: number | null; date: string } | null>(null);

  // Until something else is picked, today, also after midnight.
  const day = picked ?? today ?? '';
  const month = shownMonth ?? day.slice(0, 7);

  useEffect(() => {
    if (!month) return;
    let cancelled = false;
    const days = monthDays(month);
    api
      .events(days[0], days[days.length - 1])
      .then((r) => !cancelled && setEvents(r.events))
      .catch((e) => !cancelled && showError(e));
    return () => {
      cancelled = true;
    };
  }, [month, changes]);

  if (!today) return null;

  const pick = (d: string) => {
    setPicked(d);
    setMonth(d.slice(0, 7));
  };
  // Another month: its first day, or today in this one.
  const turn = (n: number) => {
    const m = addMonths(month, n);
    pick(m === today.slice(0, 7) ? today : `${m}-01`);
  };
  const order = [...members].sort((a, b) => Number(b.userId === me?.id) - Number(a.userId === me?.id));
  const groups = order.map((m) => ({ member: m, events: events.filter((e) => e.date === day && e.memberId === m.id) })).filter((g) => g.events.length);

  return (
    <main className="content">
      <div className="month-head">
        <button className="icon" aria-label="Previous month" onClick={() => turn(-1)}>
          <Chevron d="m15 5-7 7 7 7" />
        </button>
        <h2>{format(`${month}-01`, { month: 'long', year: 'numeric' })}</h2>
        <button className="icon" aria-label="Next month" onClick={() => turn(1)}>
          <Chevron d="m9 5 7 7-7 7" />
        </button>
      </div>
      <div className="month">
        {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
          <span key={i} className="weekday">
            {d}
          </span>
        ))}
        {monthDays(month).map((d) => {
          const on = events.filter((e) => e.date === d);
          const cls = [d === day && 'picked', d === today && 'is-today', d.slice(0, 7) !== month && 'other'].filter(Boolean).join(' ');
          const label = format(d, { weekday: 'long', day: 'numeric', month: 'long' });
          return (
            <button key={d} className={`month-day ${cls}`} aria-label={on.length ? `${label}, ${on.length} to do` : label} aria-pressed={d === day} onClick={() => pick(d)}>
              <span className="num">{Number(d.slice(8))}</span>
              <span className="marks">
                {on.slice(0, 4).map((e) => (
                  <span key={e.id} className={`mark ${e.done ? 'done' : ''}`} />
                ))}
              </span>
            </button>
          );
        })}
      </div>

      <p className="today">
        {format(day, { weekday: 'long', day: 'numeric', month: 'long' })}
        {day === today && ' (today)'}
      </p>
      {members.length === 0 ? (
        <p className="hint">
          Add the family in the <a href="/f/people">Family app</a> first.
        </p>
      ) : (
        groups.length === 0 && <p className="hint">Nothing planned. What you add here is on the Today list on this day only.</p>
      )}
      {groups.map(({ member, events }) => (
        <section key={member.id}>
          <h3 className="section">{member.name}</h3>
          <ul className="rows">
            {events.map((e) => (
              <CheckRow
                key={e.id}
                item={e}
                date={e.date}
                note={day < today ? 'Not done' : day === today ? 'Not yet' : 'Planned'}
                onToggle={() => void toggleEvent(e)}
                onEdit={() => setEditing({ item: e, memberId: e.memberId, date: e.date })}
              />
            ))}
          </ul>
        </section>
      ))}
      {members.length > 0 && (
        <button className="primary add" onClick={() => setEditing({ item: null, memberId: defaultMember(members, me?.id), date: day })}>
          Add on {format(day, { weekday: 'short', day: 'numeric', month: 'short' })}
        </button>
      )}
      {editing && <ItemDialog {...editing} onClose={() => setEditing(null)} />}
    </main>
  );
}

const Chevron = ({ d }: { d: string }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
