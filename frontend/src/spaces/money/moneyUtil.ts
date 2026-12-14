import type { MoneyKind } from '../../api/types';

/** 카테고리 색 팔레트 (서버 CATEGORY_PALETTE 와 같은 순서). 차트에서 이웃한 조각끼리 구분되도록 검증한 6색. */
export const CATEGORY_PALETTE = ['#F47230', '#00B894', '#F2A600', '#EE7FAC', '#008A17', '#6A4CE2'] as const;

/** 어두운 바탕에서는 같은 색상의 어두운 바탕용 단계로 바꿔 그린다 (저장된 값은 밝은 바탕 기준). */
const DARK_STEP: Record<string, string> = {
  '#F47230': '#E76624',
  '#00B894': '#00A888',
  '#F2A600': '#D28E05',
  '#EE7FAC': '#E24D8B',
  '#008A17': '#0AAC23',
  '#6A4CE2': '#9887EF',
};

export function categoryColor(color: string | null, theme: 'light' | 'dark'): string {
  if (!color) return 'var(--chart-other)';
  const key = color.toUpperCase();
  return theme === 'dark' ? (DARK_STEP[key] ?? key) : key;
}

export const KIND_LABEL: Record<MoneyKind, string> = { income: '수입', expense: '지출' };

/**
 * 달력에서 날짜를 눌렀을 때 화면을 얼마나 내릴지 (px. 0 이면 그대로 둔다).
 * 그날 내역 칸의 시작이 잘 보이는 자리까지만 내린다: 내역이 짧으면 칸 전체가, 길면 보이는 높이의 62% 가 보이도록.
 * 칸을 화면 맨 위까지 올려 버리지 않는다 → 달력의 아랫줄들이 남아 있어 다른 날짜를 이어서 누를 수 있다.
 * 이미 그만큼 보이면 움직이지 않는다 (위로 되돌리지는 않는다).
 *   box: 내역 칸의 지금 자리, view: 상단 바 아래 ~ 하단 탭 위 (모두 화면 좌표)
 */
export function dayListScroll(box: { top: number; height: number }, view: { top: number; bottom: number }): number {
  const room = view.bottom - view.top;
  const show = Math.min(box.height + 12, room * 0.62);
  const wantTop = Math.max(view.top + 8, view.bottom - show);
  return Math.max(0, Math.round(box.top - wantTop));
}

const LAST_CATEGORY_KEY = 'jjanfit.money.lastCategory';

/** 종류별로 마지막에 쓴 카테고리. 다음에 추가할 때 미리 골라 둔다 (탭 수를 줄이기 위해). */
export function readLastCategory(): Partial<Record<MoneyKind, number>> {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_CATEGORY_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Partial<Record<MoneyKind, number>>) : {};
  } catch {
    return {};
  }
}

export function rememberLastCategory(kind: MoneyKind, id: number): void {
  try {
    localStorage.setItem(LAST_CATEGORY_KEY, JSON.stringify({ ...readLastCategory(), [kind]: id }));
  } catch {
    // 저장소를 쓸 수 없으면 기억하지 않는다.
  }
}
