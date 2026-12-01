import { useEffect, useRef, useState } from 'react';
import { ingredientLine, amountText } from '../../../../server/src/recipeText';
import { Dialog } from '../../../shared/Dialog';
import { Menu } from '../../../shared/Menu';
import { back, navigate } from '../../../shared/router';
import { api, type Recipe, type RecipeVersion } from '../api';
import { Picture, StepText, timeText } from '../parts';
import { addToShopping, deleteRecipe, removePicture, restoreVersion, servingsFor, setPicture, setServings, useStore } from '../store';

export function RecipeView({ id }: { id: number }) {
  const recipe = useStore((s) => s.recipes.find((r) => r.id === id));
  const servings = useStore((s) => (recipe ? servingsFor(s, recipe) : 0));
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  const [dialog, setDialog] = useState<'shopping' | 'history' | null>(null);
  const file = useRef<HTMLInputElement>(null);

  // Braces matter: newer Chrome's scrollTo returns a Promise, which React would take as the cleanup and crash on.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [id]);

  if (!recipe) {
    return (
      <div className="page">
        <header className="bar">
          <BackButton />
        </header>
        <p className="empty muted">This recipe isn't here (any more).</p>
      </div>
    );
  }

  const ratio = servings / recipe.servings;
  const who = (uid: number | null) => (uid === me?.id ? 'you' : (people.find((p) => p.id === uid)?.displayName ?? 'someone'));
  const groups = [...new Set(recipe.ingredients.map((i) => i.group))];
  const meta = [timeText(recipe), `Added by ${who(recipe.addedBy)}`].filter(Boolean).join(' · ');

  return (
    <div className="page recipe">
      <div className="hero">
        <Picture recipe={recipe} className="hero-picture" />
        <div className="hero-bar">
          <BackButton />
          <Menu
            items={[
              { label: 'Edit', onClick: () => navigate(`/r/${id}/edit`) },
              { label: recipe.image ? 'Change picture' : 'Add picture', onClick: () => file.current?.click() },
              ...(recipe.image ? [{ label: 'Remove picture', onClick: () => confirm('Remove the picture?') && void removePicture(id) }] : []),
              { label: 'History', onClick: () => setDialog('history') },
              {
                label: 'Delete recipe',
                danger: true,
                onClick: async () => {
                  if (confirm(`Delete "${recipe.title}" for everyone? This can't be undone.`) && (await deleteRecipe(id))) navigate('/r/', true);
                },
              },
            ]}
          />
        </div>
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void setPicture(id, f);
          }}
        />
      </div>

      <div className="content">
        <h1>{recipe.title}</h1>
        {recipe.description && <p className="description">{recipe.description}</p>}
        <p className="meta">{meta}</p>

        <div className="actions">
          <button className="primary" onClick={() => navigate(`/r/${id}/cook`)} disabled={!recipe.steps.length}>
            Cook
          </button>
          <button className="secondary" onClick={() => setDialog('shopping')} disabled={!recipe.ingredients.length}>
            Add to shopping list
          </button>
        </div>

        <div className="section-head">
          <h2>Ingredients</h2>
          <div className="servings" aria-label="Servings">
            <button className="icon" aria-label="Fewer servings" onClick={() => setServings(id, servings - 1)} disabled={servings <= 1}>
              −
            </button>
            <span>
              {servings} {servings === 1 ? 'serving' : 'servings'}
            </span>
            <button className="icon" aria-label="More servings" onClick={() => setServings(id, servings + 1)}>
              +
            </button>
          </div>
        </div>
        {groups.map((g) => (
          <div key={g}>
            {g && <h3>{g}</h3>}
            <ul className="ingredients">
              {recipe.ingredients
                .filter((i) => i.group === g)
                .map((i) => {
                  const amount = amountText(i.amount, i.unit, ratio, i.scalable);
                  return (
                    <li key={i.key}>
                      {amount && <strong>{amount}</strong>} {i.name}
                      {i.note && <span className="muted">, {i.note}</span>}
                    </li>
                  );
                })}
            </ul>
          </div>
        ))}

        <h2>Steps</h2>
        <ol className="steps">
          {recipe.steps.map((s, n) => (
            <li key={n}>
              <StepText text={s.text} ingredients={recipe.ingredients} ratio={ratio} />
              {s.durationMin ? (
                <span className="step-time">
                  {s.durationMin} min{s.passive ? ' · waiting' : ''}
                </span>
              ) : null}
            </li>
          ))}
        </ol>

        {recipe.notes && (
          <>
            <h2>Notes</h2>
            <p className="notes">{recipe.notes}</p>
          </>
        )}
      </div>

      {dialog === 'shopping' && <ShoppingDialog recipe={recipe} servings={servings} onClose={() => setDialog(null)} />}
      {dialog === 'history' && <HistoryDialog recipe={recipe} who={who} onClose={() => setDialog(null)} />}
    </div>
  );
}

