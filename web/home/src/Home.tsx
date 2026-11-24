import { useEffect, useState } from 'react';
import { ApiError, authApi, signOut, type User } from '../../shared/api';
import { Login } from './Login';

const APPS = [
  { href: '/c/', name: 'Messages', blurb: 'Chats and notes', icon: '/c/favicon.svg' },
  { href: '/t/', name: 'To-do', blurb: 'Shopping and tasks', icon: '/t/favicon.svg' },
  { href: '/s/', name: 'Sleep', blurb: "The children's sleep", icon: '/s/favicon.svg' },
];

/** Where to go after signing in: ?next=, if it's one of the apps (never another site). */
function nextPath(): string | null {
  const next = new URLSearchParams(location.search).get('next');
  return next && /^\/[cts]\/[\w/-]*$/.test(next) ? next : null;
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
      <button className="ghost" onClick={() => confirm('Sign out on this device?') && signOut()}>
        Sign out
      </button>
    </main>
  );
}
