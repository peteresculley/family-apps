import { useEffect } from 'react';
import { feedbackItem } from '../../shared/Feedback';
import { Menu } from '../../shared/Menu';
import { navigate, usePath } from '../../shared/router';
import { CalendarPage } from './pages/Calendar';
import { DailyPage } from './pages/Daily';
import { HistoryPage } from './pages/History';
import { clearError, logout, useStore } from './store';

// The Today app: Today (/d/), vitamins and the like for everyone in the family, the Calendar (/d/calendar) of things
// to do on one day, and the History (/d/history) of the daily ones.

const TABS = [
  { path: '/d/', label: 'Today' },
  { path: '/d/calendar', label: 'Calendar' },
  { path: '/d/history', label: 'History' },
];

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  const connected = useStore((s) => s.connected);
  const path = usePath();

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 5000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;
  return (
    <div className="page">
      <header className="bar">
        <h1>Today</h1>
        <span className="spacer" />
        {!connected && <span className="status">connecting…</span>}
        <Menu items={[feedbackItem, { label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
      </header>
      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t.path} className={path === t.path ? 'active' : ''} onClick={() => navigate(t.path, true)}>
            {t.label}
          </button>
        ))}
      </nav>
      {path === '/d/history' ? <HistoryPage /> : path === '/d/calendar' ? <CalendarPage /> : <DailyPage />}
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
