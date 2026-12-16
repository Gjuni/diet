import { addDays, isValidDateString } from '../lib/time.js';
import type { MoneyKind } from './defaults.js';

/**
 * 가계부 사진에서 읽은 글자를 금액·날짜로 바꾸고 맞는지 확인하는 계산 (AI 를 부르지 않는다. 모두 순수 함수).
 *
 * 금액은 절대 틀리면 안 된다. AI 는 적힌 글자를 옮겨 적기만 하고, 여기서
 *  1) 글자를 원 단위 정수로 바꾼다. 조금이라도 이상하면(쉼표 자리가 틀림, 외화, 글자가 섞임) 바꾸지 않고 사용자에게 묻는다.
 *  2) 사진 안의 다른 숫자와 맞춰 본다: 공급가액 + 부가세 = 합계, 합계 − 포인트 = 결제 금액, 통장은 잔액의 차이 = 거래 금액.
 *  3) 다른 모델이 같은 사진에서 따로 읽은 금액과 맞춰 본다.
 *  4) 글자가 또렷한지 픽셀로 잰 값을 본다. 흐린 사진에서는 모델들이 똑같이 잘못 읽으므로 3)만으로는 믿지 않는다.
 * 어느 쪽으로도 확인되지 않은 금액은 "확인 필요"로 표시하고, 사용자가 눈으로 보고 누르기 전에는 저장하지 않는다.
 */

export type ScanKind = 'receipt' | 'statement' | 'fixed_memo' | 'none';
export type RowType = MoneyKind | 'fixed';

/** AI 가 옮겨 적은 한 줄 */
export interface RawRow {
  type: RowType;
  title: string | null;
  amount_text: string | null;
  clear: boolean;
  balance_text: string | null;
  canceled: boolean;
  goods: string[];
  goods_count: number | null;
  year: number | null;
  month: number | null;
  day: number | null;
  day_word: string | null;
  time: string | null;
  category: string | null;
  box: number[] | null;
}
export interface RawScan {
  kind: ScanKind;
  rows: RawRow[];
  figures: Array<{ name: string; amount_text: string }>;
}

const MAX_WON = 100_000_000_000;

/**
 * 적힌 글자 → 원 단위 정수 (부호 포함). 확실하지 않으면 null.
 *   "12,500원" "₩12,500" "-38,900원" "+35,000" "(4,000)" "12.500"(흐린 쉼표) "7만 8천원" "4만5천" "3.5만" "1억 2,000만원"
 *   "12,50"(쉼표 자리가 틀림) "$4.99"(외화) "12,5OO"(글자) → null
 */
export function parseWon(text: string | null | undefined): number | null {
  if (!text) return null;
  let s = text.normalize('NFKC').replace(/\s+/g, '').replace(/[−–—‒﹣]/g, '-').replace(/，/g, ',');
  if (/[$€£¥]|USD|EUR|JPY|CNY|달러|엔화|유로/i.test(s)) return null;
  s = s.replace(/KRW|₩|\\/gi, '').replace(/원(정)?$/, '');
  let sign = 1;
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1);
  }
  const m = /^([+-]?)(.*?)(-?)$/.exec(s)!;
  if (m[1] === '-' || m[3] === '-') sign = -1;
  s = m[2]!.replace(/원$/, '');
  if (!s) return null;

  const plain = (t: string): number | null => (/^\d{1,3}([,.]\d{3})+$/.test(t) && !(t.includes(',') && t.includes('.')) ? Number(t.replace(/[,.]/g, '')) : /^\d{1,12}$/.test(t) ? Number(t) : null);
  let value = plain(s);
  if (value === null) {
    const u = /^(?:(\d+(?:\.\d+)?)억)?(?:(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)만)?(?:(\d+(?:\.\d+)?)천)?(?:(\d)백)?(\d{1,3}(?:,\d{3})+|\d{1,4})?$/.exec(s);
    if (!u || !(u[1] || u[2] || u[3] || u[4])) return null;
    const n = (t: string | undefined) => (t ? Number(t.replace(/,/g, '')) : 0);
    value = n(u[1]) * 1e8 + n(u[2]) * 1e4 + n(u[3]) * 1e3 + n(u[4]) * 100 + n(u[5]);
    value = Math.round(value * 100) / 100;
  }
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_WON) return null;
  return value === 0 ? 0 : sign * value;
}

