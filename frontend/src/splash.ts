/**
 * 시작 화면(index.html 의 #splash)을 걷어 낸다.
 * 등장(동전·아령) → 이름 → 한 줄 소개까지가 한 묶음이라, 그 묶음이 끝날 때까지(1.3초)는 보여 준다.
 * 화면이 그보다 늦게 준비되면 준비되는 즉시 걷는다.
 */
const MIN_VISIBLE_MS = 1300;
const FADE_MS = 300;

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
