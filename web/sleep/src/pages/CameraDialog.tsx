import { useState } from 'react';
import { Dialog } from '../../../shared/Dialog';
import { saveCamera, useStore } from '../store';

const validUrl = (url: string) => !url.trim() || /^rtsp:\/\/\S+$/i.test(url.trim());

/** Names and RTSP addresses of the two cameras, shared by everyone. */
export function CameraDialog({ onClose }: { onClose: () => void }) {
  const saved = useStore((s) => s.cameras);
  const [cams, setCams] = useState(() => saved.map((c) => ({ ...c })));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = cams.every((c) => c.name.trim() && validUrl(c.url));
  const edit = (i: number, patch: Partial<(typeof cams)[number]>) =>
    setCams((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <Dialog title="Cameras" onClose={onClose}>
      <form
        className="dialog-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            for (const c of cams) {
              const before = saved[c.slot - 1];
              const body = { name: c.name.trim(), url: c.url.trim() };
              if (body.name !== before.name || body.url !== before.url) await saveCamera(c.slot, body);
            }
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save');
          } finally {
            setBusy(false);
          }
        }}
      >
        {cams.map((c, i) => (
          <fieldset key={c.slot} className="camera-fields">
            <legend>Camera {c.slot}</legend>
            <label>
              Name
              <input
                className="text-input"
                maxLength={60}
                placeholder="e.g. Ada's room"
                value={c.name}
                onChange={(e) => edit(i, { name: e.target.value })}
              />
            </label>
            <label>
              Address
              <input
                className="text-input"
                type="url"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="rtsp://user:password@192.168.1.20:554/stream1"
                value={c.url}
                onChange={(e) => edit(i, { url: e.target.value })}
              />
            </label>
          </fieldset>
        ))}
        <p className="fineprint">
          Each camera's RTSP address, from its app or manual. They work on the home Wi-Fi and are shared with everyone
          in the family. Leave an address empty to remove that camera.
        </p>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!valid || busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
