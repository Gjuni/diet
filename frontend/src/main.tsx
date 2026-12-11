import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './design/tokens.css';
import './design/base.css';
import './design/components.css';
import './app.css';
import { App } from './App';

// 글꼴 선언은 첫 화면을 막지 않게 따로 불러온다 (src/fonts.ts).
void import('./fonts');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// PWA: 운영 빌드에서만 서비스 워커 등록 (개발 중 캐시 혼동 방지)
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
