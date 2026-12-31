import { feedbackItem } from '../../../shared/Feedback';
import { Menu } from '../../../shared/Menu';
import { Avatar } from '../components/Avatar';
import { NotificationBar } from '../components/NotificationBar';
import { formatListTime, messageText } from '../format';
import { navigate } from '../router';
import { conversationTitle, logout, useStore } from '../store';
import type { Message } from '../types';

export function ChatList({ activeId }: { activeId: number | null }) {
  const s = useStore((s) => s);
  return (
    <aside className="side chat-list">
      <header className="bar">
        <h1>Chats</h1>
        {!s.connected && <span className="status">connecting…</span>}
        <Menu items={[feedbackItem, { label: 'Sign out', onClick: () => confirm('Sign out on this device?') && logout() }]} />
      </header>
      <NotificationBar />
      <ul>
        {s.conversations.map((c) => {
          const title = conversationTitle(c, s);
          return (
            <li key={c.id}>
              <button className={`chat-row ${c.id === activeId ? 'active' : ''}`} onClick={() => navigate(`/c/${c.id}`)}>
                <Avatar conversation={c} title={title} />
                <div className="chat-row-main">
                  <div className="chat-row-top">
                    <span className="chat-title">{title}</span>
                    {c.lastMessage && <time>{formatListTime(c.lastMessage.createdAt)}</time>}
                  </div>
                  <div className="chat-row-bottom">
                    <span className="preview">{preview(c.lastMessage, s.me?.id)}</span>
                    {c.unread > 0 && <span className="badge">{c.unread}</span>}
                  </div>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

function preview(m: Message | null, meId: number | undefined) {
  if (!m) return 'No messages yet';
  const who = m.senderId === meId ? 'You: ' : '';
  return who + messageText(m);
}
