import { useEffect } from 'react';

export function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    // Let the Android back button close the viewer instead of leaving the chat.
    history.pushState({ inApp: true, lightbox: true }, '');
    const onPop = () => onClose();
    window.addEventListener('keydown', onKey);
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onPop);
      if (history.state?.lightbox) history.back();
    };
  }, [onClose]);

  return (
    <div className="lightbox" onClick={onClose}>
      <img src={src} alt="" />
      <a className="lightbox-dl" href={`${src}?download=1`} onClick={(e) => e.stopPropagation()} download>
        Download
      </a>
    </div>
  );
}
