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
  /** 이 줄만 잘라 흐린 글자를 진하게 만든 사진 (다시 읽은 줄에만 있다) */
  closeUp?: string;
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

// ---------------------------------------------------------------------------
// 금액의 자리 바로잡기: 모델이 알려 주는 자리는 긴 목록의 아래로 갈수록 한 줄까지 밀린다 → 옆줄의 금액을 잘라 보여 주게 된다
// ---------------------------------------------------------------------------
type Box = NonNullable<ScanRow['box']>;
export interface TextLine {
  top: number;
  bottom: number;
  /** 바탕과 가장 크게 다른 정도 (회색으로 작게 적힌 잔액과 금액을 나눈다) */
  dark: number;
}

/** 금액이 적힌 열의 픽셀에서 글자가 있는 줄들 (px) */
export function textLines({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>): TextLine[] {
  const spread = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    let low = 255;
    let high = 0;
    for (let i = y * width * 4, end = i + width * 4; i < end; i += 4) {
      const l = (data[i]! * 77 + data[i + 1]! * 150 + data[i + 2]! * 29) >> 8;
      if (l < low) low = l;
      if (l > high) high = l;
    }
    spread[y] = high - low;
  }
  const ink = Math.max(24, spread.reduce((a, b) => Math.max(a, b), 0) * 0.25);
  const lines: TextLine[] = [];
  let top = -1;
  let dark = 0;
  for (let y = 0; y <= height; y++) {
    if (y < height && spread[y]! > ink) {
      if (top < 0) [top, dark] = [y, 0];
      dark = Math.max(dark, spread[y]!);
    } else if (top >= 0) {
      if (y - top >= 6) lines.push({ top, bottom: y, dark });
      top = -1;
    }
  }
  return lines;
}

/**
 * 목록의 줄마다 사진에서 실제로 그 금액이 적힌 줄을 찾는다. 첫 줄의 자리는 정확하므로 그 줄과 닮은(높이·진하기) 줄들을 위에서부터 차례로 짝짓는다.
 * 가까울수록, 첫 줄과 닮을수록 좋고, 금액처럼 생긴 줄을 건너뛰면 나쁘다. 밀린 정도는 아래로 가며 조금씩 커질 뿐이라 갑자기 바뀌어도 나쁘다
 * → 전체에서 가장 좋은 짝. 찾지 못한 줄은 null.
 * 기운 사진처럼 줄이 나뉘지 않으면 전체가 null 이다 (모델이 알려 준 자리를 그대로 쓴다).
 */
export function snapRows(boxes: Box[], lines: TextLine[], height: number): Array<[number, number] | null> | null {
  const [n, m] = [boxes.length, lines.length];
  if (n < 2 || m < 2) return null;
  const middle = boxes.map((b) => ((b[1] + b[3]) / 2) * height);
  const sorted = (list: number[]) => list.sort((a, b) => a - b);
  const gaps = sorted(middle.slice(1).map((v, i) => v - middle[i]!).filter((g) => g > 0));
  // 줄 사이의 간격. 빠뜨린 줄이 있으면 그 사이가 두 배로 벌어지므로 작은 쪽으로 본다
  const pitch = gaps[(gaps.length - 1) >> 1];
  if (!pitch) return null;
  const center = lines.map((l) => (l.top + l.bottom) / 2);
  const first = center.reduce((best, c, j) => (Math.abs(c - middle[0]!) < Math.abs(center[best]! - middle[0]!) ? j : best), 0);
  const size = lines[first]!.bottom - lines[first]!.top;
  const said = sorted(boxes.map((b) => (b[3] - b[1]) * height))[n >> 1]!;
  if (Math.abs(center[first]! - middle[0]!) > pitch * 0.35 || size > said * 2.2) return null;
  const like = lines.map((l) => {
    const shades = [l.dark, lines[first]!.dark];
    return Math.max(0, 1 - Math.abs((l.bottom - l.top) / size - 1) / 0.15) * (0.5 + (0.5 * Math.min(...shades)) / Math.max(...shades));
  });
  const slip = (i: number, j: number) => (center[j]! - middle[i]!) / pitch;
  const pair = (i: number, j: number) => (Math.abs(slip(i, j)) > 0.75 ? Infinity : 0.4 * Math.abs(slip(i, j)) + 0.6 * (1 - like[j]!));
  const LOST = 1.2;
  /** 건너뛴 줄들의 벌점: skipped[b] - skipped[a] = a..b-1 번째 줄 */
  const skipped = [0];
  for (const l of like) skipped.push(skipped.at(-1)! + 0.5 * l);
  type Step = { cost: number; from: [number, number] | null };
  const best: Step[][] = [];
  let end: { cost: number; at: [number, number] | null } = { cost: LOST * n + skipped[m]!, at: null };
  for (let i = 0; i < n; i++) {
    best.push([]);
    for (let j = 0; j < m; j++) {
      const own = pair(i, j);
      let step: Step = { cost: LOST * i + skipped[j]! + 0.8 * Math.abs(slip(i, j)), from: null };
      if (own < Infinity) {
        for (let p = Math.max(0, i - 4); p < i; p++) {
          for (let q = 0; q < j; q++) {
            const cost = best[p]![q]!.cost + LOST * (i - p - 1) + skipped[j]! - skipped[q + 1]! + 0.8 * Math.abs(slip(i, j) - slip(p, q));
            if (cost < step.cost) step = { cost, from: [p, q] };
          }
        }
      }
      step = { ...step, cost: step.cost + own };
      best[i]!.push(step);
      const total = step.cost + LOST * (n - 1 - i) + skipped[m]! - skipped[j + 1]!;
      if (total < end.cost) end = { cost: total, at: [i, j] };
    }
  }
  const out = new Array<[number, number] | null>(n).fill(null);
  for (let at = end.at; at; at = best[at[0]]![at[1]]!.from) out[at[0]] = [lines[at[1]]!.top, lines[at[1]]!.bottom];
  return out;
}

