import { useLayoutEffect, useRef } from 'react';
import { hourLabel } from '../analysis';

/** Height of one row (.wheel in styles.css), and how often the list is repeated so that it goes round and round. */
const ROW = 44;
const ROUNDS = 7;

const HOURS = Array.from({ length: 24 }, (_, h) => hourLabel(h));
const MINUTES = Array.from({ length: 60 }, (_, m) => String(m).padStart(2, '0'));

interface Time {
  hour: number;
  minute: number;
}

/** A time picker that is there at once, where the browser's own takes a tap to open. */
export function TimeWheels({ hour, minute, onChange }: Time & { onChange: (change: (t: Time) => Time) => void }) {
  return (
    <div className="wheels">
      <Wheel label="Hour" rows={HOURS} value={hour} onChange={(hour) => onChange((t) => ({ ...t, hour }))} />
      <Wheel label="Minute" rows={MINUTES} value={minute} onChange={(minute) => onChange((t) => ({ ...t, minute }))} />
    </div>
  );
}

/** Turned by swiping, the mouse wheel, a tap on another row or the arrow keys. */
function Wheel({ label, rows, value, onChange }: { label: string; rows: string[]; value: number; onChange: (v: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const n = rows.length;
  // Where it starts; after that the scrolling decides.
  useLayoutEffect(() => {
    ref.current!.scrollTop = (Math.floor(ROUNDS / 2) * n + value) * ROW;
  }, []);
  const row = () => Math.round(ref.current!.scrollTop / ROW);
  const turnTo = (r: number) => ref.current!.scrollTo({ top: r * ROW, behavior: 'smooth' });

  return (
    <div
      ref={ref}
      className="wheel"
      role="spinbutton"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={n - 1}
      aria-valuenow={value}
      aria-valuetext={rows[value]}
      onScroll={() => {
        const v = row() % n;
        if (v !== value) onChange(v);
      }}
      onKeyDown={(e) => {
        const by = { ArrowUp: -1, ArrowDown: 1 }[e.key];
        if (!by) return;
        e.preventDefault();
        turnTo(row() + by);
      }}
    >
      {Array.from({ length: ROUNDS * n }, (_, r) => (
        <div key={r} aria-hidden="true" className={r % n === value ? 'on' : ''} onClick={() => turnTo(r)}>
          {rows[r % n]}
        </div>
      ))}
    </div>
  );
}
