import { useState } from 'react';
import { Dialog } from '../../shared/Dialog';
import { saveCamera, saveTapoPassword, useStore } from './store';

/** As the server takes it: an IP address or a name, nothing else. */
const validHost = (host: string) => !host.trim() || /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host.trim());

/**
 * Names and addresses of the two cameras, and the Tapo account's password they are played with (the way the Tapo
 * app plays them), shared by everyone. The password is hashed here; only the hash goes to the server.
 */
export function CameraDialog({ onClose }: { onClose: () => void }) {
  const saved = useStore((s) => s.cameras);
  const tapoSet = useStore((s) => s.tapoSet);
  const [cams, setCams] = useState(() => saved.map((c) => ({ ...c })));
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = cams.every((c) => c.name.trim() && validHost(c.host));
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
              const body = { name: c.name.trim(), host: c.host.trim() };
              if (body.name !== before.name || body.host !== before.host) await saveCamera(c.slot, body);
            }
            if (password) await saveTapoPassword(password);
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
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="192.168.1.20"
                value={c.host}
                onChange={(e) => edit(i, { host: e.target.value })}
              />
            </label>
          </fieldset>
        ))}
        <p className="fineprint">
          Each camera's IP address on the home Wi-Fi (in the Tapo app: the camera's settings → Device info). Leave an
          address empty to remove that camera.
        </p>
        <label>
          Tapo account password
          <input
            className="text-input"
            type="password"
            autoComplete="off"
            placeholder={tapoSet ? 'Saved (type a new one to change it)' : 'Needed to play the cameras'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <p className="fineprint">
          The cameras are played the way the Tapo app plays them, with the password of the Tapo account they are in.
          Only a hash of it is kept, shared with everyone in the family.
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
