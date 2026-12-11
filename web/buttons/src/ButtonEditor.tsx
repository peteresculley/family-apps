import { useState, type FormEvent } from 'react';
import { Dialog } from '../../shared/Dialog';
import type { Button } from './api';
import { deleteButton, saveButton, showError, useStore } from './store';

const COLORS = ['', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0d9488', '#2563eb', '#db2777', '#475569'];
const ICONS = ['▶️', '💾', '🔒', '💡', '🔊', '🔇', '🖨️', '📤', '🔄', '🧹', '🌙', '☕'];

/** Making a button, or changing one of mine. `script` preselects a script (from the Computers page). */
export function ButtonEditor({
  button,
  preset,
  onClose,
}: {
  button: Button | null;
  preset?: { machineId: number; script: string };
  onClose: () => void;
}) {
  const machines = useStore((s) => s.machines);
  const [machineId, setMachineId] = useState<number | undefined>(button?.machineId ?? preset?.machineId ?? machines.find((m) => m.online)?.id ?? machines[0]?.id);
  const machine = machines.find((m) => m.id === machineId);
  const scripts = machine?.scripts ?? [];
  const [script, setScript] = useState(button?.script ?? preset?.script ?? scripts[0] ?? '');
  const [label, setLabel] = useState(button?.label ?? (preset ? nameFor(preset.script) : scripts[0] ? nameFor(scripts[0]) : ''));
  const [labelTouched, setLabelTouched] = useState(!!button);
  const [icon, setIcon] = useState(button?.icon ?? '');
  const [color, setColor] = useState(button?.color ?? '');
  const [shared, setShared] = useState(button?.shared ?? false);
  const [ask, setAsk] = useState(button?.confirm ?? false);
  const [busy, setBusy] = useState(false);
  // A script that left the folder stays pickable, so editing other fields doesn't change it.
  const options = script && !scripts.includes(script) ? [script, ...scripts] : scripts;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!machineId || !script || !label.trim()) return;
    setBusy(true);
    try {
      await saveButton(button?.id ?? null, { machineId, script, label: label.trim(), icon, color, shared, confirm: ask });
      onClose();
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!button || !confirm(`Delete the “${button.label}” button? The script stays on the computer.`)) return;
    try {
      await deleteButton(button.id);
      onClose();
    } catch (err) {
      showError(err);
    }
  }

  return (
    <Dialog title={button ? 'Edit button' : 'New button'} onClose={onClose}>
      <form className="editor" onSubmit={save}>
        <div className="preview">
          <span className="tile-press" style={color ? ({ '--tile': color } as React.CSSProperties) : undefined}>
            {icon && <span className="tile-icon">{icon}</span>}
            <span className="tile-label">{label || 'Name'}</span>
          </span>
        </div>
        <label>
          Name
          <input
            className="text-input"
            value={label}
            maxLength={60}
            onChange={(e) => {
              setLabel(e.target.value);
              setLabelTouched(true);
            }}
            required
          />
        </label>
        {machines.length > 1 && (
          <label>
            Computer
            <select
              className="text-input"
              value={machineId}
              onChange={(e) => {
                const m = machines.find((x) => x.id === Number(e.target.value));
                setMachineId(m?.id);
                const s = m?.scripts.includes(script) ? script : (m?.scripts[0] ?? '');
                setScript(s);
                if (!labelTouched) setLabel(nameFor(s));
              }}
            >
              {machines.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {m.online ? '' : ' (offline)'}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Script
          {options.length ? (
            <select
              className="text-input"
              value={script}
              onChange={(e) => {
                setScript(e.target.value);
                if (!labelTouched) setLabel(nameFor(e.target.value));
              }}
            >
              {options.map((s) => (
                <option key={s} value={s}>
                  {s}
                  {scripts.includes(s) ? '' : ' (missing)'}
                </option>
              ))}
            </select>
          ) : (
            <span className="hint">No scripts on {machine?.name ?? 'this computer'} yet. Put one in its family-app-buttons folder.</span>
          )}
        </label>
        <div className="field">
          <span>Icon</span>
          <div className="icons">
            <input className="text-input icon-input" value={icon} onChange={(e) => setIcon(e.target.value)} placeholder="none" aria-label="Icon" />
            {ICONS.map((i) => (
              <button type="button" key={i} className={`pick ${icon === i ? 'on' : ''}`} onClick={() => setIcon(icon === i ? '' : i)}>
                {i}
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <span>Colour</span>
          <div className="swatches">
            {COLORS.map((c) => (
              <button
                type="button"
                key={c || 'default'}
                className={`swatch ${color === c ? 'on' : ''}`}
                style={{ background: c || 'var(--accent)' }}
                aria-label={c || 'Default colour'}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
        </div>
        <label className="check-row">
          <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} />
          Ask before running
        </label>
        <label className="check-row">
          <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
          Shared: everyone in the family can see and press it
        </label>
        <div className="dialog-actions">
          {button && (
            <button type="button" className="ghost danger-text" onClick={remove}>
              Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !script || !label.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** "lights-off.sh" → "Lights off". */
export function nameFor(script: string) {
  const s = script.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return (s.charAt(0).toUpperCase() + s.slice(1)).slice(0, 60);
}
