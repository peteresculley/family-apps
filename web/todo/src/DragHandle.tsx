import type { HTMLAttributes } from 'react';

/** The two-by-three dots a row is dragged by (see useReorder). */
export function DragHandle(props: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span className="drag-handle" aria-hidden="true" title="Drag to move" {...props}>
      <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor">
        {[2, 8, 14].map((y) => [2, 8].map((x) => <circle key={`${x}${y}`} cx={x} cy={y} r="1.6" />))}
      </svg>
    </span>
  );
}
