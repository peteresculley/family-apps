import { useState } from 'react';
import { backOr, navigate } from '../../../shared/router';
import { api, type Dish, type DishVersion } from '../api';
import { DishDialog } from '../DishDialog';
import { amount, dayLabel, ItemList, Totals, useMeals } from '../meals';
import { showError } from '../store';

// The catalog of dishes we have again and again (worker/src/dishes.ts), at /f/meals/catalog, and one of them at /f/meals/catalog/<id>.
// Mostly kept by Claude or ChatGPT, but it can be changed here too.

export function CatalogView() {
  const dishes = useMeals(async () => (await api.dishes()).dishes, []);
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  if (!dishes) return null;

  const q = search.trim().toLowerCase();
  const found = dishes.filter((d) => [d.name, ...d.aliases].some((n) => n.toLowerCase().includes(q)));
  return (
    <>
      {dishes.length > 7 && (
        <input className="text-input catalog-search" type="search" placeholder="Search" aria-label="Search the catalog" value={search} onChange={(e) => setSearch(e.target.value)} />
      )}
      {!dishes.length && <p className="hint">Dishes you have again and again go here, so that a meal can just refer to them. Claude and ChatGPT add them as they come up.</p>}
      {dishes.length > 0 && !found.length && <p className="hint">Nothing called that.</p>}
      <ul className="rows">
        {found.map((d) => (
          <li key={d.id}>
            <button className="row" onClick={() => navigate(`/f/meals/catalog/${d.id}`)}>
              <span className="row-text">
                <strong>{d.name}</strong>
                <small className="muted">{[d.versions[0].portion, had(d)].join(' · ')}</small>
              </span>
              <span className="dish-kcal">{amount(d.versions[0].nutrition.calories)} kcal</span>
            </button>
          </li>
        ))}
      </ul>
      <button className="ghost accent add" onClick={() => setAdding(true)}>
        Add a dish
      </button>
      {adding && <DishDialog mode="add" onClose={() => setAdding(false)} onSaved={(d) => navigate(`/f/meals/catalog/${d.id}`)} />}
    </>
  );
}

export function DishView({ id }: { id: number }) {
  const dish = useMeals(async () => (await api.dish(id)).dish, [id]);
  const [picked, setPicked] = useState<number | null>(null);
  const [dialog, setDialog] = useState<'correct' | 'new-version' | null>(null);
  const toCatalog = () => backOr('/f/meals/catalog');
  const backButton = (
    <button className="ghost accent" onClick={toCatalog}>
      ‹ Back
    </button>
  );
  if (!dish) return backButton;

  const newest = dish.versions[0];
  const v = dish.versions.find((x) => x.version === picked) ?? newest;
  const remove = async (f: () => Promise<unknown>, then: () => void) => {
    try {
      await f();
      then();
    } catch (e) {
      showError(e);
    }
  };
  return (
    <>
      {backButton}
      <h2 className="dish-name">{dish.name}</h2>
      {dish.aliases.length > 0 && <p className="muted small dish-line">Also: {dish.aliases.join(', ')}</p>}
      {dish.removed && <p className="muted small dish-line">No longer in the catalog; older meals still have it.</p>}
      {dish.versions.length > 1 && (
        <div className="chips" role="group" aria-label="Version">
          {dish.versions.map((x) => (
            <button key={x.version} className={x === v ? 'active' : ''} aria-pressed={x === v} onClick={() => setPicked(x.version)}>
              {x === newest ? `Version ${x.version} (now)` : `Version ${x.version}`}
            </button>
          ))}
        </div>
      )}
      <section className="card">
        <p className="dish-portion">One portion: {v.portion}</p>
        <Totals of={v.nutrition} />
        <small className="muted dish-used">{[v.since && `Made this way since ${dayLabel(v.since)}`, had(v)].filter(Boolean).join(' · ')}</small>
        {v.change && <p className="dish-text">What changed: {v.change}</p>}
      </section>
      <section className="card">
        <h3>In one portion</h3>
        <ItemList items={v.items} />
      </section>
      {dish.notes && (
        <section className="card">
          <h3>Notes</h3>
          <p className="dish-text">{dish.notes}</p>
        </section>
      )}
      <div className="buttons-row">
        <button className="ghost accent" onClick={() => setDialog('correct')}>
          Correct
        </button>
        {!dish.removed && (
          <button className="ghost accent" onClick={() => setDialog('new-version')}>
            New version
          </button>
        )}
        {dish.versions.length > 1 && !v.times && (
          <button
            className="ghost danger-text"
            onClick={() => confirm(`Delete version ${v.version} of ${dish.name}?`) && void remove(() => api.removeDishVersion(dish.id, v.version), () => setPicked(null))}
          >
            Delete version {v.version}
          </button>
        )}
        {!dish.removed && (
          <button
            className="ghost danger-text"
            onClick={() =>
              confirm(dish.times ? `Remove ${dish.name} from the catalog? Meals that had it keep it.` : `Delete ${dish.name}? This cannot be undone.`) &&
              void remove(() => api.removeDish(dish.id), toCatalog)
            }
          >
            Remove
          </button>
        )}
      </div>
      {dialog && <DishDialog mode={dialog} dish={dish} version={dialog === 'correct' ? v : newest} onClose={() => setDialog(null)} onSaved={() => dialog === 'new-version' && setPicked(null)} />}
    </>
  );
}

const had = (d: Dish | DishVersion) => (d.lastDate ? `had ${d.times === 1 ? 'once' : `${d.times} times`}, last ${dayLabel(d.lastDate)}` : 'not had yet');
