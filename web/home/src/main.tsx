import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Feedback } from '../../shared/Feedback';
import { startTracking } from '../../shared/track';
import { Home } from './Home';
import './styles.css';

startTracking('home');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Home />
    <Feedback app="home" />
  </StrictMode>,
);
