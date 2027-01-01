import { useEffect, useState } from 'react';
import { navigate } from '../../shared/router';
import { NUTRIENTS, type MealItem, type Nutrition } from '../../../server/src/nutrition';
import { showError, useStore } from './store';

// What the Meals pages and the catalog of dishes share.

/** Asks again whenever a meal changed. What was there stays on screen meanwhile. */
export function useMeals<T>(ask: () => Promise<T>, deps: unknown[]): T | null {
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

export function Totals({ of: n }: { of: Nutrition }) {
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

/** Foods with their numbers, most calories first; those from the catalog are links to it, but not kept apart. */
export const ItemList = ({ items }: { items: MealItem[] }) => (
  <ul className="meal-items">
    {[...items].sort((a, b) => b.calories - a.calories).map((i, n) => (
      <li key={n}>
        <div className="meal-item-line">
          <span>
            {i.dish ? (
              <button className="dish-link" onClick={() => navigate(`/f/meals/catalog/${i.dish!.id}`)}>
                {i.name}
              </button>
            ) : (
              i.name
            )}{' '}
            {i.amount && <span className="muted">{i.amount}</span>}
          </span>
          <span>{amount(i.calories)} kcal</span>
        </div>
        <small className="muted">{inShort(i)}</small>
      </li>
    ))}
  </ul>
);

/** Whole numbers, but tenths for small amounts. */
export const amount = (n: number) => (n < 10 ? Math.round(n * 10) / 10 : Math.round(n)).toLocaleString();

export const inShort = (n: Nutrition) =>
  NUTRIENTS.filter((x) => x.key !== 'calories')
    .map((x) => `${x.label}\u00a0${amount(n[x.key])}\u00a0g`)
    .join(' · ');

export const dayLabel = (d: string) => new Date(`${d}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
