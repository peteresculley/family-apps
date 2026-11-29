import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { Menu } from '../../../shared/Menu';
import { backOr, navigate } from '../../../shared/router';

const toLists = () => backOr('/t/lists');
import type { TodoItem, TodoList } from '../api';
import { addItem, assignItem, clearDone, deleteItem, deleteList, editItem, loadItems, moveItem, toggleItem, updateList, useStore } from '../store';
import { DragHandle } from '../DragHandle';
import { useReorder } from '../useReorder';

export function ListView({ id }: { id: number }) {
  const list = useStore((s) => s.lists.find((l) => l.id === id));
  const items = useStore((s) => s.items[id]);
  const [text, setText] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const open = items?.filter((i) => !i.done) ?? [];
  const done = items?.filter((i) => i.done) ?? [];
  const reorder = useReorder(open, scroller, moveItem);

  useEffect(() => void loadItems(id), [id]);

  if (!list) {
    return (
      <section className="main">
        <header className="bar">
          <button className="icon back" aria-label="Back" onClick={toLists}>
            <BackIcon />
          </button>
          <h2>Not found</h2>
        </header>
        <div className="empty-pane">This list doesn't exist or isn't shared with you.</div>
      </section>
    );
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    setText('');
    input.current?.focus(); // keep the keyboard up for the next item
    try {
      await addItem(id, t);
    } catch {
      setText((cur) => cur || t); // give the text back so nothing is lost
    }
  }

  return (
    <section className="main">
      <header className="bar">
        <button className="icon back" aria-label="Back" onClick={toLists}>
          <BackIcon />
        </button>
        <h2>
          {list.title}
          <small className="kind-label">{list.shared ? 'Shared' : 'Personal'}</small>
        </h2>
        <Menu
          items={[
            {
              label: list.repeatCount ? `Repeating items (${list.repeatCount})` : 'Repeating items',
              onClick: () => navigate(`/t/${id}/repeating`),
            },
            { label: 'Rename', onClick: () => setRenaming(true) },
            list.shared
              ? {
                  label: 'Make personal',
                  onClick: () => confirm('Make this list personal? Only you will see it.') && void updateList(id, { shared: false }),
                }
              : { label: 'Share with everyone', onClick: () => void updateList(id, { shared: true }) },
            ...(done.length ? [{ label: `Clear ${done.length} done`, onClick: () => clearDone(id) }] : []),
            {
              label: 'Delete list',
              danger: true,
              onClick: async () => {
                if (!confirm(`Delete "${list.title}" and all its items${list.shared ? ' for everyone' : ''}?`)) return;
                await deleteList(id);
                navigate('/t/lists', true);
              },
            },
          ]}
        />
      </header>
      <div className="items-scroll" ref={scroller}>
        <form className="add-row" onSubmit={add}>
          <input
            ref={input}
            className="text-input"
            placeholder="Add an item"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={500}
            enterKeyHint="done"
          />
          <button className="primary" disabled={!text.trim()}>
            Add
          </button>
        </form>
        {items === undefined ? null : (
          <>
            <ul className={`items ${reorder.dragging ? 'reordering' : ''}`} ref={reorder.listRef}>
              {open.map((i) => (
                <Item key={i.id} item={i} list={list} reorder={reorder} />
              ))}
            </ul>
            {open.length === 0 && <p className="hint">{done.length ? 'All done 🎉' : 'Nothing here yet.'}</p>}
            {done.length > 0 && (
              <>
                <div className="done-header">
                  <button className="ghost" onClick={() => setShowDone((v) => !v)}>
                    {showDone ? '▾' : '▸'} Done ({done.length})
                  </button>
                  <button className="ghost" onClick={() => clearDone(id)}>
                    Clear
                  </button>
                </div>
                {showDone && (
                  <ul className="items done">
                    {done.map((i) => (
                      <Item key={i.id} item={i} list={list} />
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>
      {renaming && <RenameDialog title={list.title} onSave={(title) => updateList(id, { title })} onClose={() => setRenaming(false)} />}
    </section>
  );
}

function Item({ item, list, reorder }: { item: TodoItem; list: TodoList; reorder?: ReturnType<typeof useReorder<TodoItem>> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);

  const row = reorder?.rowProps(item.id);

  function save() {
    setEditing(false);
    const t = text.trim();
    if (t && t !== item.text) editItem(item, t);
    else setText(item.text);
  }

  return (
    <li
      className={`item ${reorder ? 'has-handle' : ''} ${row?.className ?? ''}`}
      data-reorder-id={row?.['data-reorder-id']}
      style={row?.style}
    >
      {reorder && (
        <DragHandle {...reorder.handleProps(item.id)} />
      )}
      <input type="checkbox" checked={item.done} onChange={() => toggleItem(item)} aria-label={`Done: ${item.text}`} />
      {editing ? (
        <input
          autoFocus
          className="text-input item-edit"
          value={text}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              setText(item.text);
              setEditing(false);
            }
          }}
        />
      ) : (
        <button className="item-text" onClick={() => (item.done ? toggleItem(item) : setEditing(true))}>
          {item.text}
          {item.repeatId !== null && (
            <span className="repeat-mark" title="Repeating item" aria-label="(repeating)">
              <RepeatIcon />
            </span>
          )}
        </button>
      )}
      <Assignee item={item} list={list} />
      <button className="icon remove" aria-label={`Delete ${item.text}`} onClick={() => deleteItem(item)}>
        ✕
      </button>
    </li>
  );
}

/** Who the item is assigned to: a person outline when nobody, else their initial. Opens a picker. */
function Assignee({ item, list }: { item: TodoItem; list: TodoList }) {
  const people = useStore((s) => s.people);
  const me = useStore((s) => s.me);
  // On a personal list only its owner (you) can be assigned.
  const choices = list.shared ? people : people.filter((p) => p.id === me?.id);
  const who = people.find((p) => p.id === item.assignedTo);
  const mark = (on: boolean) => (on ? '✓ ' : '\u2003');
  return (
    <Menu
      label={who ? `Assigned to ${who.displayName}` : 'Assign'}
      button={
        who ? (
          <span className="assignee">{who.displayName.trim().charAt(0).toUpperCase() || '?'}</span>
        ) : (
          <PersonIcon />
        )
      }
      items={[
        { label: `${mark(item.assignedTo === null)}Nobody`, onClick: () => assignItem(item, null) },
        ...choices.map((p) => ({
          label: `${mark(item.assignedTo === p.id)}${p.id === me?.id ? `${p.displayName} (me)` : p.displayName}`,
          onClick: () => assignItem(item, p.id),
        })),
      ]}
    />
  );
}

function RenameDialog({ title, onSave, onClose }: { title: string; onSave: (t: string) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title="Rename list" onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await onSave(value.trim());
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed');
          }
        }}
      >
        <input autoFocus className="text-input" value={value} maxLength={100} onChange={(e) => setValue(e.target.value)} />
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!value.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export const RepeatIcon = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M17 2l4 4-4 4" />
    <path d="M3 11V9a3 3 0 0 1 3-3h15" />
    <path d="M7 22l-4-4 4-4" />
    <path d="M21 13v2a3 3 0 0 1-3 3H3" />
  </svg>
);

export const PersonIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c0-4 4-6 8-6s8 2 8 6" />
  </svg>
);

export const BackIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 18l-6-6 6-6" />
  </svg>
);
