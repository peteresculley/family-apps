import { useEffect } from 'react';
import { usePath } from '../../shared/router';
import { Board } from './pages/Board';
import { Computers } from './pages/Computers';
import { clearError, useStore } from './store';

// The buttons at /b/, and this person's computers (with their tokens and scripts) at /b/computers.

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  const path = usePath();

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 5000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;
  return (
    <>
      {path === '/b/computers' ? <Computers /> : <Board />}
      {error && (
        <div className="bottom-stack">
          <div className="toast" onClick={clearError}>
            {error}
          </div>
        </div>
      )}
    </>
  );
}
