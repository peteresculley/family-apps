import { useEffect } from 'react';
import { Menu } from '../../shared/Menu';
import { navigate, usePath } from '../../shared/router';
import { Devices } from './pages/Devices';
import { FamilyList } from './pages/FamilyList';
import { LightHistory } from './pages/LightHistory';
import { clearError, logout, useStore } from './store';

// The family at /f/, the devices at home at /f/devices, and a light's history at /f/devices/<id>.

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
  const history = path.match(/^\/f\/devices\/(\d+)$/);
  return (
    <div className="page">
      {history ? (
        <LightHistory id={Number(history[1])} />
      ) : (
        <>
          <header className="bar">
            <h1>Family</h1>
            <span className="spacer" />
            {!connected && <span className="status">connecting…</span>}
            <Menu items={[{ label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
          </header>
          <nav className="tabs">
            <button className={path !== '/f/devices' ? 'active' : ''} onClick={() => navigate('/f/', true)}>
              Family
            </button>
            <button className={path === '/f/devices' ? 'active' : ''} onClick={() => navigate('/f/devices', true)}>
              Devices
            </button>
          </nav>
          {path === '/f/devices' ? <Devices /> : <FamilyList />}
        </>
      )}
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