/** 실제로 낸 돈이 아닌 숫자: 이것이 결제 금액과 같다고 해서 근거가 되지는 않는다 */
const NOT_PAID = /받은|거스름|잔돈|낸\s*돈|적립|잔여|잔액|한도/;
const GOODS = /^물건/;

/**
 * 영수증의 결제 금액이 사진 안의 다른 숫자와 맞는가.
 *  - 이름이 다른 두 줄에 같은 금액이 적혀 있다 (합계 = 카드 승인)
 *  - 공급가액 + 부가세(+ 면세) = 금액, 합계 − 포인트·할인 = 금액, 받은금액 − 거스름돈 = 금액
 *  - 산 물건의 합(− 할인 + 배달비) = 금액
 */
export function receiptEvidence(amount: number, figures: RawScan['figures']): boolean {
  const all = figures.map((f) => ({ name: f.name, v: parseWon(f.amount_text) })).filter((f): f is { name: string; v: number } => f.v !== null && f.v !== 0);
  const goods = all.filter((f) => GOODS.test(f.name));
  const sums = all.filter((f) => !GOODS.test(f.name));
  const cash = sums.find((f) => /받은|낸\s*돈/.test(f.name));
  const change = sums.find((f) => /거스름|잔돈/.test(f.name));
  if (cash && change && Math.abs(cash.v) - Math.abs(change.v) === amount) return true;
  const paid = sums.filter((f) => !NOT_PAID.test(f.name));
  if (new Set(paid.filter((f) => f.v === amount).map((f) => f.name.replace(/\s/g, ''))).size >= 2) return true;
  // 빼는 줄은 부호가 적혀 있지 않아도 뺀다
  const minus = /할인|쿠폰|에누리|포인트|캐시|상품권|기프트/;
  const signed = paid.map((f) => (minus.test(f.name) ? -Math.abs(f.v) : f.v));
  const others = signed.filter((v) => v !== amount);
  for (let i = 0; i < others.length; i++) {
    for (let j = i + 1; j < others.length; j++) {
      if (others[i]! + others[j]! === amount) return true;
      for (let k = j + 1; k < others.length; k++) if (others[i]! + others[j]! + others[k]! === amount) return true;
    }
  }
  if (goods.length > 0) {
    const g = goods.reduce((s, f) => s + f.v, 0);
    const extras = paid.filter((f) => minus.test(f.name) || /배달|포장|봉사|수수료/.test(f.name)).map((f) => (minus.test(f.name) ? -Math.abs(f.v) : f.v));
    // 할인 줄은 물건마다 이미 빼고 적은 영수증도 있다 → 일부만 더한 경우까지 본다
    for (let mask = 0; mask < 1 << Math.min(extras.length, 6); mask++) {
      const x = extras.reduce((s, v, i) => (mask & (1 << i) ? s + v : s), 0);
      if (g + x === amount && (goods.length > 1 || x !== 0)) return true;
    }
  }
  return false;
}

export type ChainMark = 'ok' | 'broken' | null;

/**
 * 통장: 잔액이 이어지는가. 위가 최신이면 "이 줄의 잔액 − 아랫줄의 잔액 = 이 줄의 금액", 오래된 것이 위면 반대로 본다.
 * 입금은 +, 출금은 − 로 본다. signed 는 잔액으로 본 그 줄의 금액(부호 포함). 이웃한 줄의 잔액이 없으면 null.
 */
export function balanceChain(rows: Array<{ amount: number | null; income: boolean; balance: number | null }>): Array<{ mark: ChainMark; signed: number | null }> {
  const diff = (newestFirst: boolean) =>
    rows.map((r, i) => {
      const prev = rows[newestFirst ? i + 1 : i - 1];
      return r.balance !== null && prev && prev.balance !== null ? r.balance - prev.balance : null;
    });
  const score = (d: Array<number | null>) => d.filter((v, i) => v !== null && rows[i]!.amount !== null && Math.abs(v) === rows[i]!.amount).length;
  const down = diff(true);
  const up = diff(false);
  const signed = score(up) > score(down) ? up : down;
  return rows.map((r, i) => {
    const v = signed[i] ?? null;
    if (v === null || r.amount === null) return { mark: null, signed: v };
    return { mark: Math.abs(v) === r.amount ? 'ok' : 'broken', signed: v };
  });
}

