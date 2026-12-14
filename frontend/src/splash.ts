/**
 * 시작 화면(index.html 의 #splash)을 걷어 낸다.
 * 화면이 너무 빨리 준비돼 시작 화면이 번쩍하고 사라지지 않게, 페이지를 연 뒤 잠깐(0.7초)은 보여 준다.
 */
const MIN_VISIBLE_MS = 700;
const FADE_MS = 280;

export function hideSplash(): void {
  const el = document.getElementById('splash');
  if (!el || el.dataset.state) return;
  el.dataset.state = 'ready';
  window.setTimeout(
    () => {
      el.dataset.state = 'leaving';
      window.setTimeout(() => el.remove(), FADE_MS);
    },
    Math.max(0, MIN_VISIBLE_MS - performance.now()),
  );
}
