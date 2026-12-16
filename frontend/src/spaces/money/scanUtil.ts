import type { MoneyCategory, MoneyKind, ScanRow } from '../../api/types';
import { isValidDate, isValidTime, kstIso } from '../../lib/date';

/** 사진에서 읽은 내역의 초안. 사용자가 보고 고친 뒤 한 번에 저장한다 */
export interface Draft {
  key: string;
  /** 몇 번째 사진에서 나왔는지 */
  photo: number;
  type: MoneyKind | 'fixed';
  amount: number;
  /** 금액이 확인됐다 (두 모델이 같게 읽었거나, 사용자가 확인했거나 직접 적었다) */
  sure: boolean;
  other: number | null;
  name: string;
  memo: string;
  date: string;
  time: string;
  day: number | null;
  dateUnsure: boolean;
  /** 사진에 날짜가 있었다 (없으면 date 는 기본값이다) */
  dated: boolean;
  /** 사진에 시각이 있었다 */
  timed: boolean;
  categoryId: number | null;
  /** 저장하지 않는 까닭. null 이면 저장한다 */
  out: 'canceled' | 'duplicate' | 'repeated' | 'removed' | null;
  box: ScanRow['box'];
}

export const OUT_LABEL: Record<NonNullable<Draft['out']>, string> = { canceled: '취소된 거래', duplicate: '이미 있음', repeated: '겹침', removed: '뺌' };

export interface Defaults {
  today: string;
  now: string;
  /** 사진에 날짜가 없을 때 (달력에서 고른 날 → 없으면 오늘) */
  date?: string;
}

export function draftsOf(rows: ScanRow[], photo: number, d: Defaults): Draft[] {
  return rows.map((r, i) => {
    const date = r.date ?? d.date ?? d.today;
    return {
      key: `${photo}-${i}`,
      photo,
      type: r.type,
      amount: r.amount ?? 0,
      sure: r.sure && r.amount !== null,
      other: r.other,
      name: [...(r.title ?? '')].slice(0, 20).join(''),
      memo: r.memo ?? '',
      date,
      time: r.time ?? (date === d.today ? d.now : '12:00'),
      day: r.day,
      // 사진에 날짜가 없어 오늘로 채웠으면 말없이 넘어가지 않는다 (달력에서 고른 날에 적는 중이면 그 날이다)
      dateUnsure: r.date_unsure || (r.type !== 'fixed' && r.date === null && !d.date),
      dated: r.type === 'fixed' || r.date !== null,
      timed: r.time !== null,
      categoryId: r.category_id,
      out: r.skip,
      box: r.box,
    };
  });
}

const plain = (s: string) => s.replace(/[^0-9A-Za-z가-힣]/g, '').toLowerCase();

/** 같은 거래로 볼 이름: 사진마다 조금 다르게 읽기도 한다 ("카카오" / "카카오T") */
const alike = (a: string, b: string) => {
  const [x, y] = [plain(a), plain(b)];
  return x === y || (Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x)));
};
const sameMoney = (a: Draft, b: Draft) => a.type === b.type && a.amount === b.amount && a.amount > 0 && alike(a.name, b.name);
const DAY_MS = 86_400_000;

/**
 * 목록의 날짜는 묶음의 제목("12월 15일")으로 한 번만 적혀 있어서, 스크롤한 화면이나 긴 캡처의 둘째 조각은 첫 줄들에 날짜가 없다.
 *  - 그 줄들 가운데 하나가 다른 사진의 날짜 있는 줄과 같은 거래면(시각·금액·이름) 그 날짜다. 첫 제목이 나오기 전의 줄은 모두 같은 날이다.
 *  - 같은 사진을 나눈 조각이면 앞 조각의 마지막 날짜가 이어진다.
 * groups: 사진마다의 줄, fileOf: 그 사진이 몇 번째 파일에서 나왔는지
 */
export function inheritDates(groups: Draft[][], fileOf: number[]): Draft[][] {
  const out: Draft[][] = [];
  groups.forEach((rows, i) => {
    const end = rows.findIndex((d) => d.dated);
    const head = rows.slice(0, end < 0 ? rows.length : end);
    const others = [...out, ...groups.slice(i + 1)].flat().filter((d) => d.dated && d.type !== 'fixed');
    const twin = head.map((h) => others.find((o) => sameMoney(o, h) && o.time === h.time)).find((o) => o);
    const before = i > 0 && fileOf[i - 1] === fileOf[i] ? out[i - 1]!.findLast((d) => d.dated && d.type !== 'fixed') : undefined;
    const date = (twin ?? before)?.date;
    out.push(date && rows.length > 0 ? rows.map((d, k) => (k < head.length ? { ...d, date, dated: true, dateUnsure: false } : d)) : rows);
  });
  return out;
}

