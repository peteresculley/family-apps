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

/** Go back if we navigated here inside the app, else to the app's start page (e.g. opened via a deep link). */
export function back() {
  backOr(import.meta.env.BASE_URL);
}

/** Like back(), but to `fallback` when there's nothing in the app to go back to. */
export function backOr(fallback: string) {
  if (history.state?.inApp) history.back();
  else navigate(fallback, true);
}
