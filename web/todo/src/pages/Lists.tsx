import { useState, type FormEvent } from 'react';
import { Menu } from '../../../shared/Menu';
import { navigate } from '../../../shared/router';
import type { TodoList } from '../api';
import { createList, logout, useStore } from '../store';

export function Lists({ activeId }: { activeId: number | null }) {
  const lists = useStore((s) => s.lists);
  const connected = useStore((s) => s.connected);
  const [title, setTitle] = useState('');
  const [shared, setShared] = useState(true);
  const [busy, setBusy] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const list = await createList(title.trim(), shared);
      setTitle('');
      navigate(`/t/${list.id}`);
    } finally {
      setBusy(false);
    }
  }

  const section = (name: string, items: TodoList[]) =>
    items.length > 0 && (
      <>
        <li className="section">{name}</li>
        {items.map((l) => (
          <li key={l.id}>
            <button className={`list-row ${l.id === activeId ? 'active' : ''}`} onClick={() => navigate(`/t/${l.id}`)}>
              <span className="list-title">{l.title}</span>
              {l.openCount > 0 && <span className="count">{l.openCount}</span>}
            </button>
          </li>
        ))}
      </>
    );

  return (
    <aside className="side">
      <header className="bar">
        <h1>Lists</h1>
        {!connected && <span className="status">connecting…</span>}
        <Menu items={[{ label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
      </header>
      <ul className="lists">
        {section('Shared', lists.filter((l) => l.shared))}
        {section('Personal', lists.filter((l) => !l.shared))}
        {lists.length === 0 && <li className="hint">No lists yet. Start one below, e.g. “Shopping”.</li>}
      </ul>
      <form className="add-row new-list" onSubmit={add}>
        <input className="text-input" placeholder="New list" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} />
        <select
          className="text-input kind"
          value={shared ? 'shared' : 'personal'}
          onChange={(e) => setShared(e.target.value === 'shared')}
          aria-label="Who sees it"
        >
          <option value="shared">Shared</option>
          <option value="personal">Personal</option>
        </select>
        <button className="primary" disabled={busy || !title.trim()}>
          Add
        </button>
      </form>
    </aside>
  );
}
