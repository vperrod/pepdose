import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary'

// A deploy removes old chunks under open tabs: reload to pick up the new build,
// at most once per build so a persistent failure can't loop.
window.addEventListener('vite:preloadError', () => {
  if (sessionStorage.getItem('pepdose-reloaded') === __BUILD_TIME__) return;
  sessionStorage.setItem('pepdose-reloaded', __BUILD_TIME__);
  window.location.reload();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js');
  });
}
