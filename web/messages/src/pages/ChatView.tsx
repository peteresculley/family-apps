import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Avatar } from '../components/Avatar';
import { Composer } from '../components/Composer';
import { Lightbox } from '../components/Lightbox';
import { MessageBubble } from '../components/MessageBubble';
import { formatDay, sameDay } from '../format';
import { back } from '../router';
import { conversationTitle, discardPending, loadOlder, retrySend, send, useStore } from '../store';

export function ChatView({ id }: { id: number }) {
  const s = useStore((s) => s);
  const conv = s.conversations.find((c) => c.id === id);
  const thread = s.threads[id];
  const pending = s.pending.filter((p) => p.conversationId === id);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const closeLightbox = useCallback(() => setLightbox(null), []);

  // Infinite scroll: load older messages when the top sentinel comes into view.
  useEffect(() => {
    const el = topRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => entries[0].isIntersecting && loadOlder(id), {
      root: scrollRef.current,
      rootMargin: '400px 0px 0px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [id, thread?.items.length, thread?.hasMore]);

  if (!conv) return <div className="empty-pane">Chat not found</div>;
  const title = conversationTitle(conv, s);
  const showNames = conv.kind === 'group';
  const items = thread?.items ?? [];

  function onSend(text: string, file: File | null) {
    send(id, text, file);
    scrollRef.current?.scrollTo({ top: 0 }); // column-reverse: 0 is the bottom
  }

  // Rendered newest-first inside a column-reverse container, so the view stays pinned to the
  // bottom and prepending history doesn't make it jump.
  const rows = [];
  for (const p of [...pending].reverse()) {
    rows.push(
      <MessageBubble
        key={p.clientId}
        mine
        pending={p}
        onOpenImage={setLightbox}
        onRetry={() => retrySend(p.clientId)}
        onDiscard={() => discardPending(p.clientId)}
      />,
    );
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i];
    const prev = items[i - 1];
    const mine = m.senderId === s.me?.id;
    const firstOfRun = !prev || prev.senderId !== m.senderId || !sameDay(prev.createdAt, m.createdAt);
    rows.push(
      <Fragment key={m.id}>
        <MessageBubble
          mine={mine}
          message={m}
          senderName={showNames && !mine && firstOfRun ? s.users[m.senderId]?.displayName : undefined}
          onOpenImage={setLightbox}
        />
        {(!prev || !sameDay(prev.createdAt, m.createdAt)) && <div className="day">{formatDay(m.createdAt)}</div>}
      </Fragment>,
    );
  }

  return (
    <section className="main chat-view">
      <header className="bar">
        <button className="icon back" onClick={back} aria-label="Back">
          <svg viewBox="0 0 24 24" width="24" height="24">
            <path fill="currentColor" d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z" />
          </svg>
        </button>
        <Avatar conversation={conv} title={title} size={36} />
        <h2>{title}</h2>
        {!s.connected && <span className="status">connecting…</span>}
      </header>
      <div className="messages" ref={scrollRef}>
        {rows}
        {thread && !thread.loading && !thread.hasMore && items.length === 0 && pending.length === 0 && (
          <div className="day">{conv.kind === 'self' ? 'Jot down anything, it syncs to all your devices' : 'Say hi 👋'}</div>
        )}
        <div ref={topRef} className="top-sentinel">
          {thread?.loading && <span className="status">Loading…</span>}
        </div>
      </div>
      <Composer onSend={onSend} />
      {lightbox && <Lightbox src={lightbox} onClose={closeLightbox} />}
    </section>
  );
}
