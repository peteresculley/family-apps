import { useEffect } from 'react';
import { usePath } from '../../shared/router';
import { ListView } from './pages/ListView';
import { Lists } from './pages/Lists';
import { clearError, useStore } from './store';

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  const path = usePath();
  const m = path.match(/^\/t\/(\d+)/);
  const activeId = m ? Number(m[1]) : null;

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 4000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;

  return (
    <div className={`layout ${activeId ? 'has-active' : ''}`}>
      <Lists activeId={activeId} />
      {activeId ? <ListView key={activeId} id={activeId} /> : <div className="empty-pane">Pick a list</div>}
      {error && (
        <div className="toast" onClick={clearError}>
          {error}
        </div>
      )}
    </div>
  );
}
