import { useEffect } from 'react';
import { Menu } from '../../shared/Menu';
import { navigate, usePath } from '../../shared/router';
import { ListView } from './pages/ListView';
import { Lists } from './pages/Lists';
import { Shopping } from './pages/Shopping';
import { clearError, logout, useStore } from './store';
import { UndoBar } from './UndoBar';

// Two sections, like the Sleep app's Today/Trends: Shopping at /t/ (the start page) and the to-do lists at
// /t/lists, with each list at /t/<id>.

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  const connected = useStore((s) => s.connected);
  const undo = useStore((s) => s.undo);
  const path = usePath();
  const m = path.match(/^\/t\/(\d+)/);
  const activeId = m ? Number(m[1]) : null;
  const todo = activeId !== null || path === '/t/lists';

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 4000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;

  return (
    <div className={`app ${activeId ? 'in-list' : ''}`}>
      <nav className="tabs">
        <button className={!todo ? 'active' : ''} onClick={() => navigate('/t/', true)}>
          Shopping
        </button>
        <button className={todo ? 'active' : ''} onClick={() => navigate('/t/lists', true)}>
          To-do
        </button>
        {!connected && <span className="status">connecting…</span>}
        <Menu items={[{ label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
      </nav>
      {todo ? (
        <div className={`layout ${activeId ? 'has-active' : ''}`}>
          <Lists activeId={activeId} />
          {activeId ? <ListView key={activeId} id={activeId} /> : <div className="empty-pane">Pick a list</div>}
        </div>
      ) : (
        <Shopping />
      )}
      <div className="bottom-stack">
        {error && (
          <div className="toast" onClick={clearError}>
            {error}
          </div>
        )}
        {undo && <UndoBar key={undo.key} undo={undo} />}
      </div>
    </div>
  );
}
