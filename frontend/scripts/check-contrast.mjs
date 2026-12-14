// 디자인 토큰의 색 대비 검사 (WCAG 2.x 대비율).  npm run check:contrast
//   글자: 4.5:1 이상 / 입력 칸 테두리·차트 표식 같은 UI 요소: 3:1 이상
// src/design/tokens.css 를 직접 읽어 계산하므로, 토큰을 바꾸면 여기서 바로 걸린다.
import fs from 'node:fs';
import path from 'node:path';

const css = fs.readFileSync(path.resolve(import.meta.dirname, '../src/design/tokens.css'), 'utf8');

function block(selector) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`블록을 찾을 수 없습니다: ${selector}`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  const vars = {};
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  return vars;
}

const light = block(':root');
const dark = { ...light, ...block("[data-theme='dark']") };

const resolve = (vars, name) => {
  let v = vars[name];
  for (let i = 0; i < 5 && v?.startsWith('var('); i++) v = vars[v.slice(4, -1).trim()];
  if (!/^#[0-9a-f]{6}$/i.test(v ?? '')) throw new Error(`${name} 은 6자리 hex 가 아닙니다: ${v}`);
  return v;
};

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// [앞, 뒤, 최소 대비, 설명]
const TEXT = 4.5;
const UI = 3;
const pairs = (onAccent) => [
  ['--color-text', '--color-bg', TEXT, '본문 / 바탕'],
  ['--color-text', '--color-surface', TEXT, '본문 / 면'],
  ['--color-text-sub', '--color-bg', TEXT, '보조 글자 / 바탕'],
  ['--color-text-sub', '--color-surface', TEXT, '보조 글자 / 면'],
  ['--color-text', '--color-sunken', TEXT, '전환 컨트롤의 글자 / 들어간 면'],
  ['--color-money-ink', '--color-surface', TEXT, '짠 글자색 / 면'],
  ['--color-money-ink', '--color-bg', TEXT, '짠 글자색 / 바탕'],
  ['--color-fit-ink', '--color-surface', TEXT, '핏 글자색 / 면'],
  ['--color-fit-ink', '--color-bg', TEXT, '핏 글자색 / 바탕'],
  ['--color-income-ink', '--color-surface', TEXT, '수입 글자색 / 면'],
  ['--color-expense-ink', '--color-surface', TEXT, '지출 글자색 / 면'],
  ['--color-expense-ink', '--color-bg', TEXT, '오류 글자색 / 바탕'],
  ['--color-money-ink', '--color-money-weak', TEXT, '짠 약한 이름표'],
  ['--color-fit-ink', '--color-fit-weak', TEXT, '핏 약한 이름표'],
  ['--color-notice-ink', '--color-notice-bg', TEXT, '안내 상자'],
  ['--slot-breakfast-ink', '--slot-breakfast-bg', TEXT, '끼니 이름표: 아침'],
  ['--slot-lunch-ink', '--slot-lunch-bg', TEXT, '끼니 이름표: 점심'],
  ['--slot-dinner-ink', '--slot-dinner-bg', TEXT, '끼니 이름표: 저녁'],
  ['--slot-snack-ink', '--slot-snack-bg', TEXT, '끼니 이름표: 간식/야식'],
  [onAccent, '--color-money', TEXT, '짠 대표색 위의 글자 (버튼)'],
  [onAccent, '--color-fit', TEXT, '핏 대표색 위의 글자 (버튼)'],
  ['--color-bg', '--color-text', TEXT, '토스트·고른 칩 (반전)'],
  ['--color-control-border', '--color-surface', UI, '입력 칸 테두리 / 면'],
  ['--color-control-border', '--color-bg', UI, '입력 칸 테두리 / 바탕'],
  ['--color-money-line', '--color-surface', UI, '짠 선·막대 / 면'],
  ['--color-fit-line', '--color-surface', UI, '핏 선·막대 / 면'],
  ['--color-money-line', '--color-bg', UI, '짠 선·막대 / 바탕'],
  ['--color-fit-line', '--color-bg', UI, '핏 선·막대 / 바탕'],
  ['--color-income', '--color-surface', UI, '수입 막대 / 면'],
  ['--color-expense', '--color-surface', UI, '지출 막대 / 면'],
  ['--color-mark-weight', '--color-surface', UI, '달력의 체중 잰 날 표시 / 면'],
  ['--slot-breakfast-line', '--color-bg', UI, '끼니 카드 테두리: 아침 / 바탕'],
  ['--slot-lunch-line', '--color-bg', UI, '끼니 카드 테두리: 점심 / 바탕'],
  ['--slot-dinner-line', '--color-bg', UI, '끼니 카드 테두리: 저녁 / 바탕'],
  ['--slot-snack-line', '--color-bg', UI, '끼니 카드 테두리: 간식/야식 / 바탕'],
];

let failed = 0;
for (const [name, vars, onAccent] of [
  ['밝은 테마', light, '#1A1D21'],
  ['어두운 테마', dark, '#111315'],
]) {
  console.log(`\n${name}`);
  for (const [fg, bg, min, label] of pairs(onAccent)) {
    const a = fg.startsWith('#') ? fg : resolve(vars, fg);
    const b = resolve(vars, bg);
    const r = ratio(a, b);
    const ok = r >= min;
    if (!ok) failed += 1;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${r.toFixed(2).padStart(5)} (>= ${min})  ${label}  ${a} / ${b}`);
  }
}
// 참고: 핏 대표색(#F07A2B)은 밝은 면에서 2.8:1 이라 글자·얇은 표식으로는 쓰지 않는다 (글자는 --color-fit-ink).
console.log(failed ? `\n실패 ${failed}건` : '\n모두 통과');
process.exit(failed ? 1 : 0);
