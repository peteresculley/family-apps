import { useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { NUTRIENTS, type MealItem } from '../../../server/src/nutrition';
import { api, type Dish, type DishVersion } from './api';
import { mealsMayHaveChanged } from './store';

type Mode = 'add' | 'correct' | 'new-version';
/** An item while it is typed: numbers as text, the confidence in percent. Those left empty aren't known. */
type Draft = Record<'name' | 'amount' | 'confidence' | (typeof NUTRIENTS)[number]['key'], string>;

const draft = (i?: MealItem) =>
  ({ name: i?.name ?? '', amount: i?.amount ?? '', ...Object.fromEntries(NUTRIENTS.map(({ key }) => [key, String(i?.[key] ?? '')])), confidence: i?.confidence === undefined ? '' : String(Math.round(i.confidence * 100)) }) as Draft;
const finished = (d: Draft) =>
  ({
    name: d.name.trim(),
    amount: d.amount.trim(),
    ...Object.fromEntries(NUTRIENTS.filter(({ key }) => d[key] !== '').map(({ key }) => [key, Number(d[key])])),
    ...(d.confidence !== '' && { confidence: Number(d.confidence) / 100 }),
  }) as MealItem;

/** A new dish, a correction (which counts for every meal that had this version), or a new version (which doesn't). */
export function DishDialog({ mode, dish, version, onClose, onSaved }: { mode: Mode; dish?: Dish; version?: DishVersion; onClose: () => void; onSaved: (d: Dish) => void }) {
  const [name, setName] = useState(dish?.name ?? '');
  const [aliases, setAliases] = useState(dish?.aliases.join(', ') ?? '');
  const [notes, setNotes] = useState(dish?.notes ?? '');
  const [portion, setPortion] = useState(version?.portion ?? '');
  const [change, setChange] = useState('');
  const [items, setItems] = useState<Draft[]>(() => version?.items.map(draft) ?? [draft()]);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setItem = (n: number, key: keyof Draft, value: string) => setItems((all) => all.map((i, x) => (x === n ? { ...i, [key]: value } : i)));
  const close = () => (!touched || confirm('Leave without saving?')) && onClose();

  async function save() {
    setBusy(true);
    const content = { portion, items: items.map(finished) };
    const about = { name, aliases: aliases.split(',').map((a) => a.trim()).filter(Boolean), notes };
    try {
      const saved =
        mode === 'add'
          ? await api.addDish({ ...about, ...content })
          : mode === 'correct'
            ? await api.correctDish(dish!.id, { ...about, ...content, version: version!.version })
            : await api.newDishVersion(dish!.id, { ...content, change });
      mealsMayHaveChanged();
      onClose();
      onSaved(saved.dish);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      setBusy(false);
    }
  }

  return (
    <Dialog title={mode === 'add' ? 'Add a dish' : mode === 'correct' ? `Correct ${dish!.name}` : `New version of ${dish!.name}`} onClose={close}>
      <form
        className="dialog-form dish-form"
        onChange={() => setTouched(true)}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {mode === 'correct' && (
          <p className="fineprint">
            Changes every meal that had {dish!.versions.length > 1 ? `version ${version!.version}` : 'it'}. If you make it differently now, use New version instead.
          </p>
        )}
        {mode === 'new-version' && <p className="fineprint">How you make it from today on. Meals recorded so far keep the version they had.</p>}
        {mode === 'new-version' ? (
          <label>
            What is different
            <input className="text-input" value={change} maxLength={2000} placeholder="Lentils instead of beef" onChange={(e) => setChange(e.target.value)} />
          </label>
        ) : (
          <>
            <label>
              Name
              <input className="text-input" required value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              Other names, with commas between (optional)
              <input className="text-input" value={aliases} onChange={(e) => setAliases(e.target.value)} />
            </label>
          </>
        )}
        <label>
          One portion is
          <input className="text-input" required value={portion} maxLength={120} placeholder="1 plate (about 400 g)" onChange={(e) => setPortion(e.target.value)} />
        </label>
        {items.map((item, n) => (
          <fieldset key={n} className="camera-fields">
            <legend>In one portion: {item.name || `item ${n + 1}`}</legend>
            <label>
              Food
              <input className="text-input" required value={item.name} maxLength={120} onChange={(e) => setItem(n, 'name', e.target.value)} />
            </label>
            <label>
              Amount
              <input className="text-input" value={item.amount} maxLength={60} placeholder="150 g" onChange={(e) => setItem(n, 'amount', e.target.value)} />
            </label>
            <div className="dish-numbers">
              {NUTRIENTS.map((x) => (
                <label key={x.key}>
                  {x.label} ({x.unit})
                  <input
                    className="text-input"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={20000}
                    step="any"
                    required={!('of' in x)}
                    placeholder={'of' in x ? '?' : undefined}
                    value={item[x.key]}
                    onChange={(e) => setItem(n, x.key, e.target.value)}
                  />
                </label>
              ))}
              <label>
                Confidence (%)
                <input
                  className="text-input"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={100}
                  step={1}
                  placeholder="?"
                  value={item.confidence}
                  onChange={(e) => setItem(n, 'confidence', e.target.value)}
                />
              </label>
            </div>
            {items.length > 1 && (
              <button
                type="button"
                className="ghost danger-text"
                onClick={() => {
                  setTouched(true);
                  setItems((all) => all.filter((_, x) => x !== n));
                }}
              >
                Take out
              </button>
            )}
          </fieldset>
        ))}
        <p className="fineprint">Those with a question mark can stay empty.</p>
        <button type="button" className="ghost accent" onClick={() => setItems((all) => [...all, draft()])}>
          Add a food
        </button>
        {mode !== 'new-version' && (
          <label>
            Notes (optional)
            <textarea className="text-input" rows={3} value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
