import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Dialog } from '../../../shared/Dialog';
import type { Priority, ShoppingItem, ShoppingPast } from '../api';
import {
  addShopping,
  clearBought,
  deleteShopping,
  editShopping,
  forgetShopping,
  moveShopping,
  nameKey,
  priorityRank,
  toggleBought,
  useStore,
} from '../store';
import { DragHandle } from '../DragHandle';
import { useReorder } from '../useReorder';

type Sort = 'added' | 'name' | 'label';
const SORTS: { value: Sort; label: string }[] = [
  { value: 'added', label: 'My order' }, // new items go last; drag to change
  { value: 'label', label: 'By label' },
  { value: 'name', label: 'A–Z' },
];
const SORT_KEY = 'todo.shopping.sort';
const savedSort = (): Sort => {
  const v = localStorage.getItem(SORT_KEY);
  return SORTS.some((s) => s.value === v) ? (v as Sort) : 'added';
};

const PRIORITIES: { value: Priority; label: string }[] = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

const byName = (a: { text: string }, b: { text: string }) => a.text.localeCompare(b.text, undefined, { sensitivity: 'base' });
const hasLabel = (i: ShoppingItem, label: string) => i.labels.some((l) => nameKey(l) === nameKey(label));

/** Every label in use, on the list or in the history, alphabetically (one spelling each). */
function useKnownLabels() {
  const items = useStore((s) => s.shopping);
  const history = useStore((s) => s.history);
  return useMemo(() => {
    const seen = new Map<string, string>();
    for (const x of [...items, ...history]) for (const l of x.labels) if (!seen.has(nameKey(l))) seen.set(nameKey(l), l);
    return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }, [items, history]);
}

export function Shopping() {
  const items = useStore((s) => s.shopping);
  const [sort, setSortState] = useState<Sort>(savedSort);
  const [filter, setFilter] = useState<string | null>(null);
  const [priority, setPriority] = useState<Priority | null>(null);
  const [showBought, setShowBought] = useState(false);
  const [editing, setEditing] = useState<ShoppingItem | null>(null);
  const scroller = useRef<HTMLElement>(null);

  const setSort = (s: Sort) => {
    localStorage.setItem(SORT_KEY, s);
    setSortState(s);
  };

  const open = items.filter((i) => !i.bought);
  const bought = items.filter((i) => i.bought);
  // Labels on what's still to buy, for the filter chips.
  const openLabels = useMemo(() => {
    const seen = new Map<string, string>();
    for (const i of open) for (const l of i.labels) if (!seen.has(nameKey(l))) seen.set(nameKey(l), l);
    return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }, [open]);
  const activeFilter = filter && openLabels.some((l) => nameKey(l) === nameKey(filter)) ? filter : null;
  const shown = open.filter((i) => (!activeFilter || hasLabel(i, activeFilter)) && (!priority || i.priority === priority));

  // Every view puts high priority first, then medium, then low (the store keeps them in that order already).
  // By label: each item goes under its first label (labels A–Z, unlabelled last), in the order added within each.
  const groups: { title: string | null; items: ShoppingItem[] }[] =
    sort === 'added'
      ? [{ title: null, items: shown }]
      : sort === 'name'
        ? [{ title: null, items: [...shown].sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || byName(a, b)) }]
        : (() => {
            const map = new Map<string, { title: string; items: ShoppingItem[] }>();
            const none: ShoppingItem[] = [];
            for (const i of shown) {
              const first = i.labels[0];
              if (!first) {
                none.push(i);
                continue;
              }
              const g = map.get(nameKey(first)) ?? { title: first, items: [] };
              g.items.push(i);
              map.set(nameKey(first), g);
            }
            const out: { title: string | null; items: ShoppingItem[] }[] = [...map.values()]
              .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
            if (none.length) out.push({ title: map.size ? 'No label' : null, items: none });
            return out;
          })();

  return (
    <main className="shopping" ref={scroller}>
      <AddItem />
      {open.length > 0 && (
        <div className="shop-tools">
          <div className="chips" role="group" aria-label="Show only">
            {openLabels.length > 0 && (
              <>
                <button className={`chip ${!activeFilter ? 'on' : ''}`} onClick={() => setFilter(null)}>
                  All
                </button>
                {openLabels.map((l) => (
                  <button
                    key={l}
                    className={`chip ${activeFilter === l ? 'on' : ''}`}
                    onClick={() => setFilter(activeFilter === l ? null : l)}
                  >
                    {l}
                  </button>
                ))}
              </>
            )}
          </div>
          <select
            className="text-input sort"
            value={priority ?? ''}
            onChange={(e) => setPriority((e.target.value || null) as Priority | null)}
            aria-label="Show priority"
          >
            <option value="">All priorities</option>
            {PRIORITIES.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label} only
              </option>
            ))}
          </select>
          <select className="text-input sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort">
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      )}
      {groups.map((g, n) => (
        <section key={g.title ?? `g${n}`}>
          {g.title && <h3 className="group-title">{g.title}</h3>}
          {/* One list per priority, shown without a gap, so dragging stays within the item's priority. */}
          {PRIORITIES.map(({ value }) => {
            const items = g.items.filter((i) => i.priority === value);
            return items.length ? (
              <Group key={value} items={items} grouped={sort === 'label'} draggable={sort !== 'name'} scroller={scroller} onEdit={setEditing} />
            ) : null;
          })}
        </section>
      ))}
      {open.length === 0 && <p className="hint">{bought.length ? 'Got everything 🎉' : 'Nothing to buy. Add something above.'}</p>}
      {open.length > 0 && shown.length === 0 && (
        <p className="hint">Nothing{priority ? ` with ${priority} priority` : ''}{activeFilter ? ` labelled ${activeFilter}` : ''} to buy.</p>
      )}
      {bought.length > 0 && (
        <>
          <div className="done-header">
            <button className="ghost" onClick={() => setShowBought((v) => !v)}>
              {showBought ? '▾' : '▸'} Bought ({bought.length})
            </button>
            <button className="ghost" onClick={clearBought}>
              Clear
            </button>
          </div>
          {showBought && (
            <ul className="items done">
              {bought.map((i) => (
                <Row key={i.id} item={i} grouped={false} onEdit={() => setEditing(i)} />
              ))}
            </ul>
          )}
        </>
      )}
      {editing && <EditDialog item={items.find((i) => i.id === editing.id) ?? editing} onClose={() => setEditing(null)} />}
    </main>
  );
}

