import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from 'react';

// Drag-to-reorder for a vertical list, started from a handle on each row (like Google Keep). While dragging, the row
// follows the finger and the others slide aside to show where it will land; near the top or bottom edge of the
// scrolling container the list scrolls. Rows are found by their data-reorder-id attribute inside `listRef`.

/** How close (px) to the scroller's top or bottom edge the list starts scrolling, and its top speed (px a frame). */
const EDGE = 56;
const MAX_SPEED = 14;

interface Drag {
  id: number;
  from: number;
  to: number;
  dy: number;
}

interface Measure {
  ids: number[];
  /** Row middles, in scroll-content coordinates, before the drag. */
  mids: number[];
  /** How far the other rows move aside: the dragged row's height plus the gap below it. */
  step: number;
  startY: number;
  clientY: number;
}

export function useReorder<T extends { id: number }>(
  items: T[],
  scroller: RefObject<HTMLElement | null>,
  /** afterId: the shown row it now follows (null when first); beforeId: the shown row it now precedes (null when last). */
  onMove: (item: T, afterId: number | null, beforeId: number | null) => void,
) {
  const listRef = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const m = useRef<Measure | null>(null);
  const frame = useRef(0);

  const contentY = (clientY: number) => {
    const s = scroller.current!;
    return clientY - s.getBoundingClientRect().top + s.scrollTop;
  };

  function update() {
    const d = m.current;
    if (!d) return;
    const dy = contentY(d.clientY) - d.startY;
    setDrag((cur) => {
      if (!cur) return cur;
      const center = d.mids[cur.from] + dy;
      const to = d.mids.filter((mid, i) => i !== cur.from && mid < center).length;
      return { ...cur, dy, to };
    });
  }

  // Scroll while the finger is held near an edge.
  function autoScroll() {
    const d = m.current, s = scroller.current;
    if (!d || !s) return;
    const r = s.getBoundingClientRect();
    const speed =
      d.clientY < r.top + EDGE ? -((r.top + EDGE - d.clientY) / EDGE) : d.clientY > r.bottom - EDGE ? (d.clientY - (r.bottom - EDGE)) / EDGE : 0;
    if (speed) {
      s.scrollTop += Math.max(-1, Math.min(1, speed)) * MAX_SPEED;
      update();
    }
    frame.current = requestAnimationFrame(autoScroll);
  }

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function start(e: PointerEvent<HTMLElement>, id: number) {
    if (e.button !== 0 || !listRef.current || !scroller.current) return;
    e.preventDefault(); // no text selection or scrolling
    const rows = [...listRef.current.querySelectorAll<HTMLElement>('[data-reorder-id]')];
    const ids = rows.map((r) => Number(r.dataset.reorderId));
    const from = ids.indexOf(id);
    if (from === -1) return;
    const mids = rows.map((r) => {
      const b = r.getBoundingClientRect();
      return contentY(b.top) + b.height / 2;
    });
    const row = rows[from];
    const step = row.getBoundingClientRect().height + parseFloat(getComputedStyle(row).marginBottom || '0');
    e.currentTarget.setPointerCapture(e.pointerId);
    m.current = { ids, mids, step, startY: contentY(e.clientY), clientY: e.clientY };
    setDrag({ id, from, to: from, dy: 0 });
    frame.current = requestAnimationFrame(autoScroll);
  }

  function move(e: PointerEvent<HTMLElement>) {
    if (!m.current) return;
    m.current.clientY = e.clientY;
    update();
  }

  function end() {
    cancelAnimationFrame(frame.current);
    const d = m.current;
    m.current = null;
    setDrag(null);
    if (!d || !drag || drag.to === drag.from) return;
    const item = items.find((i) => i.id === drag.id);
    if (!item) return;
    const others = d.ids.filter((id) => id !== drag.id);
    onMove(item, drag.to === 0 ? null : others[drag.to - 1], others[drag.to] ?? null);
  }

  /** Spread onto each row's drag handle. */
  const handleProps = (id: number) => ({
    onPointerDown: (e: PointerEvent<HTMLElement>) => start(e, id),
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
  });

  /** Spread onto each row (the element carrying data-reorder-id). */
  const rowProps = (id: number): { 'data-reorder-id': number; style?: CSSProperties; className?: string } => {
    if (!drag || !m.current) return { 'data-reorder-id': id };
    if (id === drag.id) return { 'data-reorder-id': id, className: 'dragging', style: { transform: `translateY(${drag.dy}px)` } };
    const i = m.current.ids.indexOf(id);
    const shift = drag.from < i && i <= drag.to ? -m.current.step : drag.to <= i && i < drag.from ? m.current.step : 0;
    return { 'data-reorder-id': id, style: shift ? { transform: `translateY(${shift}px)` } : undefined };
  };

  return { listRef, dragging: drag !== null, handleProps, rowProps };
}
