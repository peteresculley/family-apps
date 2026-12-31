import { useEffect } from 'react';
import { feedbackItem } from '../../shared/Feedback';
import { Menu } from '../../shared/Menu';
import { navigate, usePath } from '../../shared/router';
import { Devices } from './pages/Devices';
import { FamilyList } from './pages/FamilyList';
import { LightHistory } from './pages/LightHistory';
import { MapPage } from './pages/MapPage';
import { MealsPage } from './pages/MealsPage';
import { MusicPage } from './pages/MusicPage';
import { PhonePage } from './pages/PhonePage';
import { clearError, logout, useStore } from './store';

// Music at /f/, what we ate at /f/meals (with /history, /stats and /catalog), the family at /f/people, the devices at home at /f/devices, and a light's history at /f/devices/<id>. For
// the people who share their location: the Map at /f/map, and setting up sharing from this phone at /f/map/phone.

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  const connected = useStore((s) => s.connected);
  const mapAllowed = useStore((s) => !!s.location?.allowed);
  const path = usePath();

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 5000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;
  const history = path.match(/^\/f\/devices\/(\d+)$/);
  const tab = path === '/f/devices' ? 'devices' : path === '/f/map' && mapAllowed ? 'map' : path === '/f/people' ? 'family' : path.startsWith('/f/meals') ? 'meals' : 'music';
  const tabButton = (name: typeof tab, label: string, to: string) => (
    <button className={tab === name ? 'active' : ''} onClick={() => navigate(to, true)}>
      {label}
    </button>
  );
  return (
    <div className={`page ${tab === 'map' ? 'map-layout' : ''}`}>
      {history ? (
        <LightHistory id={Number(history[1])} />
      ) : path === '/f/map/phone' ? (
        <PhonePage />
      ) : (
        <>
          <header className="bar">
            <h1>Family</h1>
            <span className="spacer" />
            {!connected && <span className="status">connecting…</span>}
            <Menu items={[feedbackItem, { label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
          </header>
          <nav className="tabs">
            {tabButton('music', 'Music', '/f/')}
            {tabButton('meals', 'Meals', '/f/meals')}
            {mapAllowed && tabButton('map', 'Map', '/f/map')}
            {tabButton('family', 'Family', '/f/people')}
            {tabButton('devices', 'Devices', '/f/devices')}
          </nav>
          {tab === 'devices' ? <Devices /> : tab === 'map' ? <MapPage /> : tab === 'family' ? <FamilyList /> : tab === 'meals' ? <MealsPage path={path} /> : <MusicPage />}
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