function BackButton() {
  return (
    <button className="icon back-button" aria-label="Back" onClick={back}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M15 5l-7 7 7 7" />
      </svg>
    </button>
  );
}

/** Pick what to buy; things like "salt, to taste" start unticked. */
function ShoppingDialog({ recipe, servings, onClose }: { recipe: Recipe; servings: number; onClose: () => void }) {
  const ratio = servings / recipe.servings;
  const [keys, setKeys] = useState(() => new Set(recipe.ingredients.filter((i) => i.amount !== null && i.scalable).map((i) => i.key)));
  const toggle = (k: string) =>
    setKeys((s) => {
      const n = new Set(s);
      if (!n.delete(k)) n.add(k);
      return n;
    });
  return (
    <Dialog title={`Shopping for ${servings}`} onClose={onClose}>
      <p className="muted small">Untick what you already have.</p>
      <div className="pick-list">
        {recipe.ingredients.map((i) => (
          <label key={i.key} className="check-row">
            <input type="checkbox" checked={keys.has(i.key)} onChange={() => toggle(i.key)} />
            <span>{ingredientLine({ ...i, note: '' }, ratio)}</span>
          </label>
        ))}
      </div>
      <div className="dialog-actions">
        <button className="ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={!keys.size}
          onClick={() => {
            onClose();
            void addToShopping(recipe, servings, [...keys]);
          }}
        >
          Add {keys.size}
        </button>
      </div>
    </Dialog>
  );
}

/** Earlier versions of the recipe (every change keeps one), newest first. */
function HistoryDialog({ recipe, who, onClose }: { recipe: Recipe; who: (id: number | null) => string; onClose: () => void }) {
  const [versions, setVersions] = useState<RecipeVersion[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api
      .versions(recipe.id)
      .then((r) => setVersions(r.versions))
      .catch((e) => setError(e.message));
  }, [recipe.id, recipe.updatedAt]);
  const date = (t: number) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <Dialog title="History" onClose={onClose}>
      {error && <p className="error">{error}</p>}
      {versions?.length === 0 && <p className="muted">Not changed since {who(recipe.addedBy)} added it.</p>}
      {versions && versions.length > 0 && (
        <>
          <p className="muted small">
            Last changed {date(recipe.updatedAt)} by {who(recipe.updatedBy)}. Earlier versions:
          </p>
          <ul className="versions">
            {versions.map((v) => (
              <li key={v.id}>
                <span>
                  <strong>{v.recipe.title}</strong>
                  <small className="muted">
                    until {date(v.replacedAt)}, changed by {who(v.replacedBy)}
                  </small>
                </span>
                <button
                  className="ghost"
                  onClick={() => {
                    if (!confirm('Go back to this version? The current one stays in the history.')) return;
                    onClose();
                    void restoreVersion(recipe.id, v.id);
                  }}
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="dialog-actions">
        <button className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
