import { useEffect, useRef, useState } from 'react';
import { backOr } from '../../../shared/router';
import { StepText } from '../parts';
import { servingsFor, useStore } from '../store';

// One step at a time, big, with its amounts in the step. The screen stays on. Nothing to tick, nothing to set.

const SWIPE_PX = 60;

export function Cook({ id }: { id: number }) {
  const recipe = useStore((s) => s.recipes.find((r) => r.id === id));
  const servings = useStore((s) => (recipe ? servingsFor(s, recipe) : 0));
  const saved = `cook-step-${id}`;
  const [step, setStep] = useState(() => Number(sessionStorage.getItem(saved)) || 0);
  const start = useRef<{ x: number; y: number } | null>(null);
  const count = recipe?.steps.length ?? 0;
  const close = () => {
    sessionStorage.removeItem(saved);
    backOr(`/r/${id}`);
  };

  useEffect(() => {
    sessionStorage.setItem(saved, String(step));
  }, [saved, step]);

  useWakeLock();

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === ' ') setStep((s) => Math.min(count - 1, s + 1));
      if (e.key === 'ArrowLeft') setStep((s) => Math.max(0, s - 1));
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  if (!recipe || !count) {
    return (
      <div className="cook">
        <p className="empty muted">This recipe has no steps.</p>
        <button className="primary" onClick={close}>
          Back
        </button>
      </div>
    );
  }

  const n = Math.min(step, count - 1);
  const s = recipe.steps[n];
  const last = n === count - 1;
  const next = () => (last ? close() : setStep(n + 1));
  const prev = () => setStep(Math.max(0, n - 1));

  return (
    <div
      className="cook"
      onPointerDown={(e) => (start.current = { x: e.clientX, y: e.clientY })}
      onPointerUp={(e) => {
        const st = start.current;
        start.current = null;
        if (!st) return;
        const dx = e.clientX - st.x;
        if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(e.clientY - st.y)) (dx < 0 ? next : prev)();
      }}
    >
      <header className="cook-bar">
        <button className="icon" aria-label="Close cook mode" onClick={close}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
        <span className="cook-title">{recipe.title}</span>
        <span className="cook-count">
          {n + 1} / {count}
        </span>
      </header>
      <div className="cook-progress">
        <div style={{ width: `${((n + 1) / count) * 100}%` }} />
      </div>

      <main className="cook-step" key={n}>
        <p>
          <StepText text={s.text} ingredients={recipe.ingredients} ratio={servings / recipe.servings} />
        </p>
        {s.durationMin ? (
          <p className="cook-time">
            {s.durationMin} min{s.passive && !last ? ' · carry on with the next step meanwhile' : ''}
          </p>
        ) : null}
      </main>

      <footer className="cook-nav">
        <button className="secondary" onClick={prev} disabled={n === 0}>
          Back
        </button>
        <button className="primary" onClick={next}>
          {last ? 'Done' : 'Next'}
        </button>
      </footer>
    </div>
  );
}

/** Keeps the screen on while mounted (asked again when the app comes back to the front). */
function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let gone = false;
    const request = async () => {
      if (gone || document.visibilityState !== 'visible' || !('wakeLock' in navigator)) return;
      try {
        lock = await navigator.wakeLock.request('screen');
      } catch {}
    };
    const onVisible = () => void request();
    void request();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      gone = true;
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release().catch(() => {});
    };
  }, []);
}
