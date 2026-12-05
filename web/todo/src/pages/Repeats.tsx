import { useEffect, useState, type FormEvent } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { backOr } from '../../../shared/router';
import type { RepeatFields, RepeatUnit, TodoList, TodoRepeat } from '../api';
import { addRepeat, deleteRepeat, loadRepeats, updateRepeat, useStore } from '../store';
import { BackIcon, RepeatIcon } from './ListView';

// A list's repeating items (/t/<id>/repeating), reached from the list's menu. Each one adds an ordinary item to the
// list on schedule (the server does that), unless the item it added last time is still open. An "after done" one
// counts from when the last item was checked off or deleted instead of keeping a fixed schedule.

export function Repeats({ id }: { id: number }) {
  const list = useStore((s) => s.lists.find((l) => l.id === id));
  const repeats = useStore((s) => s.repeats[id]);
  const [text, setText] = useState('');
  /** The dialog: a new repeating item (with the text typed so far) or one being edited. */
  const [editing, setEditing] = useState<{ repeat?: TodoRepeat; text: string } | null>(null);
  const toList = () => backOr(`/t/${id}`);

  useEffect(() => void loadRepeats(id), [id]);

  if (!list) {
    return (
      <section className="main">
        <header className="bar">
          <button className="icon back" aria-label="Back" onClick={toList}>
            <BackIcon />
          </button>
          <h2>Not found</h2>
        </header>
        <div className="empty-pane">This list doesn't exist or isn't shared with you.</div>
      </section>
    );
  }

  function add(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setEditing({ text: text.trim() });
  }

  return (
    <section className="main">
      <header className="bar">
        <button className="icon back" aria-label="Back to the list" onClick={toList}>
          <BackIcon />
        </button>
        <h2>
          {list.title}
          <small className="kind-label">Repeating items</small>
        </h2>
        <button className="ghost" onClick={toList}>
          Done
        </button>
      </header>
      <div className="items-scroll">
        <form className="add-row" onSubmit={add}>
          <input
            className="text-input"
            placeholder="Add a repeating item"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={500}
            enterKeyHint="next"
          />
          <button className="primary" disabled={!text.trim()}>
            Add
          </button>
        </form>
        {repeats && (
          <>
            <ul className="items">
              {repeats.map((r) => (
                <RepeatRow key={r.id} repeat={r} onClick={() => setEditing({ repeat: r, text: r.text })} />
              ))}
            </ul>
            <p className="hint">
              {repeats.length === 0 && 'Nothing repeats on this list yet. '}
              Each repeating item is added to the list on its day, unless the one added last time is still open. Items it adds
              can be checked off or deleted as usual. One set to count from when it's done comes back that long after the last
              one was checked off or deleted.
            </p>
          </>
        )}
      </div>
      {editing && (
        <RepeatDialog
          list={list}
          repeat={editing.repeat}
          text={editing.text}
          onSaved={() => !editing.repeat && setText('')}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

function RepeatRow({ repeat, onClick }: { repeat: TodoRepeat; onClick: () => void }) {
  const people = useStore((s) => s.people);
  const who = people.find((p) => p.id === repeat.assignedTo);
  return (
    <li className="item repeat-row">
      <span className="repeat-icon">
        <RepeatIcon size={18} />
      </span>
      <button className="item-text" onClick={onClick}>
        {repeat.text}
        <small className="repeat-when">
          {describeSchedule(repeat)} · {repeat.nextDate ? `next ${describeDay(repeat.nextDate)}` : 'on the list now'}
        </small>
      </button>
      {who && <span className="assignee" title={`Assigned to ${who.displayName}`}>{who.displayName.trim().charAt(0).toUpperCase() || '?'}</span>}
    </li>
  );
}

function RepeatDialog({
  list,
  repeat,
  text: initialText,
  onSaved,
  onClose,
}: {
  list: TodoList;
  repeat?: TodoRepeat;
  text: string;
  onSaved: () => void;
  onClose: () => void;
}) {
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  // On a personal list only its owner (you) can be assigned.
  const choices = list.shared ? people : people.filter((p) => p.id === me?.id);
  const [text, setText] = useState(initialText);
  const [every, setEvery] = useState(String(repeat?.every ?? 1));
  const [unit, setUnit] = useState<RepeatUnit>(repeat?.unit ?? 'week');
  const [startDate, setStartDate] = useState(repeat?.startDate ?? today());
  const [afterDone, setAfterDone] = useState(repeat?.afterDone ?? false);
  const [assignedTo, setAssignedTo] = useState<number | null>(repeat?.assignedTo ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const n = Number(every);
  const valid = text.trim() && Number.isInteger(n) && n >= 1 && n <= 999 && /^\d{4}-\d{2}-\d{2}$/.test(startDate);

  async function run(f: () => Promise<void>) {
    setBusy(true);
    try {
      await f();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
      setBusy(false);
    }
  }

  function save(e: FormEvent) {
    e.preventDefault();
    if (!valid) return;
    const fields: RepeatFields = { text: text.trim(), every: n, unit, startDate, afterDone, assignedTo };
    void run(async () => {
      if (repeat) await updateRepeat(repeat, fields);
      else await addRepeat(list.id, fields);
      onSaved();
    });
  }

  const startsNow = !repeat && startDate <= today();
  return (
    <Dialog title={repeat ? 'Repeating item' : 'New repeating item'} onClose={onClose}>
      <form className="dialog-form" onSubmit={save}>
        <label>
          Item
          <input autoFocus={!repeat} className="text-input" value={text} maxLength={500} onChange={(e) => setText(e.target.value)} />
        </label>
        <label>
          Repeats
          <span className="repeat-every">
            Every
            <input
              className="text-input every-input"
              type="number"
              inputMode="numeric"
              min={1}
              max={999}
              value={every}
              onChange={(e) => setEvery(e.target.value)}
            />
            <select className="text-input" value={unit} onChange={(e) => setUnit(e.target.value as RepeatUnit)}>
              {(['day', 'week', 'month', 'year'] as const).map((u) => (
                <option key={u} value={u}>
                  {n === 1 ? u : `${u}s`}
                </option>
              ))}
            </select>
          </span>
        </label>
        <label>
          Counting from
          <select className="text-input" value={afterDone ? 'done' : 'schedule'} onChange={(e) => setAfterDone(e.target.value === 'done')}>
            <option value="schedule">A fixed schedule</option>
            <option value="done">When the last one is done</option>
          </select>
        </label>
        <label>
          {!repeat ? 'First time' : afterDone ? 'Not before' : 'Schedule starts'}
          <input className="text-input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
        </label>
        <label>
          Assigned to
          <select
            className="text-input"
            value={assignedTo ?? ''}
            onChange={(e) => setAssignedTo(e.target.value === '' ? null : Number(e.target.value))}
          >
            <option value="">Nobody</option>
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === me?.id ? `${p.displayName} (me)` : p.displayName}
              </option>
            ))}
          </select>
        </label>
        {valid && (
          <p className="hint repeat-summary">
            {describeSchedule({ every: n, unit, startDate, afterDone })}
            {startsNow ? ', starting with one added now.' : `, first on ${describeDay(startDate)}.`}
          </p>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {repeat && (
            <button
              type="button"
              className="ghost danger-text"
              disabled={busy}
              onClick={() => confirm(`Stop repeating "${repeat.text}"? Items already on the list stay.`) && void run(() => deleteRepeat(repeat))}
            >
              Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!valid || busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------- dates (YYYY-MM-DD, local) ----------

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const toDate = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/** "Every week on Monday", "Every 2 months on the 15th", "Every day", "2 weeks after the last one is done". */
function describeSchedule({ every, unit, startDate, afterDone }: Pick<TodoRepeat, 'every' | 'unit' | 'startDate' | 'afterDone'>) {
  if (afterDone) return `${every === 1 ? `A ${unit}` : `${every} ${unit}s`} after the last one is done`;
  const base = every === 1 ? `Every ${unit}` : `Every ${every} ${unit}s`;
  const d = toDate(startDate);
  if (unit === 'week') return `${base} on ${d.toLocaleDateString(undefined, { weekday: 'long' })}`;
  if (unit === 'month') return `${base} on the ${ordinal(d.getDate())}`;
  if (unit === 'year') return `${base} on ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}`;
  return base;
}

/** "today", "tomorrow", or "Mon 7 Dec" (with the year when it isn't this year). */
function describeDay(s: string) {
  const t = today();
  if (s === t) return 'today';
  const tomorrow = toDate(t);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const d = toDate(s);
  if (d.getTime() === tomorrow.getTime()) return 'tomorrow';
  return d.toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }),
  });
}

function ordinal(n: number) {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${s}`;
}
