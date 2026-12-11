import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 개발 시 /api 는 백엔드(기본 http://localhost:4000)로 프록시 → 같은 출처라 SameSite=Strict 쿠키가 그대로 동작한다.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: process.env.VITE_API_PROXY ?? 'http://localhost:4000', changeOrigin: false },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    // 작은 파일도 data: URI 로 넣지 않고 파일로 내보낸다.
    // 운영의 CSP(font-src 'self', img-src 'self' blob: data:)에서 글꼴 조각이 막히지 않게 하고, 파일 단위로 캐시되게 한다.
    assetsInlineLimit: 0,
  },
});
