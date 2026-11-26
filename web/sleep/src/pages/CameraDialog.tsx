import { useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { cameraUrl, playCamera, setCameraUrl } from '../camera';

export function CameraDialog({ onClose }: { onClose: () => void }) {
  const saved = cameraUrl();
  const [url, setUrl] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  const valid = /^rtsp:\/\/\S+$/i.test(url.trim());

  return (
    <Dialog title="Camera" onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setCameraUrl(url.trim());
          try {
            await playCamera();
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not open the camera');
          }
        }}
      >
        <label>
          Camera address
          <input
            autoFocus
            className="text-input"
            type="url"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="rtsp://user:password@192.168.1.20:554/stream1"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <p className="fineprint">
          The camera's RTSP address, from its app or manual. It works on the home Wi-Fi and is saved on this phone only.
        </p>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {saved && (
            <button
              type="button"
              className="ghost danger-text"
              onClick={() => {
                setCameraUrl('');
                onClose();
              }}
            >
              Remove
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!valid}>
            Save and watch
          </button>
        </div>
      </form>
    </Dialog>
  );
}
