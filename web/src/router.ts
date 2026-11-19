import { useSyncExternalStore } from 'react';

const subscribe = (l: () => void) => {
  window.addEventListener('popstate', l);
  return () => window.removeEventListener('popstate', l);
};

export function usePath() {
  return useSyncExternalStore(subscribe, () => location.pathname);
}

export function navigate(path: string, replace = false) {
  if (path === location.pathname) return;
  history[replace ? 'replaceState' : 'pushState']({ inApp: true }, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** Go back if we navigated here inside the app, else go to the list (e.g. opened via a deep link). */
export function back() {
  if (history.state?.inApp) history.back();
  else navigate('/', true);
}

export function activeConversationId(path: string): number | null {
  const m = path.match(/^\/c\/(\d+)/);
  return m ? Number(m[1]) : null;
}
