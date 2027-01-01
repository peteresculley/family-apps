import { useEffect, useState } from 'react';
import { feedbackItem } from '../../shared/Feedback';
import { Menu } from '../../shared/Menu';
import { navigate, usePath } from '../../shared/router';
import { formatAge } from './analysis';
import { isNativeApp } from '../../shared/native';
import { ChildPager } from './ChildPager';
import { viewer } from './laptopPlayer';
import { CameraView } from './pages/CameraView';
import { LaptopCamerasDialog } from './pages/LaptopCamerasDialog';
import { CryAlertsDialog, keepCryAlertsAddress } from './pages/CryAlertsDialog';
import { History } from './pages/History';
import { Today } from './pages/Today';
import { WakeLightDialog } from './pages/WakeLightDialog';
import { clearError, logout, selectChild, useStore } from './store';

/** Children are set up in the Family app. */
const FAMILY = '/f/people';
/** Was called Trends. */
const OLD_HISTORY = '/s/trends';
const HISTORY = '/s/history';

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
  const history = path === HISTORY || path === OLD_HISTORY;
  useEffect(() => void (path === OLD_HISTORY && navigate(HISTORY, true)), [path]);
  const [dialog, setDialog] = useState<'wake' | 'cries' | 'laptop' | null>(null);
  const child = children.find((c) => c.id === childId);
  const watching = viewer.use((v) => v.open);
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
          <button className={history ? '' : 'active'} onClick={() => navigate('/s/', true)}>
            Today
          </button>
          <button className={history ? 'active' : ''} onClick={() => navigate(HISTORY, true)}>
            History
          </button>
        </nav>
      )}
      {child ? (
        <ChildPager
          children={children}
          child={child}
          render={(c) => (history ? <History child={c} /> : <Today child={c} />)}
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
