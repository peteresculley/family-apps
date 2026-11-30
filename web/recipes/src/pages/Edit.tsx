import { useState } from 'react';
import { slugify } from '../../../../server/src/recipeText';
import { backOr, navigate } from '../../../shared/router';
import type { Ingredient, RecipeFields, Step } from '../api';
import { createRecipe, saveRecipe, showToast, useStore } from '../store';

// The editor, for small fixes and notes by hand. (Most recipes are written and changed by an AI assistant.)
// Steps show an ingredient's amount where they say {{key}}; each ingredient shows its key.

interface Row extends Omit<Ingredient, 'amount' | 'key'> {
  /** Kept for ingredients that exist; new ones get one from their name. */
  key: string | null;
  amount: string;
}
interface StepRow extends Omit<Step, 'durationMin'> {
  durationMin: string;
}

const keyOf = (r: Row) => r.key ?? slugify(r.name);
const emptyRow = (): Row => ({ key: null, name: '', amount: '', unit: '', note: '', scalable: true, group: '' });
const emptyStep = (): StepRow => ({ text: '', durationMin: '', passive: false });

export function Edit({ id }: { id: number | null }) {
  const recipe = useStore((s) => (id === null ? undefined : s.recipes.find((r) => r.id === id)));
  const [title, setTitle] = useState(recipe?.title ?? '');
  const [description, setDescription] = useState(recipe?.description ?? '');
  const [servings, setServings] = useState(String(recipe?.servings ?? 4));
  const [prep, setPrep] = useState(recipe?.prepMin?.toString() ?? '');
  const [cook, setCook] = useState(recipe?.cookMin?.toString() ?? '');
  const [tags, setTags] = useState(recipe?.tags.join(', ') ?? '');
  const [notes, setNotes] = useState(recipe?.notes ?? '');
  const [rows, setRows] = useState<Row[]>(() =>
    recipe ? recipe.ingredients.map((i) => ({ ...i, amount: i.amount === null ? '' : String(i.amount) })) : [emptyRow()],
  );
  const [steps, setSteps] = useState<StepRow[]>(() =>
    recipe ? recipe.steps.map((s) => ({ ...s, durationMin: s.durationMin === null ? '' : String(s.durationMin) })) : [emptyStep()],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (id !== null && !recipe) return <p className="empty muted">This recipe isn't here (any more).</p>;

  const cancel = () => backOr(id === null ? '/r/' : `/r/${id}`);
  const setRow = (n: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, i) => (i === n ? { ...r, ...patch } : r)));
  const setStep = (n: number, patch: Partial<StepRow>) => setSteps((ss) => ss.map((s, i) => (i === n ? { ...s, ...patch } : s)));
  const moveStep = (n: number, d: -1 | 1) =>
    setSteps((ss) => {
      const out = [...ss];
      [out[n], out[n + d]] = [out[n + d], out[n]];
      return out;
    });

  async function save() {
    const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));
    const fields: RecipeFields = {
      title,
      description,
      servings: Number(servings),
      prepMin: num(prep),
      cookMin: num(cook),
      tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      notes,
      ingredients: rows
        .filter((r) => r.name.trim())
        .map((r) => ({ ...r, key: keyOf(r), amount: num(r.amount) })),
      steps: steps.filter((s) => s.text.trim()).map((s) => ({ ...s, durationMin: num(s.durationMin) })),
    };
    setSaving(true);
    setError('');
    try {
      const saved = id === null ? await createRecipe(fields) : await saveRecipe(id, fields);
      if (id === null) navigate(`/r/${saved.id}`, true);
      else {
        showToast('Saved');
        backOr(`/r/${id}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
      setSaving(false);
    }
  }

  return (
    <div className="page edit">
      <header className="bar">
        <button className="ghost" onClick={cancel}>
          Cancel
        </button>
        <h2>{id === null ? 'New recipe' : 'Edit'}</h2>
        <button className="primary" onClick={save} disabled={saving || !title.trim()}>
          Save
        </button>
      </header>
      <div className="form">
        {error && <p className="error">{error}</p>}
        <label>
          Title
          <input className="text-input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Description
          <textarea className="text-input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <div className="row3">
          <label>
            Servings
            <input className="text-input" inputMode="numeric" value={servings} onChange={(e) => setServings(e.target.value)} />
          </label>
          <label>
            Prep (min)
            <input className="text-input" inputMode="numeric" value={prep} onChange={(e) => setPrep(e.target.value)} />
          </label>
          <label>
            Cook (min)
            <input className="text-input" inputMode="numeric" value={cook} onChange={(e) => setCook(e.target.value)} />
          </label>
        </div>
        <label>
          Tags (comma separated)
          <input className="text-input" value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>

        <h2>Ingredients</h2>
        <p className="muted small">Amounts are for the servings above. Write an ingredient's key in a step, like {'{{flour}}'}, to show its amount there.</p>
        {rows.map((r, n) => (
          <div key={n} className="edit-ingredient">
            <div className="ing-line">
              <input className="text-input amt" inputMode="decimal" placeholder="Amount" value={r.amount} onChange={(e) => setRow(n, { amount: e.target.value })} />
              <input className="text-input unit" placeholder="Unit" value={r.unit} onChange={(e) => setRow(n, { unit: e.target.value })} />
              <input className="text-input name" placeholder="Ingredient" value={r.name} onChange={(e) => setRow(n, { name: e.target.value })} />
              <button className="icon" aria-label="Remove ingredient" onClick={() => setRows((rs) => rs.filter((_, i) => i !== n))}>
                ×
              </button>
            </div>
            <div className="ing-line">
              <input className="text-input note" placeholder="Note (chopped, to taste …)" value={r.note} onChange={(e) => setRow(n, { note: e.target.value })} />
              <label className="check-row small">
                <input type="checkbox" checked={!r.scalable} onChange={(e) => setRow(n, { scalable: !e.target.checked })} />
                fixed
              </label>
              {r.name.trim() && <code className="key">{`{{${keyOf(r)}}}`}</code>}
            </div>
          </div>
        ))}
        <button className="ghost add" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
          + Ingredient
        </button>

        <h2>Steps</h2>
        {steps.map((s, n) => (
          <div key={n} className="edit-step">
            <div className="step-head">
              <span className="step-no">{n + 1}</span>
              <input className="text-input mins" inputMode="numeric" placeholder="min" value={s.durationMin} onChange={(e) => setStep(n, { durationMin: e.target.value })} />
              <label className="check-row small">
                <input type="checkbox" checked={s.passive} onChange={(e) => setStep(n, { passive: e.target.checked })} />
                waiting
              </label>
              <span className="spacer" />
              <button className="icon" aria-label="Move up" disabled={n === 0} onClick={() => moveStep(n, -1)}>
                ↑
              </button>
              <button className="icon" aria-label="Move down" disabled={n === steps.length - 1} onClick={() => moveStep(n, 1)}>
                ↓
              </button>
              <button className="icon" aria-label="Remove step" onClick={() => setSteps((ss) => ss.filter((_, i) => i !== n))}>
                ×
              </button>
            </div>
            <textarea className="text-input" rows={3} value={s.text} onChange={(e) => setStep(n, { text: e.target.value })} />
          </div>
        ))}
        <button className="ghost add" onClick={() => setSteps((ss) => [...ss, emptyStep()])}>
          + Step
        </button>

        <h2>Notes</h2>
        <textarea className="text-input" rows={5} placeholder="Your own notes: what you changed, how it went" value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
    </div>
  );
}
