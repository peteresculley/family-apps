import { useEffect, useState } from 'react';
import { ApiError, authApi, goToLogin, request, signOut, type User } from '../../shared/api';
import { feedbackItem } from '../../shared/Feedback';
import { isNativeApp } from '../../shared/native';

const APPS = [
  { href: '/c/', name: 'Messages', blurb: 'Chats and notes', icon: '/c/favicon.svg' },
  { href: '/t/', name: 'To-do', blurb: 'Shopping and tasks', icon: '/t/favicon.svg' },
  { href: '/s/', name: 'Sleep', blurb: "The children's sleep", icon: '/s/favicon.svg' },
  { href: '/r/', name: 'EatWell', blurb: 'Our recipes', icon: '/r/favicon.svg' },
  { href: '/b/', name: 'Buttons', blurb: 'Run scripts on your computer', icon: '/b/favicon.svg' },
  { href: '/f/', name: 'Family', blurb: 'Music, meals, the map, the family and the devices at home', icon: '/f/favicon.svg' },
  { href: '/d/', name: 'Today', blurb: 'Daily tasks like exercise and vitamins, and a calendar', icon: '/d/favicon.svg' },
];

export function Home() {
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    const check = () =>
      authApi
        .me()
        .then(({ user }) => !cancelled && setUser(user))
        .catch((e) => {
          if (cancelled) return;
          if (e instanceof ApiError && e.status === 401) setUser(null);
          else setTimeout(check, 3000); // offline or server down: keep trying
        });
    void check();
    return () => {
      cancelled = true;
    };
  }, []);

  if (user === undefined) return <div className="splash" />;
  // Not sent to the sign-in page at once: after signing out that would sign people straight back in.
  if (user === null)
    return (
      <div className="login">
        <img src="/favicon.svg" alt="" width={72} height={72} />
        <h1>Family apps</h1>
        <button onClick={() => goToLogin('/')}>Sign in</button>
      </div>
    );

  return (
    <main className="home">
      <h1>Hi {user.displayName}</h1>
      <ul className="apps">
        {APPS.map((a) => (
          <li key={a.href}>
            <a href={a.href}>
              <img src={a.icon} alt="" width={52} height={52} />
              <span>
                <strong>{a.name}</strong>
                <small>{a.blurb}</small>
              </span>
            </a>
          </li>
        ))}
      </ul>
      <p className="tip">Open an app, then use your browser's “Install app” or “Add to Home screen” to put it on your phone.</p>
      {!isNativeApp && <AndroidApps />}
      <Connections />
      <button className="ghost" onClick={feedbackItem.onClick}>
        {feedbackItem.label}
      </button>
      <div className="sign-out">
        <button className="ghost" onClick={() => confirm('Sign out on this device?') && signOut()}>
          Sign out
        </button>
        <button
          className="ghost"
          onClick={() => confirm('Sign out everywhere? Every phone and computer where you are signed in, including this one, will have to sign in again.') && signOut(true)}
        >
          Sign out everywhere
        </button>
      </div>
    </main>
  );
}

interface Apk {
  app: string;
  size: number;
  updatedAt: number;
}

/** The Android apps (mobile/) the server has, for installing by hand; hidden when there are none. */
function AndroidApps() {
  const [apks, setApks] = useState<Apk[]>([]);
  useEffect(() => {
    request<{ apks: Apk[] }>('GET', '/api/apks')
      .then((r) => setApks(r.apks))
      .catch(() => {});
  }, []);
  if (!apks.length) return null;

  const names: Record<string, string> = { sleep: 'Sleep', family: 'Family', today: 'Today' };
  const date = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return (
    <section className="connections">
      <h2>Android apps</h2>
      <p className="tip">
        Needed for the baby camera in Sleep, for sharing your location in Family, and for having your Today list on the home screen. Each signs in separately from the browser. Open the file on the phone to install it,
        allowing installs from your browser if asked. After that it updates itself, once you allow it to when it asks.
      </p>
      <ul>
        {apks.map((a) => (
          <li key={a.app}>
            <span>
              <strong>{names[a.app] ?? a.app}</strong>
              <small>
                {date(a.updatedAt)} · {(a.size / 1024 / 1024).toFixed(0)} MB
              </small>
            </span>
            <a className="ghost" href={`/apk/${a.app}.apk`} download>
              Download
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface Connection {
  id: number;
  name: string;
  connectedAt: number;
  lastUsedAt: number;
}

/** AI assistants (Claude, ChatGPT) this person connected; hidden when there are none. */
function Connections() {
  const [list, setList] = useState<Connection[]>([]);
  const load = () =>
    request<{ connections: Connection[] }>('GET', '/api/oauth/connections')
      .then((r) => setList(r.connections))
      .catch(() => {});
  useEffect(() => void load(), []);
  if (!list.length) return null;

  const date = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  return (
    <section className="connections">
      <h2>Connected assistants</h2>
      <ul>
        {list.map((c) => (
          <li key={c.id}>
            <span>
              <strong>{c.name}</strong>
              <small>
                Connected {date(c.connectedAt)} · last used {date(c.lastUsedAt)}
              </small>
            </span>
            <button
              className="ghost"
              onClick={async () => {
                if (!confirm(`Disconnect ${c.name}? It will no longer be able to use your apps.`)) return;
                await request('DELETE', `/api/oauth/connections/${c.id}`).catch(() => {});
                void load();
              }}
            >
              Disconnect
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
