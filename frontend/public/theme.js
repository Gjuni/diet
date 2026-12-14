// 첫 화면이 그려지기 전에 테마를 정한다 (밝은 화면이 번쩍이지 않게).
// 저장값이 없으면 기기 설정을 따른다. 인라인 스크립트가 아니라 파일인 이유: CSP(script-src 'self').
(function () {
  var t = null;
  try {
    t = localStorage.getItem('jjanfit.theme');
  } catch (e) {}
  if (t !== 'light' && t !== 'dark') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#111315' : '#F3EEE4');
})();
