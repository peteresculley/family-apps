import { useEffect } from 'react';
import { Toast } from './components/Toast';
import { ChatList } from './pages/ChatList';
import { ChatView } from './pages/ChatView';
import { activeConversationId, usePath } from './router';
import { setActive, useStore } from './store';

export function App() {
  const phase = useStore((s) => s.phase);
  const path = usePath();
  const activeId = activeConversationId(path);
  const unread = useStore((s) => s.conversations.reduce((n, c) => n + c.unread, 0));

  useEffect(() => {
    if (phase === 'ready') setActive(activeId);
  }, [phase, activeId]);

  useEffect(() => {
    document.title = unread ? `(${unread}) Messages` : 'Messages';
  }, [unread]);

  if (phase === 'loading') return <div className="splash" />;

  return (
    <div className={`layout ${activeId ? 'has-active' : ''}`}>
      <ChatList activeId={activeId} />
      {activeId ? <ChatView key={activeId} id={activeId} /> : <div className="empty-pane">Pick a chat</div>}
      <Toast />
    </div>
  );
}
