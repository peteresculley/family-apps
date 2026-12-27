import { useState } from 'react';
import { notificationState, turnOnNotifications } from '../notifications';

/** Above the chats, until notifications are on: the button that turns them on, or why they can't be. */
export function NotificationBar() {
  const [state, setState] = useState(notificationState);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function turnOn() {
    setBusy(true);
    setError(false);
    try {
      await turnOnNotifications();
      setState(notificationState());
    } catch {
      setError(true);
    }
    setBusy(false);
  }

  if (error)
    return (
      <div className="notify-bar">
        <span>Couldn’t turn on notifications.</span>
        <button onClick={turnOn}>Try again</button>
      </div>
    );
  if (state === 'ask')
    return (
      <div className="notify-bar">
        <span>Get notified of new messages</span>
        <button onClick={turnOn} disabled={busy}>
          Turn on
        </button>
      </div>
    );
  if (state === 'blocked') return <div className="notify-bar">Notifications are blocked. Allow them for this site in the browser’s settings.</div>;
  if (state === 'install') return <div className="notify-bar">To get notifications, tap Share, then Add to Home Screen, and open Messages from there.</div>;
  return null;
}
