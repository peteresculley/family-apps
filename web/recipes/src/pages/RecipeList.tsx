import { useMemo } from 'react';
import { feedbackItem } from '../../../shared/Feedback';
import { Menu } from '../../../shared/Menu';
import { navigate } from '../../../shared/router';
import type { Recipe } from '../api';
import { Picture, timeText } from '../parts';
import { logout, setSearch, setTag, useStore } from '../store';

const searchable = (r: Recipe) =>
  [r.title, r.description, r.tags.join(' '), r.ingredients.map((i) => i.name).join(' '), r.notes].join('\n').toLowerCase();

export function RecipeList() {
  const recipes = useStore((s) => s.recipes);
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  const query = useStore((s) => s.query);
  const tag = useStore((s) => s.tag);
  const connected = useStore((s) => s.connected);

  // The tags most used, for one-tap filtering.
  const tags = useMemo(() => {
    const n = new Map<string, number>();
    for (const r of recipes) for (const t of r.tags) n.set(t, (n.get(t) ?? 0) + 1);
    return [...n].filter(([, c]) => c > 1 || recipes.length < 8).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([t]) => t);
  }, [recipes]);

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = recipes.filter((r) => (!tag || r.tags.includes(tag)) && words.every((w) => searchable(r).includes(w)));
  const who = (id: number | null) => (id === me?.id ? 'You' : (people.find((p) => p.id === id)?.displayName ?? ''));

  return (
    <div className="page">
      <header className="bar">
        <h1>EatWell</h1>
        {!connected && <span className="status">offline</span>}
        <Menu
          items={[
            { label: 'New recipe', onClick: () => navigate('/r/new') },
            feedbackItem,
            { label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() },
          ]}
        />
      </header>
      <div className="list-scroll">
        {recipes.length > 0 && (
          <div className="search">
            <input
              className="text-input"
              type="search"
              placeholder="Search recipes and ingredients"
              value={query}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        )}
        {tags.length > 1 && (
          <div className="chips">
            {tags.map((t) => (
              <button key={t} className={t === tag ? 'chip active' : 'chip'} onClick={() => setTag(t === tag ? null : t)}>
                {t}
              </button>
            ))}
          </div>
        )}
        {recipes.length === 0 ? (
          <div className="empty">
            <p>No recipes yet.</p>
            <p className="muted">
              While chatting with Claude or ChatGPT about a recipe, say <em>“add this recipe to EatWell”</em>.
            </p>
          </div>
        ) : shown.length === 0 ? (
          <p className="empty muted">Nothing matches.</p>
        ) : (
          <ul className="grid">
            {shown.map((r) => (
              <li key={r.id}>
                <button className="card" onClick={() => navigate(`/r/${r.id}`)}>
                  <Picture recipe={r} thumb className="card-picture" />
                  <span className="card-title">{r.title}</span>
                  <span className="card-meta">{[timeText(r, true), who(r.addedBy)].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
