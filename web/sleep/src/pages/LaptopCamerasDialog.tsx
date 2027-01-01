import { useEffect, useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { findRelay, forgetRelay } from '../laptopPlayer';
import { connectRelay, useStore } from '../store';

/** Watching the cameras in this computer's browser, with the camera relay (laptop-cameras/relay.mjs) running. */
export function LaptopCamerasDialog({ onClose }: { onClose: () => void }) {
  const available = useStore((s) => s.cameraAvailable);
  const [state, setState] = useState<'idle' | 'busy' | 'running' | 'missing'>('idle');
  // Once found, look again now: it may have been stopped since.
  useEffect(() => {
    if (available) void findRelay().then((ok) => setState(ok ? 'running' : 'missing'));
  }, [available]);

  return (
    <Dialog title="Cameras on this computer" onClose={onClose}>
      <div className="dialog-form">
        <p className="small">
          Browsers can’t play the cameras by themselves. On a computer at home, run the camera relay from the
          family-apps folder and leave it running:
        </p>
        <pre className="code">npm run cameras</pre>
        <p className="fineprint">
          The first run downloads go2rtc, a small open-source program that turns the cameras’ streams into something
          the browser can play. The video goes from the cameras to this computer only. If the browser asks whether
          this site may reach devices on your network, say yes.
        </p>
        {state === 'running' && <p className="small cry-state on">The relay is running. The cameras’ buttons are on the Today tab.</p>}
        {state === 'missing' && <p className="error">The relay isn’t running on this computer.</p>}
        <div className="dialog-actions">
          {available && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                forgetRelay();
                location.reload();
              }}
            >
              Stop looking for it
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
          {!available && (
            <button
              className="primary"
              disabled={state === 'busy'}
              onClick={async () => {
                setState('busy');
                const ok = await connectRelay().catch(() => true);
                setState(ok ? 'idle' : 'missing');
                if (ok) onClose();
              }}
            >
              Connect
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
