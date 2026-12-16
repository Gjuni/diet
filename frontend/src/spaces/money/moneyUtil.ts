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
  if (DARK_STEP[key]) return theme === 'dark' ? DARK_STEP[key] : key;
  return visibleOn(key, theme);
}

/** 색이 놓이는 면(--color-surface)과 최소 대비. 직접 고른 색이 바탕에 묻히지 않을 만큼만 잡는다 (파스텔은 그대로 보인다) */
const SURFACE = { light: { color: '#FDFBF6', min: 1.3 }, dark: { color: '#1B1E22', min: 2.2 } } as const;

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
const luminance = (hex: string) => {
  const [r, g, b] = channels(hex).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

/** 같은 색상에서 밝기만 바꾼다 (HSL 의 L) */
function withLightness(hex: string, l: number): string {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const mid = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * mid - 1));
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const a = s * Math.min(l, 1 - l);
  const ch = (n: number) => {
    const k = (n + h * 2) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `#${[ch(0), ch(8), ch(4)].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

/** 바탕과 너무 비슷해 안 보이는 색(흰색에 가까운 색, 어두운 테마의 남색)만 보일 때까지 밝기를 옮긴다. 저장된 값은 고른 그대로다 */
function visibleOn(hex: string, theme: 'light' | 'dark'): string {
  const { color, min } = SURFACE[theme];
  if (!/^#[0-9A-F]{6}$/.test(hex) || contrast(hex, color) >= min) return hex;
  const rgb = channels(hex);
  const from = (Math.max(...rgb) + Math.min(...rgb)) / 2;
  for (let i = 1; i <= 50; i++) {
    const l = theme === 'light' ? from - i * 0.02 : from + i * 0.02;
    if (l <= 0 || l >= 1) break;
    const next = withLightness(hex, l);
    if (contrast(next, color) >= min) return next;
  }
  return hex;
}

/**
 * 지출을 적을 때 접어서 보여 줄 카테고리: 자주 쓰는 것부터 max 개. 순서는 원래 순서 그대로다 (자주 쓴다고 자리가 바뀌면 손이 헷갈린다).
 * 지금 고른 것은 자주 쓰지 않아도 항상 보인다.
 */
export function visibleCategories<T extends { id: number; uses?: number }>(list: T[], selected: number | null, max: number): T[] {
  if (list.length <= max) return list;
  const top = [...list].sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0) || list.indexOf(a) - list.indexOf(b)).slice(0, max);
  const current = list.find((c) => c.id === selected);
  if (current && !top.includes(current)) top[max - 1] = current;
  return list.filter((c) => top.includes(c));
}

// ---------------------------------------------------------------------------
// 직접 추가한 색
// ---------------------------------------------------------------------------
/** 기본 6색 뒤에 보여 주는 내 색의 수 ("+" 까지 18칸 = 360px 화면에서 세 줄) */
export const MAX_MY_COLORS = 11;
const MY_COLORS_KEY = 'jjanfit.money.myColors';
const isPreset = (c: string) => (CATEGORY_PALETTE as readonly string[]).includes(c);

function readMyColors(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(MY_COLORS_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && /^#[0-9A-F]{6}$/.test(c)) : [];
  } catch {
    return [];
  }
}

/** 추가한 색을 이 기기에 남긴다 (카테고리에 쓴 색은 서버에도 있으므로 다른 기기에서도 보인다) */
export function rememberMyColors(colors: string[]): void {
  if (colors.length === 0) return;
  try {
    const old = readMyColors().filter((c) => !colors.includes(c));
    localStorage.setItem(MY_COLORS_KEY, JSON.stringify([...old, ...colors].slice(-MAX_MY_COLORS)));
  } catch {
    // 저장소를 쓸 수 없으면 기억하지 않는다.
  }
}

/**
 * 내 색: 카테고리에 쓰고 있는 색 + 이 기기에서 추가한 색 (기본 6색은 빼고, 추가한 순서대로).
 * 자리가 모자라면 쓰지 않는 오래된 색부터 뺀다. 지금 이 카테고리의 색(current)은 항상 남긴다.
 */
export function myColors(used: ReadonlyArray<string | null>, current: string | null, saved: string[] = readMyColors()): string[] {
  const inUse = [...new Set(used.filter((c): c is string => c !== null).map((c) => c.toUpperCase()))].filter((c) => !isPreset(c));
  const list = [...new Set([...inUse, ...saved])].filter((c) => !isPreset(c));
  while (list.length > MAX_MY_COLORS) {
    const spare = list.findIndex((c) => c !== current && !inUse.includes(c));
    list.splice(spare >= 0 ? spare : list.findIndex((c) => c !== current), 1);
  }
  return list;
}

/**
 * 색 고르기 창에서 색을 움직이는 동안 값이 계속 들어온다 → 새 칸 하나만 그 색으로 바뀐다.
 * live: 이번에 연 창에서 더한 칸 (아직 없으면 null). 이미 있는 색을 고르면 칸을 더하지 않는다.
 */
export function pickColor(list: string[], live: string | null, hex: string): { list: string[]; live: string | null } {
  const rest = live ? list.filter((c) => c !== live) : list;
  return isPreset(hex) || rest.includes(hex) ? { list: rest, live: null } : { list: [...rest, hex], live: hex };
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
