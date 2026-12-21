import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { SsoGate } from './components/SsoGate';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <SsoGate>
        <App />
      </SsoGate>
    </BrowserRouter>
  </StrictMode>,
);
