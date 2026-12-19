import { useState } from 'react';
import { RELATIONSHIPS, relationshipLabel } from '../../../../server/src/relationships';
import type { Member } from '../api';
import { MemberDialog } from '../MemberDialog';
import { useStore } from '../store';
import { age } from '../time';

/** The family, by relationship. Other apps use this list (Sleep tracks our children). */
export function FamilyList() {
  const members = useStore((s) => s.members);
  const people = useStore((s) => s.people);
  const [editing, setEditing] = useState<Member | 'new' | null>(null);
  const groups = RELATIONSHIPS.map((r) => ({ title: r.plural, list: members.filter((m) => m.relationship === r.key) }));

  return (
    <main className="content">
      {members.length === 0 && <p className="hint">Add the family: the Sleep app tracks our children here.</p>}
      {groups.map(
        (g) =>
          g.list.length > 0 && (
            <section key={g.title}>
              <h3 className="section">{g.title}</h3>
              <ul className="rows">
                {g.list.map((m) => {
                  const account = people.find((p) => p.id === m.userId);
                  return (
                    <li key={m.id}>
                      <button className="row" onClick={() => setEditing(m)}>
                        <span className={`avatar ${m.relationship === 'child' ? 'child' : ''}`}>{m.name.slice(0, 1).toUpperCase()}</span>
                        <span className="row-text">
                          <strong>{m.name}</strong>
                          <small className="muted">
                            {[m.birthDate && age(m.birthDate), account && `signs in as ${account.displayName}`].filter(Boolean).join(' · ') ||
                              relationshipLabel(m.relationship)}
                          </small>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
      )}
      <button className="primary add" onClick={() => setEditing('new')}>
        Add someone
      </button>
      {editing && <MemberDialog member={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </main>
  );
}
