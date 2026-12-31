import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { Feedback } from '../../shared/Feedback';
import { startTracking } from '../../shared/track';
import { App } from './App';
import { boot } from './store';
import './styles.css';

registerSW({ immediate: true });
startTracking('messages');
void boot();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <Feedback app="messages" />
  </StrictMode>,
);
