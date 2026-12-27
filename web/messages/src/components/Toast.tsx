import { messageText } from '../format';
import { navigate } from '../router';
import { conversationTitle, dismissToast, useStore } from '../store';
import { Avatar } from './Avatar';

/** A new message in another chat than the one that is open. */
export function Toast() {
  const s = useStore((s) => s);
  const m = s.toast;
  const conv = m && s.conversations.find((c) => c.id === m.conversationId);
  if (!conv) return null;
  const title = conversationTitle(conv, s);
  const who = conv.kind === 'group' ? `${s.users[m.senderId]?.displayName ?? '?'}: ` : '';
  return (
    <div className="toast" role="status" key={m.id}>
      <button className="toast-main" onClick={() => navigate(`/c/${conv.id}`)}>
        <Avatar conversation={conv} title={title} size={36} />
        <span className="toast-text">
          <span className="chat-title">{title}</span>
          <span className="preview">{who + messageText(m)}</span>
        </span>
      </button>
      <button className="icon" aria-label="Dismiss" onClick={dismissToast}>
        ✕
      </button>
    </div>
  );
}
