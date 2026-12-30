import { useEffect, useMemo, useState } from 'react';
import { navigate } from '../../../shared/router';
import { addUp, averageByMeal, dailyAverage, mealTimeLabel, NUTRIENTS, type MealTotal, type Nutrition } from '../../../../server/src/nutrition';
import { api, type Meal, type MealList } from '../api';
import { mealsMayHaveChanged, showError, useStore } from '../store';

// What each of us ate, one person at a time: today at /f/meals, the days before at /f/meals/history and averages at
// /f/meals/stats. Only to look at: meals are recorded and changed by Claude or ChatGPT (worker/src/mcp.ts).

const VIEWS = [
  { path: '/f/meals', label: 'Today' },
  { path: '/f/meals/history', label: 'History' },
  { path: '/f/meals/stats', label: 'Statistics' },
];
const PERSON_KEY = 'family.mealsPerson';
const RANGE_KEY = 'family.mealsDays';
const RANGES = [7, 30, 90];
/** Days of history at a time. */
const PAGE = 14;

export function MealsPage({ path }: { path: string }) {
  const members = useStore((s) => s.members);
  const me = useStore((s) => s.me);
  const us = useMemo(() => members.filter((m) => m.relationship === 'parent' || m.relationship === 'child'), [members]);
  const [picked, setPicked] = useState(() => Number(localStorage.getItem(PERSON_KEY)));
  const person = us.find((m) => m.id === picked) ?? us.find((m) => m.userId === me?.id) ?? us[0];

  // A phone that slept through midnight, or missed a change: look again when it is looked at.
  useEffect(() => {
    const look = () => document.visibilityState === 'visible' && mealsMayHaveChanged();
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);

  if (!person)
    return (
      <main className="content">
        <p className="hint">Meals are kept for the parents and our children: add them on the Family tab.</p>
      </main>
    );
  return (
    <main className="content meals-page">
      <div className="ranges" role="group" aria-label="View">
        {VIEWS.map((v) => (
          <button key={v.path} className={v.path === path ? 'active' : ''} aria-pressed={v.path === path} onClick={() => navigate(v.path, true)}>
            {v.label}
          </button>
        ))}
      </div>
      <div className="chips" role="group" aria-label="Person">
        {us.map((m) => (
          <button
            key={m.id}
            className={m.id === person.id ? 'active' : ''}
            aria-pressed={m.id === person.id}
            onClick={() => {
              localStorage.setItem(PERSON_KEY, String(m.id));
              setPicked(m.id);
            }}
          >
            {m.name}
          </button>
        ))}
      </div>
      {path === '/f/meals/history' ? (
        <HistoryView key={person.id} memberId={person.id} />
      ) : path === '/f/meals/stats' ? (
        <StatsView key={person.id} memberId={person.id} />
      ) : (
        <TodayView key={person.id} memberId={person.id} />
      )}
    </main>
  );
}

/** Asks again whenever a meal changed. What was there stays on screen meanwhile. */
function useMeals<T>(ask: () => Promise<T>, deps: unknown[]): T | null {
  const changes = useStore((s) => s.mealChanges);
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let cancelled = false;
    ask()
      .then((d) => !cancelled && setData(d))
      .catch((e) => !cancelled && showError(e));
    return () => {
      cancelled = true;
    };
  }, [changes, ...deps]);
  return data;
}

// ---------- today ----------

function TodayView({ memberId }: { memberId: number }) {
  const list = useMeals(() => api.meals({ member: memberId }), [memberId]);
  const nextDayAt = list?.nextDayAt;
  useEffect(() => {
    if (!nextDayAt) return;
    const t = setTimeout(mealsMayHaveChanged, Math.max(1000, nextDayAt - Date.now() + 1000));
    return () => clearTimeout(t);
  }, [nextDayAt]);

  if (!list) return null;
  if (!list.meals.length) return <p className="hint">Nothing recorded today yet. Tell Claude or ChatGPT what you ate, and it shows up here.</p>;
  return (
    <>
      <section className="card">
        <Totals of={addUp(list.meals.flatMap((m) => m.items))} />
      </section>
      {list.meals.map((m) => (
        <section key={m.id} className="card meal">
          <MealHead meal={m} />
          <Items meal={m} />
        </section>
      ))}
    </>
  );
}

