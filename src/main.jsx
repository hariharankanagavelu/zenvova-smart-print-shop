import "@fontsource-variable/manrope";
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { LanguageProvider } from './i18n.jsx'

// Track PWA install prompt globally so any view can offer installation cleanly
window.__zenvovaInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  window.__zenvovaInstallPrompt = event;
  window.dispatchEvent(new CustomEvent('zenvova-pwa-installable'));
});

window.addEventListener('appinstalled', () => {
  window.__zenvovaInstallPrompt = null;
  window.dispatchEvent(new CustomEvent('zenvova-pwa-installed'));
});

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <LanguageProvider>
      <App />
    </LanguageProvider>
  </StrictMode>,
)
