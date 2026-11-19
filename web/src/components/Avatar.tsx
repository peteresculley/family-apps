import type { Conversation } from '../types';

const COLORS = ['#0f766e', '#7c3aed', '#c2410c', '#0369a1', '#be123c', '#4d7c0f'];

export function Avatar({ conversation, title, size = 44 }: { conversation: Conversation; title: string; size?: number }) {
  const label = conversation.kind === 'self' ? '★' : initials(title);
  const color = conversation.kind === 'self' ? '#0f766e' : COLORS[hash(title) % COLORS.length];
  return (
    <div className="avatar" style={{ width: size, height: size, background: color, fontSize: size * 0.4 }}>
      {label}
    </div>
  );
}

function initials(s: string) {
  return s
    .split(/[\s,]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => [...w][0]?.toUpperCase())
    .join('');
}

function hash(s: string) {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}
