import { uploadUrl } from '../api';
import { formatSize, formatTime } from '../format';
import type { Attachment, Message, PendingMessage } from '../types';
import { Linkify } from './Linkify';

interface Props {
  mine: boolean;
  senderName?: string;
  message?: Message;
  pending?: PendingMessage;
  onOpenImage: (src: string) => void;
  onRetry?: () => void;
  onDiscard?: () => void;
}

export function MessageBubble({ mine, senderName, message, pending, onOpenImage, onRetry, onDiscard }: Props) {
  const body = message?.body ?? pending?.body ?? '';
  const at = message?.createdAt ?? pending?.createdAt ?? Date.now();
  const att = message?.attachment;
  const hasMedia = !!att || !!pending?.file;

  return (
    <div className={`msg ${mine ? 'mine' : 'theirs'} ${pending ? 'pending' : ''} ${hasMedia ? 'has-media' : ''}`}>
      {senderName && <div className="sender">{senderName}</div>}
      {att && <AttachmentView a={att} onOpenImage={onOpenImage} />}
      {pending?.file && <PendingAttachment p={pending} />}
      {body && (
        <div className="text">
          <Linkify text={body} />
        </div>
      )}
      <div className="meta">
        {pending?.status === 'failed' ? (
          <span className="failed">
            {pending.error ?? 'Not sent'} · <button onClick={onRetry}>Retry</button> ·{' '}
            <button onClick={onDiscard}>Delete</button>
          </span>
        ) : pending ? (
          <span>{pending.file && pending.progress < 1 ? `${Math.round(pending.progress * 100)}%` : 'Sending…'}</span>
        ) : (
          <time>{formatTime(at)}</time>
        )}
      </div>
    </div>
  );
}

function AttachmentView({ a, onOpenImage }: { a: Attachment; onOpenImage: (src: string) => void }) {
  if (a.mime.startsWith('image/') && a.hasThumb) {
    const ratio = a.width && a.height ? `${a.width} / ${a.height}` : undefined;
    return (
      <button className="media" onClick={() => onOpenImage(uploadUrl(a))}>
        <img src={uploadUrl(a, { thumb: true })} alt={a.filename} loading="lazy" style={{ aspectRatio: ratio }} />
      </button>
    );
  }
  if (/^video\/(mp4|webm)$/.test(a.mime)) {
    return <video className="media" src={uploadUrl(a)} controls preload="metadata" />;
  }
  if (a.mime.startsWith('audio/')) {
    return <audio src={uploadUrl(a)} controls preload="metadata" />;
  }
  return (
    <a className="file" href={uploadUrl(a, { download: true })} download={a.filename}>
      <span className="file-icon">📄</span>
      <span>
        <span className="file-name">{a.filename}</span>
        <span className="file-size">{formatSize(a.size)}</span>
      </span>
    </a>
  );
}

function PendingAttachment({ p }: { p: PendingMessage }) {
  if (p.previewUrl) return <img className="media" src={p.previewUrl} alt="" />;
  return (
    <div className="file">
      <span className="file-icon">📄</span>
      <span>
        <span className="file-name">{p.file!.name}</span>
        <span className="file-size">{formatSize(p.file!.size)}</span>
      </span>
    </div>
  );
}