// ---------- history ----------

function HistoryView({ memberId }: { memberId: number }) {
  const [days, setDays] = useState(PAGE);
  const list = useMeals<MealList>(async () => {
    // By the server's date, not this phone's.
    const { today } = await api.meals({ member: memberId });
    return api.meals({ from: addDays(today, -days), to: addDays(today, -1), member: memberId });
  }, [memberId, days]);
  if (!list) return null;

  const dates = [...new Set(list.meals.map((m) => m.date))].reverse();
  return (
    <>
      {!dates.length && <p className="hint">{list.earlier ? `Nothing recorded in the last ${days} days.` : 'Nothing recorded before today yet.'}</p>}
      {dates.map((date) => {
        const meals = list.meals.filter((m) => m.date === date);
        const total = addUp(meals.flatMap((m) => m.items));
        return (
          <section key={date}>
            <div className="day-head">
              <h3>{dayLabel(date)}</h3>
              <strong>{amount(total.calories)} kcal</strong>
            </div>
            <div className="card">
              <small className="muted">{inShort(total)}</small>
              {meals.map((m) => (
                <details key={m.id} className="meal">
                  <summary>
                    <MealHead meal={m} />
                  </summary>
                  <Items meal={m} />
                </details>
              ))}
            </div>
          </section>
        );
      })}
      {list.earlier && days < 364 && (
        <button className="ghost accent" onClick={() => setDays((d) => Math.min(364, d < 56 ? d * 2 : d + 56))}>
          Show earlier days
        </button>
      )}
    </>
  );
}

// ---------- statistics ----------

function StatsView({ memberId }: { memberId: number }) {
  const [range, setRange] = useState(() => {
    const saved = Number(localStorage.getItem(RANGE_KEY));
    return RANGES.includes(saved) ? saved : 30;
  });
  const stats = useMeals(async () => {
    const { today } = await api.meals({ member: memberId });
    return { range, ...(await api.mealTotals({ from: addDays(today, 1 - range), to: today, member: memberId })) };
  }, [memberId, range]);

  return (
    <>
      <div className="ranges" role="group" aria-label="Range">
        {RANGES.map((n) => (
          <button
            key={n}
            className={n === range ? 'active' : ''}
            aria-pressed={n === range}
            onClick={() => {
              localStorage.setItem(RANGE_KEY, String(n));
              setRange(n);
            }}
          >
            {n} days
          </button>
        ))}
      </div>
      {stats && stats.range === range && <Stats totals={stats.totals} from={stats.from} today={stats.today} range={range} />}
    </>
  );
}

