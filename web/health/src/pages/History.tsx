import { useEffect, useState } from 'react';
import { api, type History, type HistoryItem } from '../api';
import { counted, dayLabel, onList, percent, tally, weekday } from '../stats';
import { showError, useStore } from '../store';

const RANGES = [7, 30, 90];
const RANGE_KEY = 'health.historyDays';

/** How everyone kept up with their daily list: per person a calendar of the days, per item its rate and streaks. */
export function HistoryPage() {
  const members = useStore((s) => s.members);
  const me = useStore((s) => s.me);
  const changes = useStore((s) => s.changes);
  const today = useStore((s) => s.daily?.today);
  const [range, setRange] = useState(() => {
    const saved = Number(localStorage.getItem(RANGE_KEY));
    return RANGES.includes(saved) ? saved : 30;
  });
  const [history, setHistory] = useState<History | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .history(range)
      .then((h) => !cancelled && setHistory(h))
      .catch((e) => !cancelled && showError(e));
    return () => {
      cancelled = true;
    };
  }, [range, changes, today]);

  const pick = (n: number) => {
    localStorage.setItem(RANGE_KEY, String(n));
    setRange(n);
  };
  const order = [...members].sort((a, b) => Number(b.userId === me?.id) - Number(a.userId === me?.id));

  return (
    <main className="content">
      <div className="ranges" role="group" aria-label="Range">
        {RANGES.map((n) => (
          <button key={n} className={n === range ? 'active' : ''} onClick={() => pick(n)}>
            {n} days
          </button>
        ))}
      </div>
      {history && history.days.length === range && (
        <>
          {history.items.length === 0 && <p className="hint">Nothing yet: check things off on the Daily tab and how it went shows up here.</p>}
          {order.map((m) => {
            const items = history.items.filter((i) => i.memberId === m.id);
            if (!items.length) return null;
            const all = percent(tally(items, history.days, history.today));
            return (
              <section key={m.id} className="card">
                <div className="card-head">
                  <h3>{m.name}</h3>
                  <span className="big">{all === null ? '–' : `${all}%`}</span>
                </div>
                <Calendar items={items} history={history} />
                <ul className="stats">
                  {items.map((i) => (
                    <ItemStats key={i.id} item={i} history={history} />
                  ))}
                </ul>
              </section>
            );
          })}
          <p className="fineprint">Today counts once it's checked off. Days before something was added, or after it was removed, don't count.</p>
        </>
      )}
    </main>
  );
}

/** The range by week (Monday first), each day coloured by how much of the person's list was done. */
function Calendar({ items, history }: { items: HistoryItem[]; history: History }) {
  const { days, today } = history;
  const blanks = weekday(days[0]);
  return (
    <div className="calendar">
      {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
        <span key={i} className="weekday">
          {d}
        </span>
      ))}
      {Array.from({ length: blanks }, (_, i) => (
        <span key={`b${i}`} />
      ))}
      {days.map((d) => {
        const listed = items.filter((i) => onList(i, d));
        const done = listed.filter((i) => i.doneDates.includes(d)).length;
        const share = listed.length ? done / listed.length : null;
        const cls = share === null ? 'none' : share === 1 ? 'full' : d === today ? 'open' : share === 0 ? 'zero' : 'part';
        return (
          <span
            key={d}
            className={`cal-day ${cls}`}
            style={cls === 'part' || (cls === 'open' && done) ? { ['--share' as string]: `${Math.round(share! * 100)}%` } : undefined}
            title={`${dayLabel(d)}: ${listed.length ? `${done} of ${listed.length}` : 'nothing on the list'}`}
          />
        );
      })}
    </div>
  );
}

function ItemStats({ item: i, history }: { item: HistoryItem; history: History }) {
  const days = counted(i, history.days, history.today);
  const done = days.filter((d) => i.doneDates.includes(d)).length;
  const rate = percent({ done, total: days.length });
  return (
    <li>
      <div className="stat-line">
        <strong>{i.name}</strong>
        <span>{rate === null ? '–' : `${rate}%`}</span>
      </div>
      <div className="bar-track">
        <div className="bar-fill" style={{ width: `${rate ?? 0}%` }} />
      </div>
      <small className="muted">
        {[
          `${done} of ${days.length} ${days.length === 1 ? 'day' : 'days'}`,
          i.until !== null ? `removed after ${dayLabel(i.until)}` : i.streak > 0 && `${i.streak}-day streak`,
          i.bestStreak > 1 && `best ${i.bestStreak} days`,
        ]
          .filter(Boolean)
          .join(' · ')}
      </small>
    </li>
  );
}
