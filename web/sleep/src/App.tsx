import { useEffect, useState } from 'react';
import { feedbackItem } from '../../shared/Feedback';
import { Menu } from '../../shared/Menu';
import { navigate, usePath } from '../../shared/router';
import { formatAge } from './analysis';
import { isNativeApp } from '../../shared/native';
import { oldApk, playCameras } from './camera';
import { ChildPager } from './ChildPager';
import { viewer } from './laptopPlayer';
import { CameraView } from './pages/CameraView';
import { LaptopCamerasDialog } from './pages/LaptopCamerasDialog';
import { CryAlertsDialog, keepCryAlertsAddress } from './pages/CryAlertsDialog';
import { Today } from './pages/Today';
import { Trends } from './pages/Trends';
import { WakeLightDialog } from './pages/WakeLightDialog';
import { clearError, logout, selectChild, useStore } from './store';

/** Children and cameras are set up in the Family app. */
const FAMILY = '/f/people';
const DEVICES = '/f/devices';

export function App() {
  const phase = useStore((s) => s.phase);
  const error = useStore((s) => s.error);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, 4000);
    return () => clearTimeout(t);
  }, [error]);

  if (phase === 'loading') return <div className="splash" />;
  return (
    <>
      <Main />
      {error && (
        <div className="toast" onClick={clearError}>
          {error}
        </div>
      )}
    </>
  );
}

function Main() {
  const children = useStore((s) => s.children);
  const childId = useStore((s) => s.childId);
  const connected = useStore((s) => s.connected);
  const path = usePath();
  const [dialog, setDialog] = useState<'wake' | 'cries' | 'laptop' | null>(null);
  const child = children.find((c) => c.id === childId);
  const cameras = useStore((s) => s.cameras);
  const tapoHash = useStore((s) => s.tapoHash);
  const cameraAvailable = useStore((s) => s.cameraAvailable);
  const watching = viewer.use((v) => v.open);
  // A camera without an address (or no Tapo password) opens the settings instead.
  const watch = (cams: typeof cameras) => {
    if (oldApk) {
      if (confirm('This version of the Sleep app can’t play the cameras any more. Install the new one from the home page?')) location.assign('/');
      return;
    }
    playCameras(cams, tapoHash, childId).catch(() => location.assign(DEVICES));
  };
  // Signed in: make sure crying alerts send to this site's address (e.g. after a move to a new domain).
  useEffect(() => void keepCryAlertsAddress(), []);

  return (
    <div className="app">
      <header className="bar">
        {children.length > 1 ? (
          <select className="child-select" value={childId ?? ''} onChange={(e) => selectChild(Number(e.target.value))}>
            {children.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        ) : (
          <h1>{child?.name ?? 'Sleep'}</h1>
        )}
        {child?.birthDate && <span className="age">{formatAge(child.birthDate)}</span>}
        <span className="spacer" />
        {!connected && <span className="status">connecting…</span>}
        {cameraAvailable && (
          <Menu
            label="Camera"
            button={
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 10l5-3v10l-5-3z" />
                <rect x="3" y="6" width="12" height="12" rx="2" />
              </svg>
            }
            items={[
              ...cameras.map((c) => ({ label: c.name, onClick: () => watch([c]) })),
              { label: 'Both', onClick: () => watch(cameras) },
              { label: 'Camera settings', onClick: () => location.assign(DEVICES) },
            ]}
          />
        )}
        <Menu
          items={[
            ...(child ? [{ label: `Wake light for ${child.name}`, onClick: () => setDialog('wake') }] : []),
            { label: 'Children (Family app)', onClick: () => location.assign(FAMILY) },
            { label: 'Crying alerts', onClick: () => setDialog('cries') },
            ...(isNativeApp ? [] : [{ label: 'Cameras on this computer', onClick: () => setDialog('laptop') }]),
            feedbackItem,
            { label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() },
          ]}
        />
      </header>
      {child && (
        <nav className="tabs">
          <button className={path !== '/s/trends' ? 'active' : ''} onClick={() => navigate('/s/', true)}>
            Today
          </button>
          <button className={path === '/s/trends' ? 'active' : ''} onClick={() => navigate('/s/trends', true)}>
            Trends
          </button>
        </nav>
      )}
      {child ? (
        <ChildPager
          children={children}
          child={child}
          render={(c) => (path === '/s/trends' ? <Trends child={c} /> : <Today child={c} />)}
        />
      ) : (
        <main className="content">
          <div className="welcome">
            <p>Add the children in the Family app to start tracking their sleep.</p>
            <a className="primary" href={FAMILY}>
              Open Family
            </a>
          </div>
        </main>
      )}
      {dialog === 'wake' && child && <WakeLightDialog child={child} onClose={() => setDialog(null)} />}
      {dialog === 'cries' && <CryAlertsDialog onClose={() => setDialog(null)} />}
      {dialog === 'laptop' && <LaptopCamerasDialog onClose={() => setDialog(null)} />}
      {watching && <CameraView options={watching} />}
    </div>
  );
}