/** 시각(분)·금액·이름이 모두 같은데 날짜만 하루 다르면 한쪽이 날짜 제목을 잘못 이은 것이다 */
const daysApart = (a: Draft, b: Draft) => Math.abs(Date.parse(a.date) - Date.parse(b.date)) / DAY_MS;

/** 여러 장에 걸쳐 같은 거래가 두 번 찍혔으면 (겹치게 찍은 화면) 뒤의 것을 뺀다. 같은 사진 안의 같은 줄은 실제로 두 번 산 것일 수 있어 그대로 둔다 */
export function dropRepeated(list: Draft[]): Draft[] {
  const same = (a: Draft, b: Draft) => a.photo !== b.photo && sameMoney(a, b) && (a.type === 'fixed' || (a.time === b.time && daysApart(a, b) <= (a.timed && b.timed ? 1 : 0)));
  const matched = new Set<string>();
  return list.map((d, i) => {
    if (d.out) return d;
    const twin = list.slice(0, i).find((p) => !matched.has(p.key) && !p.out && same(p, d));
    if (!twin) return d;
    matched.add(twin.key);
    return { ...d, out: 'repeated' };
  });
}

/** 이대로 저장할 수 없는 까닭 (저장하지 않는 줄이면 null) */
export function problemOf(d: Draft, today: string): string | null {
  if (d.out) return null;
  if (d.type === 'fixed' && !d.name.trim()) return '지출명을 입력해 주세요.';
  if (d.amount <= 0) return '금액을 입력해 주세요.';
  if (!d.sure) return '금액을 확인해 주세요.';
  if (d.type === 'fixed') return d.day === null ? '매달 며칠인지 골라 주세요.' : null;
  if (d.categoryId === null) return '카테고리를 골라 주세요.';
  if (!isValidDate(d.date) || d.date > today) return '오늘까지의 날짜만 기록할 수 있어요.';
  return isValidTime(d.time) ? null : '시각을 다시 입력해 주세요.';
}

/** 종류를 바꾼다: 카테고리는 종류마다 다르므로 그 종류에 없는 것이면 비운다 */
export function withType(d: Draft, type: Draft['type'], categories: MoneyCategory[]): Draft {
  if (type === 'fixed') return { ...d, type, name: d.name || [...d.memo].slice(0, 20).join(''), day: d.day ?? Number(d.date.slice(8)) };
  const keep = categories.some((c) => c.id === d.categoryId && c.kind === type && !c.is_fixed);
  return { ...d, type, memo: d.memo || d.name, categoryId: keep ? d.categoryId : null };
}

export function batchOf(list: Draft[], batchId: string) {
  const use = list.filter((d) => !d.out);
  return {
    batch_id: batchId,
    records: use.filter((d) => d.type !== 'fixed').map((d) => ({ kind: d.type as MoneyKind, category_id: d.categoryId!, amount: d.amount, memo: d.memo.trim() || null, occurred_at: kstIso(d.date, d.time) })),
    fixed: use.filter((d) => d.type === 'fixed').map((d) => ({ name: d.name.trim(), amount: d.amount, day: d.day! })),
  };
}

export function sumsOf(list: Draft[]): { count: number; income: number; expense: number } {
  const use = list.filter((d) => !d.out);
  const sum = (f: (d: Draft) => boolean) => use.filter(f).reduce((s, d) => s + d.amount, 0);
  return { count: use.length, income: sum((d) => d.type === 'income'), expense: sum((d) => d.type !== 'income') };
}

/** 금액 칸에 친 글자 → 원 (숫자만 본다. 너무 크면 그대로 둔다) */
export function typedAmount(text: string, current: number): number {
  const digits = text.replace(/\D/g, '').slice(0, 13);
  const n = digits ? Number(digits) : 0;
  return n <= 100_000_000_000 ? n : current;
}

/**
 * 금액 글자 둘레만 잘라 보이기 위한 값: 사진을 몇 배로 그리고 어디를 왼쪽 위에 둘지 (px).
 * 글자 높이가 19px 쯤 되게 키우되, 사진이 칸보다 좁아지지는 않게 한다. 금액의 오른쪽 끝이 칸의 오른쪽에 온다.
 */
export function stripView(box: NonNullable<ScanRow['box']>, photo: { width: number; height: number }, strip: { width: number; height: number }) {
  const [x0, y0, x1, y1] = box;
  const textH = Math.max(1, (y1 - y0) * photo.height);
  const textW = Math.max(1, (x1 - x0) * photo.width);
  const scale = Math.max(strip.width / photo.width, Math.min(19 / textH, (strip.width * 0.8) / textW));
  const clamp = (v: number, size: number, room: number) => Math.min(Math.max(0, v), Math.max(0, size - room));
  return {
    width: photo.width * scale,
    height: photo.height * scale,
    left: clamp(x1 * photo.width * scale - strip.width * 0.94, photo.width * scale, strip.width),
    top: clamp(((y0 + y1) / 2) * photo.height * scale - strip.height / 2, photo.height * scale, strip.height),
  };
}
