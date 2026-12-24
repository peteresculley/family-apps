import { useState } from 'react';
import type { DailyItem, Member } from '../api';
import { ItemDialog } from '../ItemDialog';
import { toggle, useStore } from '../store';

/** Today's list, by person. Anyone checks anything off; checked items stay until the day is over. */
export function DailyPage() {
  const daily = useStore((s) => s.daily);
  const members = useStore((s) => s.members);
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  const [editing, setEditing] = useState<DailyItem | { memberId: number | null } | null>(null);
  if (!daily) return null;

  // The person signed in first, then the family's own order.
  const order = [...members].sort((a, b) => Number(b.userId === me?.id) - Number(a.userId === me?.id));
  const groups = order.map((m) => ({ member: m, items: daily.items.filter((i) => i.memberId === m.id) })).filter((g) => g.items.length);
  const byName = (id: number | null) => (id === me?.id ? 'you' : (people.find((p) => p.id === id)?.displayName ?? 'someone'));
  const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const dayName = (d: string) => new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

  return (
    <main className="content">
      <p className="today">{new Date(`${daily.today}T12:00`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}</p>
      {members.length === 0 ? (
        <p className="hint">
          Add the family in the <a href="/f/people">Family app</a> first, then add each person's daily vitamins here.
        </p>
      ) : (
        groups.length === 0 && <p className="hint">Add the vitamins (or anything else) someone takes every day. Everyone sees and checks off everyone's.</p>
      )}
      {groups.map(({ member, items }) => {
        const done = items.filter((i) => i.done).length;
        return (
          <section key={member.id}>
            <h3 className="section person">
              <span>{member.name}</span>
              <span className={done === items.length ? 'all-done' : ''}>
                {done} of {items.length}
              </span>
            </h3>
            <ul className="rows">
              {items.map((i) => (
                <li key={i.id} className={i.done ? 'done' : ''}>
                  <button className="row check-row-btn" onClick={() => void toggle(i)} aria-pressed={!!i.done}>
                    <span className="tick" aria-hidden>
                      <svg viewBox="0 0 24 24" width="18" height="18">
                        <path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                    <span className="row-text">
                      <strong>{i.name}</strong>
                      <small className="muted">{i.done ? `Done ${time(i.done.at)} by ${byName(i.done.by)}` : 'Not yet'}</small>
                    </span>
                    <span className="week" aria-label="The last 7 days">
                      {daily.days.map((d) => (
                        <span
                          key={d}
                          title={dayName(d)}
                          className={`day-dot ${d < i.since ? 'before' : i.doneDates.includes(d) ? 'yes' : d === daily.today ? 'today' : 'no'}`}
                        />
                      ))}
                    </span>
                  </button>
                  <button className="icon edit" aria-label={`Edit ${i.name}`} onClick={() => setEditing(i)}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {members.length > 0 && (
        <button className="primary add" onClick={() => setEditing({ memberId: defaultMember(order, me?.id) })}>
          Add a daily item
        </button>
      )}
      {editing && <ItemDialog item={'id' in editing ? editing : null} memberId={editing.memberId} onClose={() => setEditing(null)} />}
    </main>
  );
}

const defaultMember = (members: Member[], myId: number | undefined) => members.find((m) => m.userId === myId)?.id ?? members[0]?.id ?? null;
