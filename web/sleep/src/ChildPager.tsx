import { type PointerEvent, type ReactNode, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Child } from './api';
import { selectChild } from './store';

/** Space between two children's pages: both side paddings of .content, so the neighbour starts fully off screen. */
const GAP = 28;
/** How far a finger moves before it counts as a swipe. */
const SLOP = 10;

interface Drag {
  pointerId: number;
  x: number;
  y: number;
  swiping: boolean;
  dx: number;
  /** Smoothed speed in px/ms, and when it was last measured. */
  speed: number;
  at: number;
}

/**
 * Shows the selected child's page. With more than one child, a sideways swipe slides to the next or previous one,
 * round and round. The neighbour is only rendered while it can be seen.
 */
export function ChildPager({ children, child, render }: { children: Child[]; child: Child; render: (child: Child) => ReactNode }) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const animation = useRef<Animation | null>(null);
  const swiped = useRef(false);
  /** The other page on screen during a swipe, and its side: 1 right, -1 left. */
  const [other, setOther] = useState<{ id: number; side: 1 | -1 } | null>(null);

  const neighbour = (side: 1 | -1) => {
    const i = children.findIndex((c) => c.id === child.id);
    return children[(i + side + children.length) % children.length];
  };

  // No transform is left behind at rest: it would trap the pages' position: fixed dialogs inside the page.
  function slideHome(from: number) {
    const el = track.current!;
    el.style.transform = '';
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const a = el.animate([{ transform: `translateX(${from}px)` }, { transform: 'translateX(0)' }], {
      duration: still ? 0 : 260,
      easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)',
    });
    animation.current = a;
    a.onfinish = () => setOther(null);
  }

  function down(e: PointerEvent) {
    if (!e.isPrimary) return;
    swiped.current = false;
    drag.current = null;
    if (e.pointerType === 'mouse' || children.length < 2 || (e.target as Element).closest('.dialog-backdrop')) return;
    drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, swiping: false, dx: 0, speed: 0, at: e.timeStamp };
  }

  function move(e: PointerEvent) {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    if (!d.swiping) {
      const dx = Math.abs(e.clientX - d.x);
      const dy = Math.abs(e.clientY - d.y);
      if (Math.max(dx, dy) < SLOP) return;
      if (dy >= dx) {
        drag.current = null; // scrolling
        return;
      }
      d.swiping = true;
      d.x = e.clientX; // start from here, so the page doesn't jump
      d.at = e.timeStamp;
      swiped.current = true;
      animation.current?.cancel();
    }
    const dx = e.clientX - d.x;
    const dt = e.timeStamp - d.at;
    if (dt > 0) d.speed = 0.4 * d.speed + (0.6 * (dx - d.dx)) / dt;
    d.at = e.timeStamp;
    d.dx = dx;
    track.current!.style.transform = `translateX(${dx}px)`;
    if (dx !== 0) {
      const side = dx < 0 ? 1 : -1;
      const { id } = neighbour(side);
      setOther((o) => (o?.id === id && o.side === side ? o : { id, side }));
    }
  }

  function end(e: PointerEvent) {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    drag.current = null;
    if (!d.swiping) return;
    const width = track.current!.offsetWidth + GAP;
    const speed = e.timeStamp - d.at > 100 ? 0 : d.speed; // a finger that stopped before lifting isn't a flick
    const side = d.dx < 0 ? 1 : -1;
    const towards = -side * speed; // > 0: still moving the way it was dragged
    const far = Math.abs(d.dx) > width * 0.35 && towards > -0.3;
    const flick = Math.abs(d.dx) > 15 && towards > 0.25;
    if (e.type === 'pointercancel' || !(far || flick)) return slideHome(d.dx);
    // Select the neighbour now (so the name above changes at once), then slide its page the rest of the way in.
    flushSync(() => {
      setOther({ id: child.id, side: -side as 1 | -1 });
      selectChild(neighbour(side).id);
    });
    slideHome(d.dx + side * width);
  }

  return (
    <main
      className="content pager"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      // A swipe that starts on a button must not press it.
      onClickCapture={(e) => {
        if (!swiped.current) return;
        swiped.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="pager-track" ref={track}>
        {children
          .filter((c) => c.id === child.id || c.id === other?.id)
          .map((c) =>
            c.id === child.id ? (
              <div key={c.id}>{render(c)}</div>
            ) : (
              <div key={c.id} className="pager-side" aria-hidden="true" style={{ left: `calc(${other!.side} * (100% + ${GAP}px))` }}>
                {render(c)}
              </div>
            ),
          )}
      </div>
    </main>
  );
}