/** 글자의 비슷한 정도 (0~1): 두 글자씩 잘라 겹치는 비율 */
export function similar(a: string | null, b: string | null): number {
  const norm = (s: string | null) => (s ?? '').normalize('NFKC').toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
  const [x, y] = [norm(a), norm(b)];
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length === 1 || y.length === 1) return x.includes(y) || y.includes(x) ? 0.5 : 0;
  const grams = (s: string) => Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2));
  const gy = grams(y);
  let hit = 0;
  for (const g of grams(x)) {
    const at = gy.indexOf(g);
    if (at >= 0) {
      hit += 1;
      gy.splice(at, 1);
    }
  }
  return (2 * hit) / (x.length + y.length - 2);
}

interface Pairable {
  amount: number | null;
  title: string | null;
  time: string | null;
  date: string | null;
}

/**
 * 두 모델이 읽은 줄을 짝짓는다 (둘 다 위에서 아래로 적었으므로 순서를 지킨다).
 * 한쪽이 줄을 빠뜨렸거나 더 적었어도 나머지가 밀리지 않게 전체에서 가장 잘 맞는 짝을 찾는다. 돌려주는 것: a 의 줄마다 b 의 번호 (없으면 -1)
 */
export function pairRows(a: Pairable[], b: Pairable[]): number[] {
  const gain = (x: Pairable, y: Pairable) => {
    const s = (x.amount !== null && x.amount === y.amount ? 3 : 0) + 2 * similar(x.title, y.title) + (x.time && x.time === y.time ? 1.5 : 0) + (x.date && x.date === y.date ? 0.5 : 0);
    return s >= 1.5 ? s : 0;
  };
  const n = a.length;
  const m = b.length;
  // 한 줄짜리끼리는 무엇이 다르든 같은 것을 읽은 것이다
  if (n === 1 && m === 1) return [0];
  const best = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, gain(a[i]!, b[j]!) + best[i + 1]![j + 1]!);
  const out = new Array<number>(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m; ) {
    const g = gain(a[i]!, b[j]!);
    if (g > 0 && best[i]![j] === g + best[i + 1]![j + 1]!) out[i++] = j++;
    else if (best[i]![j] === best[i + 1]![j]) i++;
    else j++;
  }
  return out;
}

/** 적힌 날짜 → 'YYYY-MM-DD'. 연도가 없으면 오늘을 넘지 않는 가장 가까운 해. 없는 날짜이거나 오늘보다 뒤면 null */
export function resolveDate(r: Pick<RawRow, 'year' | 'month' | 'day' | 'day_word'>, today: string): string | null {
  if (r.month === null || r.day === null) {
    if (r.day_word?.includes('오늘')) return today;
    if (r.day_word?.includes('어제')) return addDays(today, -1);
    return null;
  }
  const at = (y: number) => `${String(y).padStart(4, '0')}-${String(r.month).padStart(2, '0')}-${String(r.day).padStart(2, '0')}`;
  const thisYear = Number(today.slice(0, 4));
  if (r.year !== null) {
    const d = at(r.year < 100 ? 2000 + r.year : r.year);
    return isValidDateString(d) && d <= today && d >= '2000-01-01' ? d : null;
  }
  for (const y of [thisYear, thisYear - 1, thisYear - 2, thisYear - 3, thisYear - 4]) {
    const d = at(y);
    if (isValidDateString(d) && d <= today) return d;
  }
  return null;
}