function Stats({ totals, from, today, range }: { totals: MealTotal[]; from: string; today: string; range: number }) {
  if (!totals.length) return <p className="hint">Nothing recorded in these {range} days.</p>;
  const over = totals.filter((t) => t.date !== today);
  const { days, average } = dailyAverage(over);
  return (
    <>
      {average ? (
        <section className="card">
          <h3>An average day</h3>
          <Totals of={average} />
          <Split of={average} />
          <small className="muted">
            Over the {days.length} {days.length === 1 ? 'day' : 'days'} with something recorded, today left out. Percentages are of the energy.
          </small>
        </section>
      ) : (
        <p className="hint">Averages start tomorrow: today isn't over yet.</p>
      )}
      <Bars totals={totals} dates={Array.from({ length: range }, (_, i) => addDays(from, i))} today={today} />
      {average && (
        <section className="card">
          <h3>By meal</h3>
          <div className="stats-scroll">
            <table className="stats">
              <thead>
                <tr>
                  <th>Average</th>
                  <th>Days</th>
                  {NUTRIENTS.map((n) => (
                    <th key={n.key}>{n.key === 'calories' ? 'kcal' : n.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {averageByMeal(over).map((m) => (
                  <tr key={m.meal}>
                    <td>{mealTimeLabel(m.meal)}</td>
                    <td>{m.days}</td>
                    {NUTRIENTS.map((n) => (
                      <td key={n.key}>{amount(m.average[n.key])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

/** Calories per day. A tap (or the mouse) on a day tells what it came to. */
function Bars({ totals, dates, today }: { totals: MealTotal[]; dates: string[]; today: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  const byDate = new Map(dailyAverage(totals).days.map((d) => [d.date, d.nutrition]));
  const most = Math.max(1, ...[...byDate.values()].map((n) => n.calories));
  const one = picked === null ? undefined : byDate.get(picked);
  return (
    <section className="card">
      <h3>Calories per day</h3>
      <div className={`bars ${picked ? 'picked' : ''}`} onMouseLeave={() => setPicked(null)}>
        {dates.map((d) => {
          const kcal = byDate.get(d)?.calories;
          return (
            <button
              key={d}
              className={`${d === picked ? 'active' : ''} ${d === today ? 'unfinished' : ''}`}
              aria-label={`${dayLabel(d)}: ${kcal === undefined ? 'nothing recorded' : `${amount(kcal)} kcal`}`}
              onMouseEnter={() => setPicked(d)}
              onFocus={() => setPicked(d)}
              onClick={() => setPicked(d)}
            >
              {kcal !== undefined && <span style={{ height: `${(kcal / most) * 100}%` }} />}
            </button>
          );
        })}
      </div>
      <div className="bars-dates muted small">
        <span>{dayLabel(dates[0])}</span>
        <span>Today</span>
      </div>
      <p className="bars-note">
        {picked === null ? (
          <span className="muted">Highest: {amount(most)} kcal. Tap a day to see it.</span>
        ) : (
          <>
            <strong>
              {dayLabel(picked)}: {one ? `${amount(one.calories)} kcal` : 'nothing recorded'}
            </strong>{' '}
            {one && <span className="muted">{inShort(one)}</span>}
          </>
        )}
      </p>
    </section>
  );
}

/** Where the energy comes from: 4 kcal per gram of protein and carbohydrates, 9 of fat. */
function Split({ of: n }: { of: Nutrition }) {
  const parts = [
    { label: 'Protein', kcal: n.protein * 4, color: 'var(--protein)' },
    { label: 'Carbs', kcal: n.carbs * 4, color: 'var(--carbs)' },
    { label: 'Fat', kcal: n.fat * 9, color: 'var(--fat)' },
  ];
  const all = parts.reduce((sum, p) => sum + p.kcal, 0);
  if (!all) return null;
  return (
    <>
      <div className="split" aria-hidden="true">
        {parts.map((p) => p.kcal > 0 && <span key={p.label} style={{ flex: p.kcal, background: p.color }} />)}
      </div>
      <p className="split-key">
        {parts.map((p) => (
          <span key={p.label}>
            <i style={{ background: p.color }} />
            {p.label} {Math.round((p.kcal / all) * 100)}%
          </span>
        ))}
      </p>
    </>
  );
}

// ---------- shared ----------

function Totals({ of: n }: { of: Nutrition }) {
  return (
    <>
      <div className="kcal-big">
        <strong>{amount(n.calories)}</strong>
        <span className="muted">kcal</span>
      </div>
      <dl className="nutrients">
        {NUTRIENTS.filter((x) => x.key !== 'calories').map((x) => (
          <div key={x.key}>
            <dt>{x.label}</dt>
            <dd>{amount(n[x.key])} g</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function MealHead({ meal }: { meal: Meal }) {
  return (
    <>
      <div className="meal-head">
        <span className="meal-kind">{mealTimeLabel(meal.meal)}</span>
        <strong>{amount(addUp(meal.items).calories)} kcal</strong>
      </div>
      <p className="meal-description">{meal.description}</p>
    </>
  );
}

const Items = ({ meal }: { meal: Meal }) => (
  <ul className="meal-items">
    {meal.items.map((i, n) => (
      <li key={n}>
        <div className="meal-item-line">
          <span>
            {i.name} {i.amount && <span className="muted">{i.amount}</span>}
          </span>
          <span>{amount(i.calories)} kcal</span>
        </div>
        <small className="muted">{inShort(i)}</small>
      </li>
    ))}
  </ul>
);

/** Whole numbers, but tenths for small amounts. */
const amount = (n: number) => (n < 10 ? Math.round(n * 10) / 10 : Math.round(n)).toLocaleString();

const inShort = (n: Nutrition) =>
  NUTRIENTS.filter((x) => x.key !== 'calories')
    .map((x) => `${x.label}\u00a0${amount(n[x.key])}\u00a0g`)
    .join(' · ');

const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10);

const dayLabel = (d: string) => new Date(`${d}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
