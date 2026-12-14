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
    rollupOptions: {
      output: {
        // 라이브러리(react, react-dom, react-router)는 앱 코드와 따로 묶는다.
        // 앱만 고쳐 배포하면 이 묶음의 파일 이름(내용 해시)이 그대로라, 쓰던 사람은 앱 묶음만 새로 받는다.
        manualChunks: (id) => (/[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/.test(id) ? 'vendor' : undefined),
      },
    },
  },
});
