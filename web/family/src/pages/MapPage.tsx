import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEffect, useRef, useState } from 'react';
import { navigate } from '../../../shared/router';
import { api, type PersonLocation } from '../api';
import { describe, freshness, initials, isCurrent } from '../locationStatus';
import { locationPlugin } from '../phone';
import { setSharingPaused, showError, useStore } from '../store';

/**
 * Where the two of us are: the last location each phone sent, with how sure (accuracy circle), how fresh and its
 * battery. Opening it shows that at once and asks the other phone for a fresh fix (an FCM push); it arrives as a
 * location.changed event. Map tiles come from OpenStreetMap, which sees the area being looked at.
 */
export function MapPage() {
  const view = useStore((s) => s.location);
  const me = useStore((s) => s.me);
  const [now, setNow] = useState(Date.now());
  /** When we last asked the other phones for a fix; cleared after 30 s. */
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [focus, setFocus] = useState<{ id: number; n: number } | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // Ask for fresh fixes when the map opens and whenever it comes back into view.
  useEffect(() => {
    const ask = () => {
      if (document.visibilityState !== 'visible') return;
      const t = Date.now();
      api
        .refreshLocation()
        .then(({ asked }) => asked && setAskedAt(t))
        .catch(() => {});
    };
    ask();
    document.addEventListener('visibilitychange', ask);
    return () => document.removeEventListener('visibilitychange', ask);
  }, []);
  useEffect(() => {
    if (askedAt === null) return;
    const t = setTimeout(() => setAskedAt(null), 30_000);
    return () => clearTimeout(t);
  }, [askedAt]);

  const people = view?.allowed ? view.people : [];
  if (!view?.allowed) return <main className="content"><p className="hint">Location sharing isn’t on for you.</p></main>;
  const mine = people.find((p) => p.userId === me?.id);
  const others = people.filter((p) => p.userId !== me?.id);
  const noPhone = !view.myPhone;

  return (
    <main className="map-page">
      <div className="share-bar">
        <span className="card-name">
          <strong>Share my location</strong>
          <small className="muted">
            {mine?.paused ? 'Paused: nobody sees where you are' : noPhone ? 'Set up a phone to share' : 'Only the people on this map see it'}
          </small>
        </span>
        <button
          className={`switch ${mine && !mine.paused ? 'on' : ''}`}
          role="switch"
          aria-checked={!!mine && !mine.paused}
          aria-label={mine?.paused ? 'Resume sharing' : 'Pause sharing'}
          onClick={() => void setSharingPaused(!mine?.paused).catch(showError)}
        >
          <span />
        </button>
      </div>

      <LeafletMap people={people} now={now} meId={me?.id ?? 0} focus={focus} />

      <div className="content">
        <ul className="cards">
          {[...others, ...(mine ? [mine] : [])].map((p) => (
            <PersonCard key={p.userId} p={p} now={now} isMe={p.userId === me?.id} onClick={() => p.fix && setFocus({ id: p.userId, n: Date.now() })} />
          ))}
        </ul>
        {askedAt !== null && !others.some((p) => (p.contactAt ?? 0) >= askedAt) && <p className="hint">Asking for a fresh location…</p>}
        <div className="buttons-row">
          <button className="ghost accent" onClick={() => navigate('/f/map/phone')}>
            {locationPlugin ? 'This phone' : 'Sharing from a phone'}
          </button>
        </div>
        <p className="fineprint">
          Only the latest location is kept, never a history. Map © OpenStreetMap contributors; the map pictures come from
          OpenStreetMap’s servers.
        </p>
      </div>
    </main>
  );
}

function PersonCard({ p, now, isMe, onClick }: { p: PersonLocation; now: number; isMe: boolean; onClick: () => void }) {
  const f = freshness(p, now);
  return (
    <li className={`card person ${f}`} onClick={onClick}>
      <div className="card-head">
        <span className={`pin ${f}`}>{initials(p.name)}</span>
        <span className="card-name">
          <strong>
            {p.name}
            {isMe && <span className="muted"> (you)</span>}
          </strong>
          <small className={isCurrent(f) ? 'muted' : 'warn'}>{describe(p, now)}</small>
          {p.fix && !p.paused && (
            <small className="muted">
              within {p.fix.accuracy < 1000 ? `${Math.round(p.fix.accuracy)} m` : `${(p.fix.accuracy / 1000).toFixed(1)} km`}
              {p.battery !== null && ` · battery ${p.battery}%${p.charging ? ', charging' : ''}`}
            </small>
          )}
        </span>
      </div>
    </li>
  );
}

const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

function LeafletMap({ people, now, meId, focus }: { people: PersonLocation[]; now: number; meId: number; focus: { id: number; n: number } | null }) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef(false);

  useEffect(() => {
    const m = L.map(el.current!, { zoomControl: false }).setView([51.16, 10.45], 6);
    L.tileLayer(TILES, { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(m);
    L.control.zoom({ position: 'bottomright' }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    const g = layer.current;
    if (!m || !g) return;
    const shown = people.filter((p) => p.fix && !p.paused);
    g.clearLayers();
    // Me first, so the others are drawn on top.
    for (const p of [...shown].sort((a, b) => Number(b.userId === meId) - Number(a.userId === meId))) {
      const f = freshness(p, now);
      const at: L.LatLngTuple = [p.fix!.lat, p.fix!.lng];
      const colour = isCurrent(f) ? 'var(--accent)' : 'var(--muted)';
      L.circle(at, { radius: p.fix!.accuracy, color: colour, weight: 1, fillOpacity: 0.12, interactive: false }).addTo(g);
      L.marker(at, {
        icon: L.divIcon({ className: '', html: `<span class="pin ${f}">${initials(p.name)}</span>`, iconSize: [36, 36], iconAnchor: [18, 18] }),
        title: p.name,
      }).addTo(g);
    }
    if (!fitted.current && shown.length) {
      fitted.current = true;
      m.fitBounds(L.latLngBounds(shown.map((p) => [p.fix!.lat, p.fix!.lng])), { padding: [48, 48], maxZoom: 15 });
    }
  }, [people, now, meId]);

  useEffect(() => {
    const p = focus && people.find((x) => x.userId === focus.id && x.fix && !x.paused);
    if (p && map.current) map.current.setView([p.fix!.lat, p.fix!.lng], Math.max(map.current.getZoom(), 15));
  }, [focus]); // only when a card is tapped, not when the data changes

  return <div ref={el} className="map" />;
}
