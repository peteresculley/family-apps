import { useEffect, useRef, useState } from 'react';
import { ApiError, request } from './api';
import { Dialog } from './Dialog';
import { createStore } from './store';
import { where } from './track';

// "Something annoying?": in the menu of every app. People say it (or type it), the server writes it down, and the nightly run in which
// Claude improves the apps (laptop-improve/, worker/src/improve.ts) does something about it. When it did, they are asked "Better?" once.

/** `about`: the improvement that didn't make it better. */
const store = createStore<{ open: { about?: number } | null }>({ open: null });
const open = (about?: number) => store.set({ open: { about } });

/** For an app's menu. */
export const feedbackItem = { label: 'Something annoying?', onClick: () => open() };

interface Complaint {
  id: number;
  /** null: only recorded, still to be written down. */
  text: string | null;
}

/** Longest recording. */
const MAX_MS = 3 * 60_000;

/** Goes once in every app, next to its App. */
export function Feedback({ app }: { app: string }) {
  const going = store.use((s) => s.open);
  return (
    <>
      <Better app={app} />
      {going && <Annoying app={app} about={going.about} onClose={() => store.set({ open: null })} />}
    </>
  );
}

function Annoying({ app, about, onClose }: { app: string; about?: number; onClose: () => void }) {
  const [state, setState] = useState<'ready' | 'recording' | 'sending'>('ready');
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [done, setDone] = useState<Complaint | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const closed = useRef(false);
  // The page that is annoying, not where they are when they are done.
  const [screen] = useState(() => where());

  const stopMicrophone = () => recorder.current?.stream.getTracks().forEach((t) => t.stop());
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      stopMicrophone();
    };
  }, []);
  useEffect(() => {
    if (state !== 'recording') return;
    const from = Date.now();
    const t = setInterval(() => {
      setSeconds(Math.floor((Date.now() - from) / 1000));
      if (Date.now() - from > MAX_MS) recorder.current?.stop();
    }, 250);
    return () => clearInterval(t);
  }, [state]);

  async function send(f: () => Promise<{ complaint: Complaint }>) {
    setState('sending');
    setError('');
    try {
      setDone((await f()).complaint);
    } catch (e) {
      setError(e instanceof ApiError ? (e.status === 422 ? 'I couldn’t hear anything. Try again?' : e.message) : 'No connection. Try again in a moment.');
    }
    setState('ready');
  }

  async function record() {
    setError('');
    setSeconds(0);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError('The microphone isn’t allowed here. Allow it in the settings, or type it.');
      return;
    }
    if (closed.current) return stream.getTracks().forEach((t) => t.stop());
    const r = new MediaRecorder(stream, { audioBitsPerSecond: 32_000 });
    const parts: Blob[] = [];
    recorder.current = r;
    r.ondataavailable = (e) => parts.push(e.data);
    r.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      if (closed.current) return; // closed while talking: never mind
      const audio = new Blob(parts, { type: r.mimeType });
      const q = new URLSearchParams({ app, screen, ...(about && { about: String(about) }) });
      void send(async () => {
        const res = await fetch(`/api/complaints/voice?${q}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': r.mimeType || 'audio/webm' }, body: audio });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
        return data;
      });
    };
    r.start();
    setState('recording');
  }

  const type = () => send(() => request('POST', '/api/complaints', { text, app, screen, about }));
  const again = () => {
    if (done) void request('DELETE', `/api/complaints/${done.id}`).catch(() => {});
    setDone(null);
  };

  if (done)
    return (
      <Dialog title="Got it" onClose={onClose}>
        {done.text ? <blockquote className="heard">{done.text}</blockquote> : <p>Your recording is saved. It will be written down tonight.</p>}
        <p className="feedback-hint">Claude looks at it at night. Small things get fixed by themselves.</p>
        <div className="dialog-actions">
          <button className="ghost" onClick={again}>
            Not what I said
          </button>
          <span className="spacer" />
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Dialog>
    );
  return (
    <Dialog title={about ? 'What’s still annoying?' : 'Something annoying?'} onClose={state === 'ready' && !text ? onClose : () => {}}>
      {typing ? (
        <textarea className="text-input" rows={4} autoFocus value={text} aria-label="What is annoying" onChange={(e) => setText(e.target.value)} />
      ) : (
        <div className="talk">
          <button
            className={`talk-button ${state}`}
            aria-label={state === 'recording' ? 'Stop talking' : 'Start talking'}
            disabled={state === 'sending'}
            onClick={() => (state === 'recording' ? recorder.current?.stop() : void record())}
          >
            {state === 'recording' ? (
              <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            ) : (
              <svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
              </svg>
            )}
          </button>
          <p aria-live="polite">
            {state === 'recording' ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} · tap when you’re done` : state === 'sending' ? 'Writing it down…' : 'Tap and say what’s annoying, in any language'}
          </p>
        </div>
      )}
      {error && <p className="danger-text feedback-hint">{error}</p>}
      <div className="dialog-actions">
        {state !== 'recording' && (
          <button className="ghost" disabled={state === 'sending'} onClick={() => setTyping(!typing)}>
            {typing ? 'Say it instead' : 'Type it instead'}
          </button>
        )}
        <span className="spacer" />
        <button className="ghost" onClick={onClose}>
          Cancel
        </button>
        {typing && (
          <button className="primary" disabled={!text.trim() || state === 'sending'} onClick={() => void type()}>
            Send
          </button>
        )}
      </div>
    </Dialog>
  );
}

/** Asked once, of whoever complained, some time after the change. */
function Better({ app }: { app: string }) {
  const [q, setQ] = useState<{ id: number; question: string } | null>(null);
  useEffect(() => {
    // Not in the way of what they opened the app for.
    const t = setTimeout(() => {
      request<{ question: typeof q }>('GET', `/api/improvements/question?app=${app}`)
        .then((r) => setQ(r.question))
        .catch(() => {});
    }, 3000);
    return () => clearTimeout(t);
  }, [app]);
  if (!q) return null;
  const answer = (better: boolean | null) => {
    void request('POST', `/api/improvements/${q.id}/answer`, { better }).catch(() => {});
    setQ(null);
    if (better === false) open(q.id);
  };
  return (
    <div className="better" role="dialog" aria-label="Better?">
      <p>{q.question}</p>
      <button className="ghost" onClick={() => answer(null)}>
        Later
      </button>
      <span className="spacer" />
      <button className="ghost" onClick={() => answer(false)}>
        No
      </button>
      <button className="primary" onClick={() => answer(true)}>
        Yes
      </button>
    </div>
  );
}