/** The add box. As you type it suggests things bought before; picking one (or typing the same name) brings back its labels. */
function AddItem() {
  const items = useStore((s) => s.shopping);
  const history = useStore((s) => s.history);
  const [text, setText] = useState('');
  const [quantity, setQuantity] = useState('');
  const [focused, setFocused] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const suggestions = useMemo(() => {
    const q = nameKey(text);
    if (!q) return [];
    const onList = new Set(items.filter((i) => !i.bought).map((i) => nameKey(i.text)));
    const rank = (h: ShoppingPast) => {
      const k = nameKey(h.text);
      if (k.startsWith(q)) return 0;
      if (k.split(' ').some((w) => w.startsWith(q))) return 1;
      return k.includes(q) ? 2 : -1;
    };
    return history
      .filter((h) => !onList.has(nameKey(h.text)))
      .map((h) => ({ h, r: rank(h) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r) // stable: most often bought first within a rank
      .slice(0, 6)
      .map((x) => x.h);
  }, [text, items, history]);

  async function add(t: string) {
    t = t.trim();
    if (!t) return;
    const q = quantity.trim();
    setText('');
    setQuantity('');
    input.current?.focus(); // keep the keyboard up for the next item
    try {
      await addShopping(t, q);
    } catch {
      // Give it back so nothing is lost.
      setText((cur) => cur || t);
      setQuantity((cur) => cur || q);
    }
  }

  return (
    <div className="shop-add">
      <form
        className="add-row"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void add(text);
        }}
      >
        <input
          ref={input}
          className="text-input"
          placeholder="Add something to buy"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          maxLength={200}
          enterKeyHint="done"
          autoComplete="off"
        />
        <input
          className="text-input qty-add"
          placeholder="1"
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)}
          maxLength={30}
          enterKeyHint="done"
          autoComplete="off"
          aria-label="Quantity"
        />
        <button className="primary" disabled={!text.trim()}>
          Add
        </button>
      </form>
      {focused && suggestions.length > 0 && (
        // Mouse-down would blur the input (and hide this) before the click lands.
        <ul className="suggestions" onMouseDown={(e) => e.preventDefault()}>
          {suggestions.map((h) => (
            <li key={h.text}>
              <button className="suggestion" onClick={() => void add(h.text)}>
                <span className="suggestion-text">{h.text}</span>
                {h.labels.map((l) => (
                  <span key={l} className="label">
                    {l}
                  </span>
                ))}
              </button>
              <button
                className="icon forget"
                aria-label={`Forget ${h.text}`}
                title="Stop suggesting this"
                onClick={() => confirm(`Stop suggesting "${h.text}"?`) && forgetShopping(h.text)}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Items still to buy of one priority, in one group (the whole list, or one label). In "My order" and "By label" they can be dragged
 * by their handle; that changes the one shared order, so within a group or a filtered view an item lands next to the
 * items shown around it.
 */
function Group(props: {
  items: ShoppingItem[];
  grouped: boolean;
  draggable: boolean;
  scroller: RefObject<HTMLElement | null>;
  onEdit: (i: ShoppingItem) => void;
}) {
  const reorder = useReorder(props.items, props.scroller, moveShopping);
  return (
    <ul className={`items ${reorder.dragging ? 'reordering' : ''}`} ref={reorder.listRef}>
      {props.items.map((i) => (
        <Row key={i.id} item={i} grouped={props.grouped} onEdit={() => props.onEdit(i)} reorder={props.draggable ? reorder : undefined} />
      ))}
    </ul>
  );
}

function Row({
  item,
  grouped,
  onEdit,
  reorder,
}: {
  item: ShoppingItem;
  grouped: boolean;
  onEdit: () => void;
  reorder?: ReturnType<typeof useReorder<ShoppingItem>>;
}) {
  // Under a label heading, that first label goes without saying.
  const labels = grouped ? item.labels.slice(1) : item.labels;
  const row = reorder?.rowProps(item.id);
  return (
    <li
      className={`item ${reorder ? 'has-handle' : ''} ${item.bought ? '' : `prio-${item.priority}`} ${row?.className ?? ''}`}
      data-reorder-id={row?.['data-reorder-id']}
      style={row?.style}
    >
      {reorder && <DragHandle {...reorder.handleProps(item.id)} />}
      <input type="checkbox" checked={item.bought} onChange={() => toggleBought(item)} aria-label={`Bought: ${item.text}`} />
      <button className="item-text" onClick={() => (item.bought ? toggleBought(item) : onEdit())}>
        {item.text}
        {labels.length > 0 && (
          <span className="item-labels">
            {labels.map((l) => (
              <span key={l} className="label">
                {l}
              </span>
            ))}
          </span>
        )}
      </button>
      <Quantity item={item} />
      <button className="icon remove" aria-label={`Delete ${item.text}`} onClick={() => deleteShopping(item)}>
        ✕
      </button>
    </li>
  );
}

/** Optional, any text. Saved when you leave the box or press Enter. */
function Quantity({ item }: { item: ShoppingItem }) {
  const [value, setValue] = useState(item.quantity);
  const focused = useRef(false);
  // Follow changes from elsewhere, unless you're typing in it.
  useEffect(() => {
    if (!focused.current) setValue(item.quantity);
  }, [item.quantity]);

  if (item.bought) return item.quantity ? <span className="qty-done">{item.quantity}</span> : null;
  const save = () => {
    const v = value.trim().replace(/\s+/g, ' ');
    setValue(v);
    if (v !== item.quantity) editShopping(item, { quantity: v });
  };
  return (
    <input
      className="qty"
      placeholder="1"
      value={value}
      maxLength={30}
      enterKeyHint="done"
      autoComplete="off"
      aria-label={`Quantity of ${item.text}`}
      onChange={(e) => setValue(e.target.value)}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        save();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          setValue(item.quantity);
          focused.current = false;
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function EditDialog({ item, onClose }: { item: ShoppingItem; onClose: () => void }) {
  const known = useKnownLabels();
  const [text, setText] = useState(item.text);
  const [labels, setLabels] = useState(item.labels);
  const [priority, setPriority] = useState(item.priority);
  const [newLabel, setNewLabel] = useState('');
  const has = (l: string) => labels.some((x) => nameKey(x) === nameKey(l));
  const addLabel = (l: string) => {
    const v = l.trim().replace(/\s+/g, ' ').slice(0, 30);
    if (v && !has(v)) setLabels((ls) => [...ls, v]);
  };
  const others = known.filter((l) => !has(l));

  function save(e: FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    const all = newLabel.trim() && !has(newLabel) ? [...labels, newLabel.trim()] : labels; // typed but not added yet
    const patch: { text?: string; labels?: string[]; priority?: Priority } = {};
    if (t !== item.text) patch.text = t;
    if (JSON.stringify(all) !== JSON.stringify(item.labels)) patch.labels = all;
    if (priority !== item.priority) patch.priority = priority;
    if (Object.keys(patch).length) editShopping(item, patch);
    onClose();
  }

  return (
    <Dialog title="Edit item" onClose={onClose}>
      <form className="dialog-form" onSubmit={save}>
        <label>
          Name
          <input className="text-input" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="label-editor">
          <span className="field-name">Priority</span>
          <div className="chips" role="radiogroup" aria-label="Priority">
            {[...PRIORITIES].reverse().map((p) => (
              <button
                type="button"
                key={p.value}
                role="radio"
                aria-checked={priority === p.value}
                className={`chip prio-chip-${p.value} ${priority === p.value ? 'on' : ''}`}
                onClick={() => setPriority(p.value)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
        <div className="label-editor">
          <span className="field-name">Labels {labels.length > 1 && <small>(the first one groups it)</small>}</span>
          {labels.length > 0 && (
            <div className="chips">
              {labels.map((l) => (
                <button type="button" key={l} className="chip on" onClick={() => setLabels((ls) => ls.filter((x) => x !== l))}>
                  {l} ✕
                </button>
              ))}
            </div>
          )}
          <div className="add-label">
            <input
              className="text-input"
              placeholder="New label, e.g. a shop or aisle"
              value={newLabel}
              maxLength={30}
              onChange={(e) => setNewLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addLabel(newLabel);
                  setNewLabel('');
                }
              }}
            />
            <button
              type="button"
              className="ghost"
              disabled={!newLabel.trim()}
              onClick={() => {
                addLabel(newLabel);
                setNewLabel('');
              }}
            >
              Add
            </button>
          </div>
          {others.length > 0 && (
            <div className="chips">
              {others.map((l) => (
                <button type="button" key={l} className="chip" onClick={() => addLabel(l)}>
                  + {l}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="dialog-actions">
          <button
            type="button"
            className="ghost danger-text"
            onClick={() => {
              deleteShopping(item);
              onClose();
            }}
          >
            Delete
          </button>
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!text.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
