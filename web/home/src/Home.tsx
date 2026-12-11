import { useEffect, useState } from 'react';
import { ApiError, authApi, request, signOut, type User } from '../../shared/api';
import { isNativeApp } from '../../shared/native';
import { Login } from './Login';

const APPS = [
  { href: '/c/', name: 'Messages', blurb: 'Chats and notes', icon: '/c/favicon.svg' },
  { href: '/t/', name: 'To-do', blurb: 'Shopping and tasks', icon: '/t/favicon.svg' },
  { href: '/s/', name: 'Sleep', blurb: "The children's sleep", icon: '/s/favicon.svg' },
  { href: '/r/', name: 'EatWell', blurb: 'Our recipes', icon: '/r/favicon.svg' },
  { href: '/b/', name: 'Buttons', blurb: 'Run scripts on your computer', icon: '/b/favicon.svg' },
];

/**
 * Where to go after signing in: ?next=, if it's one of the apps or the page where an AI assistant asks to
 * connect (never another site).
 */
function nextPath(): string | null {
  const next = new URLSearchParams(location.search).get('next');
  if (!next) return null;
  if (/^\/[ctsrb]\/[\w/-]*$/.test(next)) return next;
  if (/^\/oauth\/authorize\?[^#\\]*$/.test(next)) return next;
  return null;
}

export function Home() {
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    const check = () =>
      authApi
        .me()
        .then(({ user }) => !cancelled && signedIn(user))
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

  function signedIn(u: User) {
    const next = nextPath();
    if (next) location.replace(next);
    else setUser(u);
  }

  if (user === undefined) return <div className="splash" />;
  if (user === null) return <Login appName="Sign in" onLogin={async (n, p) => signedIn((await authApi.login(n, p)).user)} />;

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
      <button className="ghost" onClick={() => confirm('Sign out on this device?') && signOut()}>
        Sign out
      </button>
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

  const names: Record<string, string> = { sleep: 'Sleep' };
  const date = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return (
    <section className="connections">
      <h2>Android apps</h2>
      <p className="tip">
        Needed for the baby camera in Sleep. It signs in separately from the browser. Open the file on the phone to install it,
        allowing installs from your browser if asked. Reinstall the same way when the date here changes.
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