/** 'H:MM' → 'HH:MM'. 시각이 아니면 null */
export function resolveTime(text: string | null): string | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec((text ?? '').trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1]!.padStart(2, '0')}:${m[2]}` : null;
}

// -----------------------------------------------------------------------------
// 두 모델이 읽은 것을 하나로
// -----------------------------------------------------------------------------
export interface ScanRow {
  type: RowType;
  title: string | null;
  goods: string[];
  goods_count: number | null;
  /** 원 단위 정수 (항상 0 이상). 읽지 못했으면 null → 사용자가 넣는다 */
  amount: number | null;
  /** 금액(과 수입·지출)이 확인됐다. false 면 사용자가 눈으로 확인해야 저장된다 */
  sure: boolean;
  /** 읽은 모델이 모두 "가려졌거나 흐리다"고 한 금액. 더 기다려도 확정되지 않는다 → 앱이 그 줄만 크게 보여 주고 확인받는다 */
  hidden: boolean;
  /** 확인되지 않았을 때 다른 모델이 읽은 금액 */
  other: number | null;
  date: string | null;
  time: string | null;
  /** fixed: 매달 며칠 */
  day: number | null;
  /** 두 모델이 읽은 날짜가 다르거나, 적힌 날짜를 쓸 수 없다 (없는 날짜·오늘보다 뒤) */
  date_unsure: boolean;
  category: string | null;
  canceled: boolean;
  /** 금액 글자의 자리 [왼쪽, 위, 오른쪽, 아래] 0~1 */
  box: [number, number, number, number] | null;
}

const boxOf = (b: number[] | null): ScanRow['box'] => {
  if (!b || b.length !== 4) return null;
  const [top, left, bottom, right] = b.map((v) => v / 1000) as [number, number, number, number];
  return left >= 0 && top >= 0 && right <= 1 && bottom <= 1 && right - left > 0.005 && bottom - top > 0.002 ? [left, top, right, bottom] : null;
};

/** 모델이 알려 주는 자리는 사진 높이의 2% 쯤 밀리기도 한다 → 둘 다 있으면 가운데를 쓴다 (너무 다르면 앞의 것) */
function midBox(a: ScanRow['box'], b: ScanRow['box']): ScanRow['box'] {
  if (!a || !b) return a ?? b;
  if (Math.abs(a[1] + a[3] - b[1] - b[3]) / 2 > 0.05) return a;
  return a.map((v, i) => (v + b[i]!) / 2) as ScanRow['box'];
}

interface Read {
  raw: RawRow;
  /** 부호를 뗀 금액 */
  amount: number | null;
  negative: boolean;
  date: string | null;
  time: string | null;
}

const readOf = (raw: RawRow, today: string): Read => {
  const v = parseWon(raw.amount_text);
  return {
    raw,
    amount: v === null || v === 0 ? null : Math.abs(v),
    negative: v !== null && v < 0,
    date: raw.type === 'fixed' ? null : resolveDate(raw, today),
    time: resolveTime(raw.time),
  };
};

const pairable = (r: Read): Pairable => ({ amount: r.amount, title: r.raw.title, time: r.time, date: r.date ?? (r.raw.type === 'fixed' && r.raw.day !== null ? String(r.raw.day) : null) });
const dayOf = (r: Read | null) => (r && r.raw.day !== null && r.raw.day >= 1 && r.raw.day <= 31 ? r.raw.day : null);

/**
 * main(금액을 읽는 모델)의 줄을 기준으로, check(따로 읽은 모델)와 사진 안의 다른 숫자로 금액을 확인한다.
 *
 * 확인된 것(sure)으로 치는 경우
 *  - 두 모델이 같은 금액을 읽었고, 사진의 다른 숫자와 어긋나지 않는다
 *  - 두 모델이 다르게 읽었거나 한쪽뿐이지만, 사진 안의 계산(합계·잔액)이 그 금액 하나만 맞다고 한다
 * 나머지는 모두 사용자가 확인한다. 두 모델의 다수결로 정하지 않는다.
 */
export function mergeScans(main: RawScan, check: RawScan | null, today: string, legible: boolean | null = null): ScanRow[] {
  if (main.kind === 'none') return [];
  const a = main.rows.map((r) => readOf(r, today));
  const b = (check && check.kind !== 'none' ? check.rows : []).map((r) => readOf(r, today));
  const pairs = pairRows(a.map(pairable), b.map(pairable));

  // 통장의 잔액: 두 모델이 읽은 잔액이 다르면 근거로 쓰지 않는다
  const balance = (r: Read | undefined) => {
    const v = parseWon(r?.raw.balance_text);
    return v === null ? null : v;
  };
  const balances = a.map((r, i) => {
    const mine = balance(r);
    const theirs = pairs[i]! >= 0 ? balance(b[pairs[i]!]) : null;
    return mine !== null && theirs !== null && mine !== theirs ? null : mine;
  });
  const chain = main.kind === 'statement' ? balanceChain(a.map((r, i) => ({ amount: r.amount, income: r.raw.type === 'income', balance: balances[i]! }))) : [];
  const linked = chain.filter((c) => c.mark === 'ok').length;
  /** 대부분의 줄에서 잔액이 이어진다 → 이어지지 않는 줄은 잘못 읽은 것이다 (일부만 골라 보여 주는 화면이면 대부분 이어지지 않는다) */
  const chainWorks = linked >= 2 && linked > chain.filter((c) => c.mark === 'broken').length;
  const unsigned = a.filter((r) => r.raw.type === 'expense' && !r.negative).length > a.filter((r) => r.raw.type === 'expense' && r.negative).length;

  const total = (s: RawScan | null, reads: Read[]) => {
    const t = s?.figures.map((f) => parseWon(f.amount_text)).find((v) => v !== null && v > 0) ?? null;
    return t !== null && reads.length > 1 && reads.every((r) => r.amount !== null) && reads.reduce((n, r) => n + r.amount!, 0) === t;
  };
  const memoAdds = main.kind === 'fixed_memo' && total(main, a);

  const rows = a.map((r, i): ScanRow => {
    const o = pairs[i]! >= 0 ? b[pairs[i]!]! : null;
    const link = chain[i];
    const fits = (v: number | null, figures: RawScan['figures'] | undefined) =>
      v !== null &&
      (main.kind === 'receipt' && a.length === 1 ? receiptEvidence(v, figures ?? []) : main.kind === 'statement' ? chainWorks && link?.signed != null && Math.abs(link.signed) === v : memoAdds && v === r.amount);
    const mine = fits(r.amount, main.figures);
    const theirs = o !== null && fits(o.amount, check?.figures);
    const agree = o !== null && r.amount !== null && o.amount === r.amount;

    let amount = r.amount;
    let sure: boolean;
    // 흐린 사진이거나, 하나라도 "이 금액은 흐리다"고 했으면(버튼에 가려 비쳐 보이는 숫자) 둘이 같아도 검산까지 맞아야 확정한다
    if (agree) sure = (mine || theirs || (legible !== false && r.raw.clear && o.raw.clear)) && !(chainWorks && link?.mark === 'broken');
    else if (o !== null && o.amount !== null && mine !== theirs) {
      amount = mine ? r.amount : o.amount;
      sure = legible !== false;
    } else {
      // 하나만 읽었으면 그 값을 보여 주고 확인을 받는다
      amount = r.amount ?? o?.amount ?? null;
      sure = (o === null || o.amount === null) && mine && legible !== false;
    }

    // 수입인지 지출인지도 금액만큼 중요하다: 잔액이 늘었으면 수입, 줄었으면 지출
    let type = r.raw.type;
    if (type !== 'fixed' && chainWorks && link?.signed != null && Math.abs(link.signed) === amount) type = link.signed > 0 ? 'income' : 'expense';
    else if (o !== null && o.raw.type !== type) sure = false;

    const printed = r.raw.month !== null || r.raw.day !== null;
    const fixed = type === 'fixed';
    const day = fixed ? (dayOf(r) ?? null) : null;
    const category = [r.raw.category, o?.raw.type === type ? o.raw.category : null].find((c) => c) ?? null;
    return {
      type,
      title: r.raw.title ?? o?.raw.title ?? null,
      goods: main.kind === 'receipt' ? r.raw.goods : [],
      goods_count: main.kind === 'receipt' ? r.raw.goods_count : null,
      amount,
      sure: sure && amount !== null,
      hidden: !r.raw.clear && (o === null || !o.raw.clear),
      other: o !== null && o.amount !== null && o.amount !== amount ? o.amount : r.amount !== amount ? r.amount : null,
      date: fixed ? null : (r.date ?? (printed ? null : (o?.date ?? null))),
      time: fixed ? null : (r.time ?? o?.time ?? null),
      day,
      date_unsure: fixed ? o !== null && dayOf(o) !== day : (printed && r.date === null) || (o !== null && o.date !== null && r.date !== null && o.date !== r.date),
      category: fixed ? null : category,
      // 카드 내역에서 혼자 빼기가 붙은 줄은 취소다
      canceled: r.raw.canceled || (o?.raw.canceled ?? false) || (main.kind === 'receipt' && r.negative) || (main.kind === 'statement' && type === 'expense' && unsigned && r.negative),
      box: midBox(boxOf(r.raw.box), boxOf(o?.raw.box ?? null)),
    };
  });

  // 다른 모델만 본 줄: 빠뜨린 거래일 수 있다 → 확인이 필요한 줄로 제자리에 넣는다 (영수증은 늘 한 줄이라 넣지 않는다)
  if (check && check.kind === main.kind && main.kind !== 'receipt') {
    const seen = new Set(pairs);
    let added = 0;
    b.forEach((o, j) => {
      if (seen.has(j) || (o.amount === null && !o.raw.title)) return;
      const before = pairs.reduce((at, p, i) => (p >= 0 && p < j ? i + 1 : at), 0);
      const fixed = o.raw.type === 'fixed';
      rows.splice(before + added, 0, {
        type: o.raw.type, title: o.raw.title, goods: [], goods_count: null, amount: o.amount, sure: false, hidden: !o.raw.clear, other: null,
        date: o.date, time: fixed ? null : o.time, day: fixed ? dayOf(o) : null, date_unsure: false,
        category: fixed ? null : o.raw.category, canceled: o.raw.canceled, box: boxOf(o.raw.box),
      });
      added += 1;
    });
  }
  return pairCanceled(rows);
}

/** 또렷함(글자 높이 ÷ 번짐의 폭)의 기준. 시험 사진에서 금액을 하나라도 틀리게 읽은 사진은 모두 7.3 이하, 화면 캡처는 모두 11.9 이상이었다 */
const LEGIBLE = 9.5;
/** 모델이 금액의 자리를 알려 주지 않았으면 글자가 이만큼 작다고 본다 (사진 높이 = 1000) */
const SMALL_TEXT = 10;

/**
 * 금액 글자가 또렷한가. 모델에게 묻지 않고 픽셀로 잰 값으로 정한다 (흐린 사진을 똑같이 잘못 읽고도 "또렷하다"고 답한다).
 * blur: 앱이 잰 번짐의 폭 (사진의 높이를 1000 으로 본 값). 재지 않았으면 null 을 돌려준다.
 */
export function isLegible(blur: number | null, reads: RawScan[]): boolean | null {
  if (blur === null) return null;
  const heights = reads.flatMap((s) => {
    const hs = s.rows.flatMap((r) => {
      const b = boxOf(r.box);
      return b ? [(b[3] - b[1]) * 1000] : [];
    });
    return hs.length > 0 ? [hs.sort((x, y) => x - y)[hs.length >> 1]!] : [];
  });
  return (heights.length > 0 ? Math.min(...heights) : SMALL_TEXT) / blur >= LEGIBLE;
}

/**
 * 따로 읽은 두 답이 사진 전체에서 같은가 (같으면 느린 모델을 더 기다리지 않는다).
 * same: 모든 금액이 확정되고 이름·날짜·시각까지 같다 / money: 금액과 날짜는 확정됐지만 이름이나 시각이 다르다 / null: 아니다
 * "가려졌거나 흐리다"고 한 줄(hidden)은 한쪽이 못 읽었거나 빠뜨렸어도 따지지 않는다: 더 기다리지 않고, 앱이 그 줄만 크게 잘라 다시 읽히고 사용자에게 확인받는다.
 */
export function agreement(a: RawScan, b: RawScan, today: string, legible: boolean | null): 'same' | 'money' | null {
  const empty = (s: RawScan) => s.kind === 'none' || s.rows.length === 0;
  if (empty(a) && empty(b)) return 'same';
  if (a.kind !== b.kind) return null;
  const rows = mergeScans(a, b, today, legible);
  const settled = (r: ScanRow) => (r.sure || (r.hidden && legible !== false)) && !r.date_unsure;
  if (rows.length !== Math.max(a.rows.length, b.rows.length) || !rows.every(settled)) return null;
  const [x, y] = [a.rows.map((r) => readOf(r, today)), b.rows.map((r) => readOf(r, today))];
  const alike = pairRows(x.map(pairable), y.map(pairable)).every((j, i) => {
    if (j < 0) return true; // 한쪽만 본 줄은 위에서 가려진 줄로 확인했다
    const [p, q] = [x[i]!, y[j]!];
    return similar(p.raw.title, q.raw.title) >= 0.6 && p.date === q.date && p.time === q.time && p.raw.canceled === q.raw.canceled;
  });
  return alike ? 'same' : 'money';
}

/** 취소된 줄의 짝(원래 결제)도 함께 취소로 본다: 이름이 비슷하고 금액이 같은 줄 하나 */
function pairCanceled(rows: ScanRow[]): ScanRow[] {
  const out = rows.map((r) => ({ ...r }));
  const strip = (t: string | null) => (t ?? '').replace(/\(?\s*(승인|결제|매출)?\s*(취소|환불)\s*\)?/g, '');
  for (const c of rows.filter((r) => r.canceled && /취소|환불/.test(r.title ?? ''))) {
    const twin = out.find((r) => !r.canceled && r.type === 'expense' && r.amount === c.amount && similar(strip(r.title), strip(c.title)) >= 0.5);
    if (twin) twin.canceled = true;
  }
  return out;
}