/** 금액이 적힌 열인데 읽은 줄이 없는 자리 [위, 아래] (0~1) → 빠뜨린 거래일 수 있다 */
export type Gap = [number, number];

/**
 * 읽은 줄들의 금액 자리를 사진의 실제 줄에 맞추고, 글자가 있는데 읽지 않은 자리도 찾는다.
 * column: 사진의 세로 띠를 픽셀로 돌려주는 함수
 */
export async function alignBoxes(rows: ScanRow[], column: (left: number, right: number) => Promise<Pick<ImageData, 'data' | 'width' | 'height'>>): Promise<{ rows: ScanRow[]; gaps: Gap[] }> {
  const at = rows.flatMap((r, i) => (r.box ? [i] : []));
  const boxes = at.map((i) => rows[i]!.box!);
  if (boxes.length < 2) return { rows, gaps: [] };
  const pixels = await column(Math.min(...boxes.map((b) => b[0])), Math.max(...boxes.map((b) => b[2])));
  const lines = textLines(pixels);
  const snapped = snapRows(boxes, lines, pixels.height);
  if (!snapped) return { rows, gaps: [] };
  // 버튼과 겹쳐 잔액까지 한 덩어리로 보이는 줄은 다른 금액만큼만 (금액이 위에 있다)
  const heights = snapped.flatMap((s) => (s ? [s[1] - s[0]] : [])).sort((a, b) => a - b);
  const usual = heights[(heights.length - 1) >> 1]!;
  const placed = rows.map((r, i): ScanRow => {
    const line = snapped[at.indexOf(i)];
    if (!r.box || !line) return r;
    const bottom = line[1] - line[0] > usual * 1.5 ? line[0] + usual : line[1];
    return { ...r, box: [r.box[0], line[0] / pixels.height, r.box[2], bottom / pixels.height] };
  });
  return { rows: placed, gaps: gapsIn(snapped, placed.flatMap((r) => (r.box ? [((r.box[1] + r.box[3]) / 2) * pixels.height] : [])), lines, pixels.height) };
}

/**
 * 읽은 줄들 사이나 바로 아래에, 어느 줄에서도 멀리 떨어진 진한 글자가 있는가.
 * 잔액처럼 금액에 붙어 있는 줄은 가까우므로 걸리지 않는다. 버튼과 겹쳐 한 덩어리로 보이는 줄도 찾는다.
 */
function gapsIn(snapped: Array<[number, number] | null>, center: number[], lines: TextLine[], height: number): Gap[] {
  const found = snapped.filter((s) => s !== null);
  if (found.length < snapped.length * 0.6 || found.length < 2) return [];
  const steps = center.slice(1).map((c, i) => c - center[i]!).sort((a, b) => a - b);
  const pitch = steps[(steps.length - 1) >> 1]!;
  const size = found.map(([a, b]) => b - a).sort((a, b) => a - b)[found.length >> 1]!;
  const ink = Math.max(...lines.filter((l) => found.some(([a]) => a === l.top)).map((l) => l.dark));
  return lines
    .filter((l) => {
      const near = Math.min(...center.map((c) => Math.max(0, l.top - c, c - l.bottom)));
      return l.bottom - l.top >= size * 0.85 && l.dark >= ink * 0.4 && l.top > found[0]![0] && l.top < Math.max(...center) + pitch * 1.6 && near > pitch * 0.45 && l.bottom < height - size * 0.5;
    })
    .map((l) => [l.top / height, Math.min(l.bottom, l.top + size) / height]);
}

/** 그 금액이 속한 줄 전체의 자리 [위, 아래]: 바로 윗줄의 금액 아래부터, 그 금액 조금 아래까지 (날짜·이름이 함께 들어온다) */
export function rowBand(boxes: Array<[number, number]>, target: [number, number]): [number, number] {
  const size = target[1] - target[0];
  const above = boxes.filter((b) => b[1] <= target[0]).sort((a, b) => b[1] - a[1])[0];
  const below = boxes.filter((b) => b[0] >= target[1]).sort((a, b) => a[0] - b[0])[0];
  const centers = [...boxes, target].map(([a, b]) => (a + b) / 2).sort((a, b) => a - b);
  const steps = centers.slice(1).map((c, i) => c - centers[i]!).filter((s) => s > size * 0.5).sort((a, b) => a - b);
  const pitch = steps[steps.length >> 1] ?? size * 6;
  const top = Math.max(above ? above[1] + size * 0.3 : 0, target[0] - pitch * 1.1);
  return [Math.max(0, top), Math.min(1, target[1] + Math.min(size * 2.2, below ? (below[0] - target[1]) * 0.5 : Infinity))];
}

