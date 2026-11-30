import { useEffect } from 'react';
import { usePath } from '../../shared/router';
import { Cook } from './pages/Cook';
import { Edit } from './pages/Edit';
import { RecipeList } from './pages/RecipeList';
import { RecipeView } from './pages/RecipeView';
import { clearToast, useStore } from './store';

// /r/ all recipes, /r/<id> one recipe, /r/<id>/cook cook mode, /r/<id>/edit and /r/new the editor.
// (New routes also go in server/src/sites.ts.)

export function App() {
  const phase = useStore((s) => s.phase);
  const toast = useStore((s) => s.toast);
  const path = usePath();

  useEffect(() => {
    if (!toast || toast.endsWith('…')) return;
    const t = setTimeout(clearToast, 4000);
    return () => clearTimeout(t);
  }, [toast]);

  if (phase === 'loading') return <div className="splash" />;

  const m = path.match(/^\/r\/(\d+)(?:\/(cook|edit))?$/);
  const page =
    path === '/r/new' ? (
      <Edit id={null} />
    ) : m ? (
      m[2] === 'cook' ? <Cook id={Number(m[1])} /> : m[2] === 'edit' ? <Edit key={m[1]} id={Number(m[1])} /> : <RecipeView id={Number(m[1])} />
    ) : (
      <RecipeList />
    );

  return (
    <>
      {page}
      {toast && (
        <div className="bottom-stack">
          <div className="toast" onClick={clearToast}>
            {toast}
          </div>
        </div>
      )}
    </>
  );
}
