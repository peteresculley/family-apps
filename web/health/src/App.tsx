import { useEffect } from 'react';
import { Menu } from '../../shared/Menu';
import { DailyPage } from './pages/Daily';
import { clearError, logout, useStore } from './store';

// The Health app. Its one tab for now is Daily (/h/): vitamins and the like, for everyone in the family.

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  const connected = useStore((s) => s.connected);

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 5000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;
  return (
    <div className="page">
      <header className="bar">
        <h1>Health</h1>
        <span className="spacer" />
        {!connected && <span className="status">connecting…</span>}
        <Menu items={[{ label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
      </header>
      <nav className="tabs">
        <button className="active">Daily</button>
      </nav>
      <DailyPage />
      {error && (
        <div className="bottom-stack">
          <div className="toast" onClick={clearError}>
            {error}
          </div>
        </div>
      )}
    </div>
  );
}
