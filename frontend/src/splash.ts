/**
 * 시작 화면(index.html 의 #splash)을 걷어 낸다.
 * 시작 화면이 곧 로딩 화면이다. 앱을 열 때마다 공책·덤벨 등장 → 이름 → 한 줄 소개 → 진행 막대 한 번까지를 끝까지 보여 준다.
 * 시간은 페이지를 연 때가 아니라 그림이 실제로 움직이기 시작한 때부터 잰다 (파일을 늦게 받으면 그만큼 늦게 시작하기 때문에,
 * 페이지를 연 때부터 재면 움직임이 중간에 끊긴다). 화면이 그보다 늦게 준비되면 준비되는 즉시 걷는다.
 */
/** 한 줄 소개가 다 나타나는 1.4초 + 읽을 시간. 진행 막대가 처음 한 번 지나가는 때(2.15초)와 맞췄다 */
const INTRO_MS = 2200;
/** 움직임을 줄이도록 설정한 기기: 멈춘 그림을 잠깐 보여 준다 */
const STILL_MS = 1200;
const FADE_MS = 300;

/** 시작 화면의 그림이 움직이기 시작한 뒤 흐른 시간(ms). 움직임이 없으면 null */
function introElapsed(el: HTMLElement): number | null {
  // 끝나지 않고 되풀이되는 움직임(바탕의 빛)의 시계를 읽는다. 한 번 하고 끝나는 움직임은 끝난 자리에서 시계가 멈춘다
  const t = el.querySelector('.sp-glow')?.getAnimations?.()[0]?.currentTime;
  return typeof t === 'number' ? t : null;
}

export function hideSplash(): void {
  const el = document.getElementById('splash');
  if (!el || el.dataset.state) return;
  el.dataset.state = 'ready';
  const elapsed = introElapsed(el);
  const wait = elapsed === null ? STILL_MS - performance.now() : INTRO_MS - elapsed;
  window.setTimeout(
    () => {
      el.dataset.state = 'leaving';
      window.setTimeout(() => el.remove(), FADE_MS);
    },
    Math.max(0, wait),
  );
}
