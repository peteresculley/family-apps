import { useState } from 'react';
import type { Member } from '../api';
import { CheckRow } from '../CheckRow';
import { ItemDialog } from '../ItemDialog';
import { dayLabel } from '../stats';
import { toggle, toggleEvent, useStore } from '../store';

/** Today's list, by person: what the calendar has for today, then the daily items. Anyone checks anything off; checked items stay until the day is over. */
export function DailyPage() {
  const daily = useStore((s) => s.daily);
  const members = useStore((s) => s.members);
  const me = useStore((s) => s.me);
  const [editing, setEditing] = useState<{ item: { id: number; name: string } | null; memberId: number | null; date?: string } | null>(null);
  if (!daily) return null;

  // The person signed in first, then the family's own order.
  const order = [...members].sort((a, b) => Number(b.userId === me?.id) - Number(a.userId === me?.id));
  const groups = order
    .map((m) => ({ member: m, items: daily.items.filter((i) => i.memberId === m.id), events: daily.events.filter((e) => e.memberId === m.id) }))
    .filter((g) => g.items.length || g.events.length);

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
      {groups.map(({ member, items, events }) => {
        const all = [...events, ...items];
        const done = all.filter((i) => i.done).length;
        return (
          <section key={member.id}>
            <h3 className="section person">
              <span>{member.name}</span>
              <span className={done === all.length ? 'all-done' : ''}>
                {done} of {all.length}
              </span>
            </h3>
            <ul className="rows">
              {events.map((e) => (
                <CheckRow key={`e${e.id}`} item={e} note="Only today" onToggle={() => void toggleEvent(e)} onEdit={() => setEditing({ item: e, memberId: e.memberId, date: e.date })} />
              ))}
              {items.map((i) => (
                <CheckRow key={i.id} item={i} note="Not yet" onToggle={() => void toggle(i)} onEdit={() => setEditing({ item: i, memberId: i.memberId })}>
                  <span className="week" aria-label="The last 7 days">
                    {daily.days.map((d) => (
                      <span
                        key={d}
                        title={dayLabel(d)}
                        className={`day-dot ${d < i.since ? 'before' : i.doneDates.includes(d) ? 'yes' : d === daily.today ? 'today' : 'no'}`}
                      />
                    ))}
                  </span>
                </CheckRow>
              ))}
            </ul>
          </section>
        );
      })}
      {members.length > 0 && (
        <button className="primary add" onClick={() => setEditing({ item: null, memberId: defaultMember(members, me?.id) })}>
          Add a daily item
        </button>
      )}
      {editing && <ItemDialog {...editing} onClose={() => setEditing(null)} />}
    </main>
  );
}

/** Who something new is for: the person signed in, if they're in the family. */
export const defaultMember = (members: Member[], myId: number | undefined) => members.find((m) => m.userId === myId)?.id ?? members[0]?.id ?? null;
