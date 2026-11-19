export interface User {
  id: number;
  username: string;
  displayName: string;
  isBot: boolean;
}

export interface Attachment {
  id: string;
  filename: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  hasThumb: boolean;
}

export interface Message {
  id: number;
  conversationId: number;
  senderId: number;
  body: string;
  createdAt: number;
  attachment: Attachment | null;
  clientId?: string;
}

export interface Conversation {
  id: number;
  kind: 'self' | 'direct' | 'group';
  title: string | null;
  memberIds: number[];
  unread: number;
  lastReadMessageId: number;
  lastMessage: Message | null;
  createdAt: number;
}

export interface PendingMessage {
  clientId: string;
  conversationId: number;
  body: string;
  file: File | null;
  previewUrl: string | null;
  progress: number; // 0..1 upload progress
  status: 'sending' | 'failed';
  error?: string;
  createdAt: number;
}
