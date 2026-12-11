const nf1 = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 1, minimumFractionDigits: 0 });
const nf0 = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2, minimumFractionDigits: 0 });

/** 소수 첫째 자리까지 */
export const n1 = (v: number | null | undefined) => (v === null || v === undefined ? '-' : nf1.format(v));
export const n0 = (v: number | null | undefined) => (v === null || v === undefined ? '-' : nf0.format(v));
export const n2 = (v: number | null | undefined) => (v === null || v === undefined ? '-' : nf2.format(v));
export const signed = (v: number, digits = 1) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(digits)}`;

// -----------------------------------------------------------------------------
// 금액 표기 — 이전 짠핏(JJan-Fit `utils/format.js`)과 같은 규칙. 금액은 항상 원 단위 정수다.
// -----------------------------------------------------------------------------

/** 정확한 금액: '₩1,234,567' (음수는 '-₩1,234') */
export function fmtKRW(n: number | null | undefined): string {
  if (n == null) return '₩0';
  return `${n < 0 ? '-' : ''}₩${Math.abs(n).toLocaleString('ko-KR')}`;
}

/** 짧은 형태: ₩1.2만 / ₩3.4억 — 차트 눈금·요약용 */
export function fmtKRWShort(n: number | null | undefined): string {
  if (n == null) return '₩0';
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (a >= 100_000_000) return `${sign}₩${(a / 100_000_000).toFixed(1).replace(/\.0$/, '')}억`;
  if (a >= 10_000) return `${sign}₩${(a / 10_000).toFixed(1).replace(/\.0$/, '')}만`;
  return `${sign}₩${a.toLocaleString('ko-KR')}`;
}

/** 아주 짧은 형태 — 달력 칸용 (₩ 기호 없음, 0 이면 빈 문자열) */
export function fmtKRWTiny(n: number | null | undefined): string {
  if (n == null || n === 0) return '';
  const a = Math.abs(n);
  if (a >= 10_000_000) return `${(a / 10_000_000).toFixed(1).replace(/\.0$/, '')}천만`;
  if (a >= 10_000) return `${(a / 10_000).toFixed(a >= 1_000_000 ? 0 : 1).replace(/\.0$/, '')}만`;
  if (a >= 1_000) return `${(a / 1_000).toFixed(0)}천`;
  return String(a);
}

/** 수입은 +, 지출은 − 를 붙인다. 색만으로 구분하지 않기 위한 부호. */
export function fmtSigned(kind: 'income' | 'expense', amount: number): string {
  return `${kind === 'income' ? '+' : '−'}${fmtKRW(amount)}`;
}

/** 운동 시간(초) → '30분', '1시간 5분', '45초' */
export function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
  if (m > 0) return s > 0 ? `${m}분 ${s}초` : `${m}분`;
  return `${s}초`;
}
