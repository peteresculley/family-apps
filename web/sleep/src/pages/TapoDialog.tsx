import { useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { nativeTapoSupported, setTapoPassword, tapoPassword } from '../camera';

/**
 * On the phone: play the cameras over RTSP (the default) or the way the Tapo app does, with the Tapo account's
 * password, kept on this phone only. For cameras whose RTSP goes to sleep while the Tapo app still plays.
 */
export function TapoDialog({ onClose }: { onClose: () => void }) {
  const saved = tapoPassword();
  const [password, setPassword] = useState(saved);
  const [supported, setSupported] = useState<boolean | null>(null);
  useEffect(() => void nativeTapoSupported().then(setSupported), []);

  return (
    <Dialog title="Camera connection" onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          setTapoPassword(password.trim());
          onClose();
        }}
      >
        <p className="small">
          {saved ? 'This phone plays the cameras the way the Tapo app does.' : 'This phone plays the cameras over RTSP.'}
        </p>
        <p className="fineprint">
          If the cameras’ picture stops while the Tapo app still shows them, try the Tapo app’s way: enter the
          password of the Tapo account the cameras are in. It stays on this phone and is not sent to the family site.
          Leave it empty to go back to RTSP.
        </p>
        <label>
          Tapo account password
          <input
            className="text-input"
            type="password"
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {supported === false && (
          <p className="error">This version of the Sleep app can only play RTSP. Install the new one from the home page first.</p>
        )}
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={password.trim() === saved}>
            {password.trim() || !saved ? 'Save' : 'Use RTSP'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
