import { useRef, useState, type PointerEvent } from 'react';
import { closeUndo, undoLast, type Undo } from './store';

/** How far (px) a swipe must go, in any direction, to dismiss the bar. */
const DISMISS_PX = 70;
/** Movement before a press counts as a swipe rather than a tap. */
const DRAG_PX = 8;

/** "Deleted …  Undo" at the bottom of the screen. Swipe it away in any direction; it also closes by itself. */
export function UndoBar({ undo }: { undo: Undo }) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [leaving, setLeaving] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number; dragging: boolean } | null>(null);

  const dist = Math.hypot(offset.x, offset.y);

  function down(e: PointerEvent<HTMLDivElement>) {
    if (leaving) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dragging: false };
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const x = e.clientX - d.x, y = e.clientY - d.y;
    if (!d.dragging) {
      if (Math.hypot(x, y) < DRAG_PX) return;
      // Only now, so a plain tap still clicks the Undo button.
      d.dragging = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    setOffset({ x, y });
  }

  function up(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!d.dragging) return;
    if (dist < DISMISS_PX) return setOffset({ x: 0, y: 0 });
    // Fly off the way it was swiped, then close (which sends the change).
    const k = 400 / dist;
    setLeaving(true);
    setOffset({ x: offset.x * k, y: offset.y * k });
    setTimeout(closeUndo, 150);
  }

  return (
    <div
      className={`undo-bar ${drag.current?.dragging ? 'dragging' : ''}`}
      role="status"
      style={{
        transform: `translate(${offset.x}px, ${offset.y}px)`,
        opacity: leaving ? 0 : Math.max(0.2, 1 - dist / (DISMISS_PX * 2.5)),
      }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      <span className="undo-message">{undo.message}</span>
      <button className="undo-button" onClick={undoLast}>
        Undo
      </button>
    </div>
  );
}
