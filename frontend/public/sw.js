/*
 * 서비스 워커 (PWA)
 *  - 앱 셸(HTML/JS/CSS/글꼴/아이콘)만 캐시한다. 오프라인에서는 셸만 열린다.
 *  - /api 요청과 사진 업로드는 절대 캐시하지 않는다 (개인 데이터 / 이미지 미보관 원칙).
 *  - 데이터를 오프라인에서 쓰고 나중에 올리는 기능은 없다.
 */
const CACHE = 'jjanfit-shell-v1';
const SHELL = ['/', '/index.html', '/theme.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // 페이지 이동: 네트워크 우선, 오프라인이면 캐시된 셸
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match('/index.html')));
    return;
  }
  // 정적 파일(해시된 빌드 산출물, 글꼴 조각): 캐시 우선
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
});
