import { useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { RELATIONSHIPS } from '../../../server/src/relationships';
import type { Member, Relationship } from './api';
import { removeMember, saveMember, useStore } from './store';

export function MemberDialog({ member, onClose }: { member: Member | null; onClose: () => void }) {
  const people = useStore((s) => s.people);
  const members = useStore((s) => s.members);
  const [name, setName] = useState(member?.name ?? '');
  const [relationship, setRelationship] = useState<Relationship>(member?.relationship ?? 'child');
  const [birthDate, setBirthDate] = useState(member?.birthDate ?? '');
  const [userId, setUserId] = useState(member?.userId ? String(member.userId) : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Accounts not linked to someone else already.
  const accounts = people.filter((p) => !members.some((m) => m.userId === p.id && m.id !== member?.id));

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    try {
      await f();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      setBusy(false);
    }
  }

  return (
    <Dialog title={member ? `Edit ${member.name}` : 'Add someone'} onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            saveMember(member?.id ?? null, {
              name: name.trim(),
              relationship,
              birthDate: birthDate || null,
              userId: userId ? Number(userId) : null,
            }),
          );
        }}
      >
        <label>
          Name
          <input autoFocus={!member} className="text-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Relationship (seen from our children)
          <select className="text-input" value={relationship} onChange={(e) => setRelationship(e.target.value as Relationship)}>
            {RELATIONSHIPS.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Birth date (optional)
          <input className="text-input" type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} />
        </label>
        <label>
          Signs in as
          <select className="text-input" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">Nobody (no account)</option>
            {accounts.map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName}
              </option>
            ))}
          </select>
        </label>
        {relationship === 'child' && <p className="fineprint">Our children show up in the Sleep app.</p>}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {member && (
            <button
              type="button"
              className="ghost danger-text"
              disabled={busy}
              onClick={() =>
                confirm(
                  member.relationship === 'child'
                    ? `Remove ${member.name} and their whole sleep log, for everyone? This cannot be undone.`
                    : `Remove ${member.name} from the family list?`,
                ) && void run(() => removeMember(member.id))
              }
            >
              Remove
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !name.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
