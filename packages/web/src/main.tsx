import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { composeApp } from './app/compose.ts';
import { App } from './ui/App.tsx';
import '@phosphor-icons/web/regular';
import '@phosphor-icons/web/fill';
import './ui/nocturne.css';
import './ui/styles.css';

const controller = composeApp(window.location.search);
void controller.start();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App controller={controller} />
  </StrictMode>,
);
