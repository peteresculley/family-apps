import { useSyncExternalStore } from 'react';

/** A tiny global store: set() merges a patch and re-renders subscribers. */
export function createStore<S extends object>(initial: S) {
  let state = initial;
  const listeners = new Set<() => void>();
  const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
  return {
    get: () => state,
    set(patch: Partial<S> | ((s: S) => Partial<S>)) {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
      listeners.forEach((l) => l());
    },
    use<T>(selector: (s: S) => T): T {
      return useSyncExternalStore(subscribe, () => selector(state));
    },
  };
}