/**
 * 빠뜨린 자리에서 찾은 것이 이미 있는 줄인가. 잘라 낸 사진에는 시각이나 날짜가 안 들어오기도 하므로, 있는 것만 견준다.
 * 시각이 둘 다 있는데 다르면 다른 거래다 (같은 가게에서 같은 금액을 여러 번 쓴 것일 수 있다).
 */
function isTwin(d: Draft, fresh: Draft): boolean {
  if (d.type !== fresh.type && d.amount > 0) return false;
  const timed = d.timed && fresh.timed;
  if (timed && d.time !== fresh.time) return false;
  const name = alike(d.name, fresh.name);
  const amount = d.amount > 0 && d.amount === fresh.amount;
  // 다른 사진(겹치게 찍은 화면, 긴 캡처의 옆 조각)이면 이름과 금액이 모두 같아야 한다
  if (d.photo !== fresh.photo) return name && amount;
  return timed ? name || amount : name && (amount || d.amount === 0);
}

export interface Reread {
  draft: Draft;
  closeUp: string;
  missed: boolean;
}

/** 한 줄만 다시 읽은 결과에서 그 줄을 고른다: 이름이나 시각이 같은 것, 하나뿐이면 그것 */
export function pickReread(rows: ScanRow[], wanted: Pick<Draft, 'name' | 'time' | 'timed'> | null): ScanRow | null {
  const hit = wanted && rows.find((r) => (r.title && wanted.name && alike(r.title, wanted.name)) || (wanted.timed && r.time === wanted.time));
  return hit || (rows.length === 1 ? rows[0]! : (rows.find((r) => r.amount !== null) ?? null));
}

/**
 * 다시 읽은 것을 초안에 넣는다. 가려졌던 금액이므로 늘 사용자가 확인한다 (sure = false).
 * 그 사이 사용자가 고쳤거나 지운 줄은 그대로 둔다.
 * missed: 빠뜨린 자리에서 찾은 것 → 새 줄로 끼워 넣는다. 금액도 자리도 못 적은 줄이 이미 있으면 그 줄을 채우고, 다 읽은 줄을 또 읽은 것이면 넣지 않는다.
 */
export function applyReread(list: Draft[], { draft: fresh, closeUp, missed }: Reread): Draft[] {
  const i = list.findIndex((d) => d.key === fresh.key || (missed && isTwin(d, fresh)));
  if (i >= 0) {
    const d = list[i]!;
    const filled: Draft =
      d.amount > 0
        ? { ...d, closeUp: d.sure ? d.closeUp : closeUp }
        : { ...d, amount: fresh.amount, other: fresh.other, sure: false, out: d.out ?? fresh.out, categoryId: d.categoryId ?? fresh.categoryId, box: d.box ?? fresh.box, closeUp };
    return list.map((x, k) => (k === i ? filled : x));
  }
  if (!missed || (!fresh.name && fresh.amount === 0)) return list;
  const after = list.findLastIndex((d) => d.photo === fresh.photo && d.box !== null && fresh.box !== null && d.box[1] < fresh.box[1]);
  const before = list.findIndex((d) => d.photo === fresh.photo);
  const to = after >= 0 ? after + 1 : Math.max(0, before);
  return [...list.slice(0, to), { ...fresh, sure: false, closeUp }, ...list.slice(to)];
}

/**
 * 금액 글자 둘레만 잘라 보이기 위한 값: 사진을 몇 배로 그리고 어디를 왼쪽 위에 둘지 (px).
 * 글자 높이가 19px 쯤 되게 키우되, 사진이 칸보다 좁아지지는 않게 한다. 금액의 오른쪽 끝이 칸의 80% 자리에 온다:
 * 모델이 알려 주는 자리는 왼쪽으로 밀리기도 해서, 끝에 바싹 붙이면 마지막 숫자가 잘린다.
 */
export function stripView(box: NonNullable<ScanRow['box']>, photo: { width: number; height: number }, strip: { width: number; height: number }) {
  const [x0, y0, x1, y1] = box;
  const textH = Math.max(1, (y1 - y0) * photo.height);
  const textW = Math.max(1, (x1 - x0) * photo.width);
  const scale = Math.max(strip.width / photo.width, Math.min(19 / textH, (strip.width * 0.7) / textW));
  const clamp = (v: number, size: number, room: number) => Math.min(Math.max(0, v), Math.max(0, size - room));
  return {
    width: photo.width * scale,
    height: photo.height * scale,
    left: clamp(x1 * photo.width * scale - strip.width * 0.8, photo.width * scale, strip.width),
    top: clamp(((y0 + y1) / 2) * photo.height * scale - strip.height / 2, photo.height * scale, strip.height),
  };
}
