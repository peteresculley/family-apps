import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { Menu } from '../../../shared/Menu';
import { back, navigate } from '../../../shared/router';
import type { TodoItem } from '../api';
import { addItem, clearDone, deleteItem, deleteList, editItem, loadItems, toggleItem, updateList, useStore } from '../store';

export function ListView({ id }: { id: number }) {
  const list = useStore((s) => s.lists.find((l) => l.id === id));
  const items = useStore((s) => s.items[id]);
  const [text, setText] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => void loadItems(id), [id]);

  if (!list) {
    return (
      <section className="main">
        <header className="bar">
          <button className="icon back" aria-label="Back" onClick={back}>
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

  const open = items?.filter((i) => !i.done) ?? [];
  const done = items?.filter((i) => i.done) ?? [];

  return (
    <section className="main">
      <header className="bar">
        <button className="icon back" aria-label="Back" onClick={back}>
          <BackIcon />
        </button>
        <h2>
          {list.title}
          <small className="kind-label">{list.shared ? 'Shared' : 'Personal'}</small>
        </h2>
        <Menu
          items={[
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
                navigate('/t/', true);
              },
            },
          ]}
        />
      </header>
      <div className="items-scroll">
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
            <ul className="items">
              {open.map((i) => (
                <Item key={i.id} item={i} />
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
                      <Item key={i.id} item={i} />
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

function Item({ item }: { item: TodoItem }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);

  function save() {
    setEditing(false);
    const t = text.trim();
    if (t && t !== item.text) editItem(item, t);
    else setText(item.text);
  }

  return (
    <li className="item">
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
        </button>
      )}
      <button className="icon remove" aria-label={`Delete ${item.text}`} onClick={() => deleteItem(item)}>
        ✕
      </button>
    </li>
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

const BackIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 18l-6-6 6-6" />
  </svg>
);
