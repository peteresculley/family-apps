import { Fragment, useEffect, useState } from 'react';
import { navigate } from '../../shared/router';
import { MAINS, partsOf, type MealItem, type Nutrition, type PartKey } from '../../../server/src/nutrition';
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

const GRAMS = MAINS.filter((x) => x.key !== 'calories');

export function Totals({ of: n }: { of: Nutrition }) {
  return (
    <>
      <div className="kcal-big">
        <strong>{amount(n.calories)}</strong>
        <span className="muted">kcal</span>
      </div>
      {/* As on a nutrition label: the parts under what they are a part of. */}
      <dl className="nutrients">
        {GRAMS.map((x) => (
          <Fragment key={x.key}>
            <div>
              <dt>{x.label}</dt>
              <dd>{amount(n[x.key])} g</dd>
            </div>
            {partsOf(x.key).map((p) => (
              <div key={p.key} className="part">
                <dt>{p.label}</dt>
                <dd>{partAmount(n, p.key) ?? 'not known'}</dd>
              </div>
            ))}
          </Fragment>
        ))}
        {n.confidence !== undefined && (
          <div className="confidence">
            <dt>Confidence in these estimates</dt>
            <dd>{percent(n.confidence)}</dd>
          </div>
        )}
      </dl>
      {n.partial && <small className="muted nutrients-note">≥ not known for every food, so it is more than this.</small>}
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
        <small className="muted">
          {inShort(i)}
          {i.confidence !== undefined && ` · ${percent(i.confidence)}\u00a0confidence`}
        </small>
      </li>
    ))}
  </ul>
);

/** Whole numbers, but tenths for small amounts. */
export const amount = (n: number) => (n < 10 ? Math.round(n * 10) / 10 : Math.round(n)).toLocaleString();

export const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;

/** "12 g", "≥ 12 g" when it isn't known for everything in it, or null when it isn't known at all. */
export const partAmount = (n: Nutrition, key: PartKey) => (n[key] === undefined ? null : `${n.partial?.includes(key) ? '≥\u00a0' : ''}${amount(n[key])}\u00a0g`);

/** "Fat 12 g (4 g saturated) · Carbs …" */
export const inShort = (n: Nutrition) =>
  GRAMS.map((x) => {
    const parts = n[x.key] > 0 ? partsOf(x.key).flatMap((p) => (n[p.key] === undefined ? [] : [`${partAmount(n, p.key)}\u00a0${p.part}`])) : [];
    return `${x.label}\u00a0${amount(n[x.key])}\u00a0g${parts.length ? ` (${parts.join(', ')})` : ''}`;
  }).join(' · ');

export const dayLabel = (d: string) => new Date(`${d}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
